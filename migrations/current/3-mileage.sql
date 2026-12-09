-- Mileage on home visits (docs/design/paid-booking.md, "Mileage"). A lesson at the student's home
-- copies its mileage when it is created, from the student's stored miles and the admin settings,
-- so a later address change does not change it. One rule prices the miles (app_public.mileage_cents)
-- and one trigger applies it to every way a lesson is made.

/*
 * max(0, round-trip miles - free radius miles) x rate per mile, in cents. Miles count in whole
 * tenths of a mile (each rounded half up), so the only rounding in the charge is the last step:
 * the cents round half up.
 */
create or replace function app_public.mileage_cents(
  p_round_trip_miles double precision,
  p_free_radius_miles double precision,
  p_rate_per_mile_cents integer
) returns integer as $$
  select floor(
    (greatest(0, round(p_round_trip_miles::numeric * 10) - round(p_free_radius_miles::numeric * 10))
      * p_rate_per_mile_cents + 5) / 10
  )::integer
$$ language sql immutable strict set search_path to pg_catalog, pg_temp;

grant execute on function app_public.mileage_cents(double precision, double precision, integer)
  to :DATABASE_VISITOR;

/* The miles a home visit uses: staff's override when set, else the computed round trip. */
create or replace function app_public.home_address_miles(h app_public.home_addresses)
returns double precision as $$
  select coalesce(h.miles_override, h.round_trip_miles)
$$ language sql stable set search_path to pg_catalog, pg_temp;

grant execute on function app_public.home_address_miles(app_public.home_addresses)
  to :DATABASE_VISITOR;

/*
 * The mileage a home visit for this student costs now: 0 when mileage is not set up (no home base
 * address), null when the student's miles are not known (no address, the miles job has not
 * finished, or the address could not be found, and staff have not entered miles).
 */
create or replace function app_private.student_mileage_cents(p_student_id uuid) returns integer as $$
declare
  v_settings jsonb;
  v_miles double precision;
begin
  select value into v_settings from app_private.admin_settings where key = 'mileage_settings';
  if coalesce(v_settings ->> 'home_base_address', '') = '' then
    return 0;
  end if;
  select app_public.home_address_miles(h) into v_miles
    from app_public.home_addresses h where h.student_id = p_student_id;
  if v_miles is null then
    return null;
  end if;
  return app_public.mileage_cents(
    v_miles,
    (v_settings ->> 'free_radius_miles')::double precision,
    (v_settings ->> 'rate_per_mile_cents')::integer
  );
end;
$$ language plpgsql stable security definer set search_path to pg_catalog, pg_temp;

/* The mileage a home visit would cost the student now, for the student, their family and staff. */
create or replace function app_public.home_visit_mileage_cents(p_student_id uuid) returns integer as $$
begin
  if not (
    app_public.current_user_role() in ('admin', 'teacher')
    or p_student_id = app_public.current_user_id()
    or p_student_id in (select app_public.current_user_family_member_ids())
  ) then
    raise exception 'Student not found' using errcode = 'NTFND';
  end if;
  return app_private.student_mileage_cents(p_student_id);
end;
$$ language plpgsql stable security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.home_visit_mileage_cents(uuid) to :DATABASE_VISITOR;

-- Added once, in one step: the default fills every existing lesson with 0 without firing row
-- triggers (no updated_at bump, no realtime row, no calendar job per lesson). Only the scheduled
-- home visits are then priced, at the student's mileage on the day this runs.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'app_public' and table_name = 'lessons' and column_name = 'mileage_cents'
  ) then
    alter table app_public.lessons
      add column mileage_cents integer default 0 check (mileage_cents >= 0);
    alter table app_public.lessons alter column mileage_cents drop default;
    update app_public.lessons set mileage_cents = app_private.student_mileage_cents(student_id)
     where location_type = 'in_person_teacher_travels' and status = 'scheduled';
  end if;
end;
$$;
comment on column app_public.lessons.mileage_cents is
  'Mileage for a lesson at the student''s home, copied when the lesson was made; 0 for any other place. Null on a home visit made while the student''s miles were not known (a recurring lesson, or one booked before mileage); the miles fill it in once they are known.';

-- Only the database owner's code writes mileage_cents. The visitor had every column; it keeps
-- every column but this one, so a new column needs its own grant here.
revoke insert, update on app_public.lessons from :DATABASE_VISITOR;
grant
  insert (id, student_id, gcal_event_id, scheduled_at, duration_minutes, location_type, status,
    cancellation_reason, cancelled_at, completed_at, created_at, updated_at, cancellation_fee_cents,
    remainder_due_cents, recurring_schedule_id, recurrence_date),
  update (id, student_id, gcal_event_id, scheduled_at, duration_minutes, location_type, status,
    cancellation_reason, cancelled_at, completed_at, created_at, updated_at, cancellation_fee_cents,
    remainder_due_cents, recurring_schedule_id, recurrence_date)
  on app_public.lessons to :DATABASE_VISITOR;

alter table app_public.booking_holds
  add column if not exists mileage_cents integer not null default 0 check (mileage_cents >= 0);
comment on column app_public.booking_holds.mileage_cents is
  'Mileage the held booking will carry, priced when the slot was held. The lesson copies it.';

/*
 * The mileage a new lesson or hold at this place carries: 0 away from the student's home, else
 * the student's current mileage. Unknown miles refuse it unless p_unknown_allowed, which only a
 * recurring lesson passes: a monthly job makes those with no one there to answer.
 */
create or replace function app_private.price_mileage(
  p_student_id uuid,
  p_location_type text,
  p_unknown_allowed boolean
) returns integer as $$
declare
  v_cents integer;
begin
  if p_location_type <> 'in_person_teacher_travels' then
    return 0;
  end if;
  v_cents := app_private.student_mileage_cents(p_student_id);
  if v_cents is null and not p_unknown_allowed then
    raise exception 'A lesson at home needs the driving distance to the student''s address first. Save the address, wait for it to be checked, then book again.'
      using errcode = 'DNIED';
  end if;
  return v_cents;
end;
$$ language plpgsql stable security definer set search_path to pg_catalog, pg_temp;

/*
 * Prices a lesson's mileage when it is made, and again when its place or student changes. A new
 * lesson that arrives with mileage set keeps it: only the database owner's code can set the
 * column (the visitor has no grant on it), and confirm_booking_hold does, to carry the price the
 * hold was given.
 */
create or replace function app_private.tg_lessons__price_mileage() returns trigger as $$
begin
  if tg_op = 'UPDATE'
     and new.location_type is not distinct from old.location_type
     and new.student_id is not distinct from old.student_id then
    return new;
  end if;
  if tg_op = 'INSERT' and new.mileage_cents is not null then
    return new;
  end if;
  new.mileage_cents := app_private.price_mileage(
    new.student_id, new.location_type::text, new.recurring_schedule_id is not null
  );
  return new;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

create or replace function app_private.tg_booking_holds__price_mileage() returns trigger as $$
begin
  new.mileage_cents := app_private.price_mileage(new.student_id, new.location_type::text, false);
  return new;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _300_price_mileage on app_public.lessons;
create trigger _300_price_mileage before insert or update of location_type, student_id
  on app_public.lessons for each row execute procedure app_private.tg_lessons__price_mileage();

drop trigger if exists _300_price_mileage on app_public.booking_holds;
create trigger _300_price_mileage before insert
  on app_public.booking_holds for each row execute procedure app_private.tg_booking_holds__price_mileage();

/* Fills in the scheduled home visits that were made while this student's miles were not known. */
create or replace function app_private.tg_home_addresses__fill_lesson_mileage() returns trigger as $$
begin
  update app_public.lessons
     set mileage_cents = app_private.student_mileage_cents(new.student_id)
   where student_id = new.student_id
     and status = 'scheduled'
     and location_type = 'in_person_teacher_travels'
     and mileage_cents is null;
  return new;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _600_fill_lesson_mileage on app_public.home_addresses;
create trigger _600_fill_lesson_mileage
  after update of round_trip_miles, miles_override on app_public.home_addresses
  for each row
  when (app_public.home_address_miles(new) is not null)
  execute procedure app_private.tg_home_addresses__fill_lesson_mileage();

/*
 * Turns a paid hold into a lesson with its deposit, once. Called by the Stripe webhook as the
 * database owner, with the hold id from the Checkout Session's metadata. Returns one row with the
 * new lesson's id, or with a credit's id when the time was taken after the hold expired; no row
 * when the hold is gone (already confirmed by a redelivered event, or released). The lesson
 * carries the mileage priced when the slot was held.
 */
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

  insert into app_public.lessons
    (student_id, scheduled_at, duration_minutes, location_type, status, mileage_cents)
  values (
    v_hold.student_id, v_hold.scheduled_at, v_hold.duration_minutes, v_hold.location_type,
    'scheduled', v_hold.mileage_cents
  )
  returning id into v_lesson_id;

  insert into app_public.lesson_deposits (lesson_id, amount_cents, status, stripe_payment_intent_id)
  values (v_lesson_id, v_hold.deposit_cents, 'held', p_payment_intent_id);

  perform app_private.create_single_booking_obligation(v_lesson_id);
  return query select v_lesson_id, null::uuid;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;
