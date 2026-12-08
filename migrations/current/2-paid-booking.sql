-- Paid booking (docs/design/paid-booking.md): a booking that needs a deposit holds its slot in
-- booking_holds until Stripe confirms the payment. The lesson is created only then, so no lesson
-- list, bill or calendar event ever shows an unpaid booking.

create table if not exists app_public.booking_holds (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references app_public.users(id) on delete cascade,
  booked_by uuid not null default app_public.current_user_id()
    references app_public.users(id) on delete cascade,
  scheduled_at timestamptz not null,
  duration_minutes integer not null check (duration_minutes > 0),
  location_type app_public.location_type not null,
  deposit_cents integer not null check (deposit_cents > 0),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists booking_holds_student_id on app_public.booking_holds (student_id);
create index if not exists booking_holds_booked_by on app_public.booking_holds (booked_by);
create index if not exists booking_holds_scheduled_at on app_public.booking_holds (scheduled_at);

comment on table app_public.booking_holds is
  'A booking waiting for its deposit. It holds the slot until expires_at. The Checkout Session carries the hold id; the Stripe webhook turns the hold into a lesson, or removes it when the session expires.';
comment on column app_public.booking_holds.booked_by is
  'The account that booked and pays: the student, or a parent booking for a child.';
comment on column app_public.booking_holds.expires_at is
  'When the slot is released. The Checkout Session that collects the deposit expires at the same time, so no payment can arrive for a released hold.';

-- The Checkout Session that collects the deposit, written once it exists, so the payer can return
-- to it or release the slot (which expires the session first).
alter table app_public.booking_holds add column if not exists checkout_session_id text unique;
alter table app_public.booking_holds add column if not exists checkout_url text;

alter table app_public.booking_holds enable row level security;
grant select, insert, delete on app_public.booking_holds to :DATABASE_VISITOR;
grant update (checkout_session_id, checkout_url) on app_public.booking_holds to :DATABASE_VISITOR;

drop policy if exists select_own on app_public.booking_holds;
create policy select_own on app_public.booking_holds for select
  using (
    booked_by = app_public.current_user_id()
    or student_id = app_public.current_user_id()
    or app_public.current_user_role() in ('admin', 'teacher')
  );

-- The same rule as booking a lesson: a student or parent books only at a priced location.
drop policy if exists insert_family on app_public.booking_holds;
create policy insert_family on app_public.booking_holds for insert
  with check (
    booked_by = app_public.current_user_id()
    and app_public.can_book_for_family_student(student_id)
    and exists (
      select 1 from app_public.student_rates
       where student_rates.student_id = booking_holds.student_id
         and student_rates.location_type = booking_holds.location_type
    )
  );

-- The booking service records the hold's Checkout Session once Stripe has created it.
drop policy if exists update_own on app_public.booking_holds;
create policy update_own on app_public.booking_holds for update
  using (booked_by = app_public.current_user_id())
  with check (booked_by = app_public.current_user_id());

-- The booking service removes a hold whose Checkout Session could not be created, or that its
-- payer released.
drop policy if exists delete_own on app_public.booking_holds;
create policy delete_own on app_public.booking_holds for delete
  using (booked_by = app_public.current_user_id());

-- The Stripe payment behind a deposit. Null for a deposit recorded before deposits were paid.
alter table app_public.lesson_deposits
  add column if not exists stripe_payment_intent_id text unique;

comment on table app_public.lesson_deposits is
  'A lesson''s deposit: the flat amount paid through Stripe at booking, held until the lesson is completed or cancelled.';

/*
 * Whether the slot from p_start for p_duration_minutes is free of scheduled lessons and live
 * holds, across every student. p_except_lesson_id names a lesson being moved, so it does not
 * collide with its own old time; null excludes nothing. It takes a transaction-scoped advisory
 * lock first, so two bookings serialize: the second one waits until the first commits its hold or
 * lesson, then sees it. Call it in the transaction that then writes the hold or the lesson.
 */
drop function if exists app_public.booking_slot_is_free(timestamptz, integer);
create or replace function app_public.booking_slot_is_free(
  p_start timestamptz,
  p_duration_minutes integer,
  p_except_lesson_id uuid default null
) returns boolean as $$
declare
  v_end timestamptz := p_start + make_interval(mins => p_duration_minutes);
begin
  perform pg_advisory_xact_lock(hashtext('app_public.booking_slots'));
  return not exists (
    select 1 from app_public.lessons
     where status = 'scheduled'
       and id is distinct from p_except_lesson_id
       and scheduled_at < v_end
       and scheduled_at + make_interval(mins => duration_minutes) > p_start
  ) and not exists (
    select 1 from app_public.booking_holds
     where expires_at > now()
       and scheduled_at < v_end
       and scheduled_at + make_interval(mins => duration_minutes) > p_start
  );
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.booking_slot_is_free(timestamptz, integer, uuid) to :DATABASE_VISITOR;

/*
 * The busy times from p_from to p_to: scheduled lessons and live holds of every student, with no
 * detail but the times. The booking page subtracts them from the open slots.
 */
drop function if exists app_public.booked_times(timestamptz, timestamptz);
create function app_public.booked_times(p_from timestamptz, p_to timestamptz)
returns table (starts_at timestamptz, ends_at timestamptz) as $$
  select scheduled_at, scheduled_at + make_interval(mins => duration_minutes)
    from app_public.lessons
   where status = 'scheduled'
     and scheduled_at < p_to
     and scheduled_at + make_interval(mins => duration_minutes) > p_from
  union all
  select scheduled_at, scheduled_at + make_interval(mins => duration_minutes)
    from app_public.booking_holds
   where expires_at > now()
     and scheduled_at < p_to
     and scheduled_at + make_interval(mins => duration_minutes) > p_from;
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.booked_times(timestamptz, timestamptz) to :DATABASE_VISITOR;

-- The price of a lesson of p_minutes at a rate of p_rate_cents for p_rate_minutes: the rate's
-- price per minute times the length, rounded to the nearest cent, half a cent up. Every price the
-- app shows or bills for a lesson length comes from here.
create or replace function app_public.lesson_price_cents(
  p_rate_cents integer,
  p_rate_minutes integer,
  p_minutes integer
) returns integer as $$
  select round(p_rate_cents::numeric * p_minutes / p_rate_minutes)::integer;
$$ language sql immutable strict parallel safe;
grant execute on function app_public.lesson_price_cents(integer, integer, integer) to :DATABASE_VISITOR;

-- The bill for one single-booking lesson, in two parts: app_private does the work for any caller
-- the server trusts (the Stripe webhook confirming a paid booking has no signed-in user), and
-- app_public checks that the signed-in user may bill this lesson first.
create or replace function app_private.create_single_booking_obligation(p_lesson_id uuid)
returns uuid as $$
declare
  v_student_id uuid;
  v_location app_public.location_type;
  v_minutes integer;
  v_price_cents integer;
  v_payer_id uuid;
  v_bill_id uuid;
  v_lesson_date date;
begin
  select student_id, location_type, duration_minutes,
         (scheduled_at at time zone 'America/Chicago')::date
    into v_student_id, v_location, v_minutes, v_lesson_date
    from app_public.lessons
   where id = p_lesson_id
     for update;
  if v_student_id is null then
    raise exception 'Lesson not found' using errcode = 'NTFND';
  end if;

  select app_public.lesson_price_cents(sr.rate_cents, sr.lesson_duration_minutes, v_minutes)
    into v_price_cents
    from app_public.student_rates sr
   where sr.student_id = v_student_id
     and sr.location_type = v_location
     and sr.billing_model = 'single_booking';
  if v_price_cents is null then
    return null;
  end if;

  select b.id
    into v_bill_id
    from app_public.bill_line_items bli
    join app_public.bills b on b.id = bli.bill_id
   where bli.lesson_id = p_lesson_id
   limit 1;
  if v_bill_id is not null then
    return v_bill_id;
  end if;

  v_payer_id := app_public.payer_id_for_student(v_student_id);
  insert into app_public.bills (
    payer_id, bill_number, status, billing_period_start,
    billing_period_end, due_date, subtotal_cents, discount_cents,
    tax_cents, total_cents
  ) values (
    v_payer_id, app_public.next_bill_number(), 'draft', v_lesson_date, v_lesson_date,
    v_lesson_date, v_price_cents, 0, 0, v_price_cents
  ) returning id into v_bill_id;

  insert into app_public.bill_line_items (
    bill_id, student_id, line_type, description, quantity,
    unit_price_cents, amount_cents, lesson_id
  ) values (
    v_bill_id, v_student_id, 'single_booking', v_minutes || '-minute lesson',
    1, v_price_cents, v_price_cents, p_lesson_id
  );

  update app_public.bills
     set status = 'issued', issued_at = now()
   where id = v_bill_id;

  return v_bill_id;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

create or replace function app_public.create_single_booking_obligation(p_lesson_id uuid)
returns uuid as $$
declare
  v_student_id uuid;
begin
  select student_id into v_student_id from app_public.lessons where id = p_lesson_id;
  if v_student_id is null then
    raise exception 'Lesson not found' using errcode = 'NTFND';
  end if;
  if not (
    app_public.current_user_role() = 'admin'
    or v_student_id = app_public.current_user_id()
    or v_student_id in (select app_public.current_user_family_member_ids())
  ) then
    raise insufficient_privilege using message = 'Not authorized to create this booking obligation';
  end if;

  return app_private.create_single_booking_obligation(p_lesson_id);
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

/*
 * Turns a paid hold into a lesson with its deposit, once. Called by the Stripe webhook as the
 * database owner, with the hold id from the Checkout Session's metadata. Returns one row with the
 * new lesson's id, or with a credit's id when the time was taken after the hold expired; no row
 * when the hold is gone (already confirmed by a redelivered event, or released).
 */
drop function if exists app_private.confirm_booking_hold(text, text);
drop function if exists app_private.confirm_booking_hold(uuid, text);
create or replace function app_private.confirm_booking_hold(
  p_hold_id uuid,
  p_payment_intent_id text
) returns table (lesson_id uuid, credit_id uuid) as $$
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

  insert into app_public.lessons (student_id, scheduled_at, duration_minutes, location_type, status)
  values (v_hold.student_id, v_hold.scheduled_at, v_hold.duration_minutes, v_hold.location_type, 'scheduled')
  returning id into v_lesson_id;

  insert into app_public.lesson_deposits (lesson_id, amount_cents, status, stripe_payment_intent_id)
  values (v_lesson_id, v_hold.deposit_cents, 'held', p_payment_intent_id);

  perform app_private.create_single_booking_obligation(v_lesson_id);
  return query select v_lesson_id, null::uuid;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;
