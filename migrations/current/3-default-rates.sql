/*
 * Studio default rates, so a person with no rate of their own can book.
 *
 * The defaults are one array in app_private.admin_settings (key default_rates), one element per
 * place: {location_type, rate_cents, lesson_duration_minutes}. app_public.booking_rates is the
 * one rule for what a student pays where. A booking priced by a default keeps that quote on its
 * hold, and confirming the hold copies it into the student's own single_booking rate. That insert
 * admits a free member (2-admit-user.sql), so nobody is admitted before they pay.
 *
 * Reruns safely.
 */

/* The rates a person books at: their own, then the studio default for each place they have none.
 * A default applies to a free member or a student, never to staff or a parent. A null student is a
 * visitor who has not signed in, who sees the defaults. */
create or replace function app_public.booking_rates(p_student_id uuid)
returns table (
  location_type app_public.location_type,
  billing_model app_public.billing_model,
  rate_cents integer,
  lesson_duration_minutes integer,
  is_default boolean
) as $$
  select sr.location_type, sr.billing_model, sr.rate_cents, sr.lesson_duration_minutes, false
    from app_public.student_rates sr
   where sr.student_id = p_student_id
     and app_public.can_book_for_family_student(p_student_id)
  union all
  select d.location_type, 'single_booking'::app_public.billing_model, d.rate_cents,
         d.lesson_duration_minutes, true
    from app_private.admin_settings s
   cross join lateral jsonb_to_recordset(s.value) as d(
     location_type app_public.location_type, rate_cents integer, lesson_duration_minutes integer
   )
   where s.key = 'default_rates'
     and (
       p_student_id is null
       or exists (
         select 1 from app_public.users u
          where u.id = p_student_id
            and (u.role is null or u.role = 'student')
            and app_public.can_book_for_family_student(u.id)
       )
     )
     and not exists (
       select 1 from app_public.student_rates sr
        where sr.student_id = p_student_id and sr.location_type = d.location_type
     )
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_public.booking_rates(uuid) from public;
grant execute on function app_public.booking_rates(uuid) to :DATABASE_VISITOR;

alter table app_public.booking_holds
  add column if not exists quoted_rate_cents integer,
  add column if not exists quoted_rate_duration_minutes integer;

comment on column app_public.booking_holds.quoted_rate_cents is
  'The studio default rate this booking was priced at; null when the student has a rate of their own. Set by the database.';

create or replace function app_private.tg_booking_holds__quote_rate() returns trigger as $$
begin
  select r.rate_cents, r.lesson_duration_minutes
    into new.quoted_rate_cents, new.quoted_rate_duration_minutes
    from app_public.booking_rates(new.student_id) r
   where r.location_type = new.location_type and r.is_default;
  return new;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _300_quote_rate on app_public.booking_holds;
create trigger _300_quote_rate before insert
  on app_public.booking_holds for each row execute procedure app_private.tg_booking_holds__quote_rate();

drop policy if exists insert_family on app_public.booking_holds;
create policy insert_family on app_public.booking_holds for insert
  with check (
    booked_by = app_public.current_user_id()
    and app_public.can_book_for_family_student(student_id)
    and exists (
      select 1 from app_public.booking_rates(booking_holds.student_id) r
       where r.location_type = booking_holds.location_type
    )
  );

create or replace function app_private.confirm_booking_hold(p_hold_id uuid, p_payment_intent_id text)
returns table (lesson_id uuid, credit_id uuid) as $$
declare
  v_hold app_public.booking_holds;
  v_lesson_id uuid;
  v_credit_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('app_public.booking_slots'));
  delete from app_public.booking_holds
   where id = p_hold_id
  returning * into v_hold;
  if v_hold.id is null then
    return;
  end if;

  -- The hold is gone, so it no longer counts against its own time. A payment that arrives after
  -- the hold expired may find the time taken; the deposit then becomes the payer's credit, and no
  -- second lesson is written over the first.
  if not app_public.booking_slot_is_free(v_hold.scheduled_at, v_hold.duration_minutes) then
    insert into app_public.credits (payer_id, student_id, amount_cents, reason, created_by)
    values (
      app_public.payer_id_for_student(v_hold.student_id),
      v_hold.student_id,
      v_hold.deposit_cents,
      'Deposit for a lesson time that was taken before the payment arrived',
      v_hold.booked_by
    )
    returning id into v_credit_id;
    return query select null::uuid, v_credit_id;
    return;
  end if;

  -- The first booking at a default rate makes it the student's own, which staff can change.
  if v_hold.quoted_rate_cents is not null then
    insert into app_public.student_rates
      (student_id, location_type, rate_cents, lesson_duration_minutes, billing_model)
    values (
      v_hold.student_id, v_hold.location_type, v_hold.quoted_rate_cents,
      v_hold.quoted_rate_duration_minutes, 'single_booking'
    )
    on conflict (student_id, location_type) do nothing;
  end if;

  -- The payer made this booking, though the webhook that writes it has no session of theirs, so
  -- the lesson-change notice leaves them out.
  perform set_config('my.actor', v_hold.booked_by::text, true);

  insert into app_public.lessons
    (student_id, scheduled_at, duration_minutes, location_type, status, mileage_cents)
  values (
    v_hold.student_id, v_hold.scheduled_at, v_hold.duration_minutes, v_hold.location_type,
    'scheduled', v_hold.mileage_cents
  )
  returning id into v_lesson_id;

  insert into app_public.lesson_deposits (lesson_id, amount_cents, status, stripe_payment_intent_id)
  values (v_lesson_id, v_hold.deposit_cents, 'held', p_payment_intent_id);

  return query select v_lesson_id, null::uuid;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

/*
 * As in migration 000011, and a free member who adds a child becomes a parent: someone who books
 * for their child, on the booking page say, needs no staff step.
 */
create or replace function app_public.add_my_child(p_child_name text, p_instruments jsonb default '[]')
returns app_public.users as $$
declare
  v_me app_public.users;
  v_family_ids uuid[];
  v_family_id uuid;
  v_slug citext;
  v_counter int := 0;
  v_child app_public.users;
begin
  select * into v_me from app_public.users where id = app_public.current_user_id();
  if v_me is null then
    raise exception 'You must log in to add a student' using errcode = 'LOGIN';
  end if;
  if v_me.role is null then
    perform app_private.admit_user(v_me.id, 'parent');
    v_me.role := 'parent';
  end if;

  select array_agg(family_id) into v_family_ids
    from app_public.family_memberships
   where user_id = v_me.id;

  if coalesce(array_length(v_family_ids, 1), 0) > 1 then
    raise exception 'You belong to several families. Ask your teacher which family this student joins.'
      using errcode = 'DNIED';
  elsif coalesce(array_length(v_family_ids, 1), 0) = 1 then
    v_family_id := v_family_ids[1];
  elsif v_me.role = 'parent' then
    v_slug := regexp_replace(lower(v_me.username::text), '[^a-z0-9]+', '-', 'g');
    while exists (
      select 1 from app_public.families
       where slug = case when v_counter = 0 then v_slug else v_slug || '-' || v_counter end
    ) loop
      v_counter := v_counter + 1;
    end loop;
    if v_counter > 0 then
      v_slug := v_slug || '-' || v_counter;
    end if;
    insert into app_public.families (slug, name)
      values (v_slug, coalesce(nullif(trim(v_me.name), ''), v_me.username::text) || ' family')
      returning id into v_family_id;
    insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
      values (v_family_id, v_me.id, true, true);
  else
    raise exception 'You must belong to a family to add a student' using errcode = 'DNIED';
  end if;

  v_child := app_public.create_child(v_family_id, p_child_name);

  insert into app_public.student_instruments (user_id, instrument, experience, other_instrument)
    select v_child.id, item->>'instrument', item->>'experience', nullif(trim(item->>'other_instrument'), '')
      from jsonb_array_elements(p_instruments) as item;

  return v_child;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;
