--! Previous: sha1:7ab3da7293754b9ee4b0435b555a34339c4d065a
--! Hash: sha1:d6cf3f03b120f98f3ae601dfbf44569a50db2e18

--! split: 1-current.sql
-- How a contact-form visitor wants to be reached. Rows saved before the form asked keep '{}'.
alter table app_public.contact_submissions
  add column if not exists contact_methods text[] not null default '{}';

alter table app_public.contact_submissions
  drop constraint if exists contact_methods_known;
alter table app_public.contact_submissions
  add constraint contact_methods_known
  check (contact_methods <@ array['email', 'call', 'text']);

comment on column app_public.contact_submissions.contact_methods is
  'The ways the visitor agreed to be contacted: email, call, text. Empty for rows saved before the form asked.';

--! split: 2-paid-booking.sql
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

--! split: 3-home-addresses.sql
-- A student's home address and the driving miles from the studio's home base.
-- The family or staff enter the address. A job geocodes it and stores the round-trip miles in
-- round_trip_miles; the job runs as the table owner, so the visitor has no grant on the computed
-- columns. Staff correct the miles through set_home_address_miles.
create table if not exists app_public.home_addresses (
  student_id uuid primary key references app_public.users on delete cascade,
  address text not null check (length(btrim(address)) between 1 and 300),
  round_trip_miles double precision check (round_trip_miles >= 0),
  miles_override double precision check (miles_override >= 0),
  miles_status text not null default 'pending' check (miles_status in ('pending', 'ready', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table app_public.home_addresses is
  'One home address per student. Its round-trip driving miles come from the home base in admin settings.';
comment on column app_public.home_addresses.round_trip_miles is
  'Round-trip driving miles from the home base, set by the miles job. Null until the job finishes.';
comment on column app_public.home_addresses.miles_override is
  'Miles staff entered by hand. It wins over round_trip_miles until the address changes.';
comment on column app_public.home_addresses.miles_status is
  'pending: the miles job has not finished; ready: round_trip_miles is set; failed: the address could not be found.';

alter table app_public.home_addresses enable row level security;

drop trigger if exists _100_timestamps on app_public.home_addresses;
create trigger _100_timestamps
  before insert or update on app_public.home_addresses
  for each row execute procedure app_private.tg__timestamps();

-- Who may read and change a student's address: the student, a parent in the student's family, and staff.
create or replace function app_public.can_edit_home_address(p_student_id uuid) returns boolean as $$
  select app_public.current_user_role() in ('admin', 'teacher')
      or p_student_id = app_public.current_user_id()
      or (app_public.current_user_role() = 'parent'
          and p_student_id in (select app_public.current_user_family_member_ids()));
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

drop policy if exists select_editor on app_public.home_addresses;
create policy select_editor on app_public.home_addresses for select
  using (app_public.can_edit_home_address(student_id));
drop policy if exists insert_editor on app_public.home_addresses;
create policy insert_editor on app_public.home_addresses for insert
  with check (app_public.can_edit_home_address(student_id));
drop policy if exists update_editor on app_public.home_addresses;
create policy update_editor on app_public.home_addresses for update
  using (app_public.can_edit_home_address(student_id))
  with check (app_public.can_edit_home_address(student_id));
drop policy if exists delete_editor on app_public.home_addresses;
create policy delete_editor on app_public.home_addresses for delete
  using (app_public.can_edit_home_address(student_id));

revoke all on app_public.home_addresses from :DATABASE_VISITOR;
grant select, delete on app_public.home_addresses to :DATABASE_VISITOR;
grant insert (student_id, address) on app_public.home_addresses to :DATABASE_VISITOR;
grant update (address) on app_public.home_addresses to :DATABASE_VISITOR;

-- A new address starts with no miles: the computed and overridden miles described the old one.
create or replace function app_private.tg_home_addresses__reset_miles() returns trigger as $$
begin
  new.round_trip_miles := null;
  new.miles_override := null;
  new.miles_status := 'pending';
  return new;
end;
$$ language plpgsql volatile set search_path to pg_catalog, pg_temp;

drop trigger if exists _200_reset_miles on app_public.home_addresses;
create trigger _200_reset_miles
  before update of address on app_public.home_addresses
  for each row when (old.address is distinct from new.address)
  execute function app_private.tg_home_addresses__reset_miles();

-- The row change authorizes and commits the miles job. The visitor has no general access to
-- graphile-worker, and OpenRouteService is called only after this commits.
create or replace function app_private.tg_home_addresses__queue_miles() returns trigger as $$
begin
  if tg_op = 'UPDATE' and old.address is not distinct from new.address then
    return null;
  end if;
  perform graphile_worker.add_job(
    'home_addresses__miles',
    json_build_object('studentId', new.student_id),
    job_key := 'home_addresses__miles:' || new.student_id::text,
    job_key_mode := 'replace'
  );
  return null;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _500_queue_miles on app_public.home_addresses;
create trigger _500_queue_miles
  after insert or update of address on app_public.home_addresses
  for each row
  execute function app_private.tg_home_addresses__queue_miles();

-- Staff set the miles by hand, or clear them with null. Only staff may call it.
create or replace function app_public.set_home_address_miles(
  p_student_id uuid,
  p_miles double precision
) returns app_public.home_addresses as $$
declare
  v_row app_public.home_addresses;
begin
  if app_public.current_user_role() in ('admin', 'teacher') is not true then
    raise exception 'Only staff can set the miles' using errcode = 'DNIED';
  end if;
  update app_public.home_addresses
     set miles_override = p_miles
   where student_id = p_student_id
   returning * into v_row;
  if not found then
    raise exception 'That student has no home address' using errcode = 'NTFND';
  end if;
  return v_row;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

comment on function app_public.set_home_address_miles(uuid, double precision) is
  'Staff only: sets (or with null clears) the miles that win over the computed miles until the address changes.';

--! split: 4-payer-ledger-reads.sql
-- Only the payer and admins read a payer's ledger: bills, payments, credits, discounts and tax
-- exemptions. Each row names its payer in payer_id, so the rule is the same for each. A family
-- member who is not the billing contact (a child) reads none of them.
--
-- These replace the select policies of migrations/committed/000008.sql, which admitted every
-- member of the payer's family. The tables that hang off a bill or a payment (bill_line_items,
-- bill_adjustments, credit_applications, payment_allocations, bill_notifications,
-- monthly_billing_runs) select through "bill_id in (select id from bills)" or the payment's
-- equivalent, so they follow these policies.
drop policy if exists select_bills on app_public.bills;
create policy select_bills on app_public.bills for select using (
  app_public.current_user_role() = 'admin' or payer_id = app_public.current_user_id()
);

drop policy if exists select_payments on app_public.payments;
create policy select_payments on app_public.payments for select using (
  app_public.current_user_role() = 'admin' or payer_id = app_public.current_user_id()
);

drop policy if exists select_credits on app_public.credits;
create policy select_credits on app_public.credits for select using (
  app_public.current_user_role() = 'admin' or payer_id = app_public.current_user_id()
);

drop policy if exists select_discounts on app_public.discounts;
create policy select_discounts on app_public.discounts for select using (
  app_public.current_user_role() = 'admin' or payer_id = app_public.current_user_id()
);

drop policy if exists select_tax_exemptions on app_public.tax_exemptions;
create policy select_tax_exemptions on app_public.tax_exemptions for select using (
  app_public.current_user_role() = 'admin' or payer_id = app_public.current_user_id()
);

--! split: 5-cancel-money.sql
-- Cancel and reschedule move real money (docs/design/paid-booking.md, "Cancel and reschedule").
-- A deposit that leaves the held state records where it went: to account credit, back to the card
-- (a Stripe refund), or to the teacher (captured).

alter table app_public.lesson_deposits
  add column if not exists refund_method text check (refund_method in ('credit', 'card')),
  add column if not exists stripe_refund_id text unique;

comment on column app_public.lesson_deposits.refund_method is
  'Where a refunded deposit went: credit (account credit for the payer) or card (a Stripe refund). Null for a deposit that is held or captured.';
comment on column app_public.lesson_deposits.stripe_refund_id is
  'The Stripe refund that returned a card refund. Null until Stripe answers, so a refunded deposit with refund_method card and no refund id still owes the card its money.';

/*
 * Settles a cancelled lesson's held deposit, once, and returns it. Returns no row when the lesson
 * has no held deposit. p_outcome:
 *   credit  the deposit becomes account credit for the payer;
 *   card    the deposit is marked refunded to the card; the caller then asks Stripe for the refund
 *           and stores its id (staff only, and only for a deposit paid through Stripe);
 *   kept    the teacher keeps the deposit (captured).
 * The caller commits this before it calls Stripe, so no HTTP call runs inside the transaction.
 */
create or replace function app_public.settle_lesson_deposit(
  p_lesson_id uuid,
  p_outcome text
) returns table (deposit_id uuid, amount_cents integer, stripe_payment_intent_id text) as $$
declare
  v_student_id uuid;
  v_payer_id uuid;
  v_is_staff boolean := app_public.current_user_role() in ('admin', 'teacher');
  v_deposit app_public.lesson_deposits;
  v_reason text;
begin
  if p_outcome is null or p_outcome not in ('credit', 'card', 'kept') then
    raise exception 'Unknown deposit outcome' using errcode = '22023';
  end if;
  select student_id into v_student_id from app_public.lessons where id = p_lesson_id;
  if v_student_id is null then
    raise exception 'Lesson not found' using errcode = 'NTFND';
  end if;
  if not (
    v_is_staff
    or v_student_id = app_public.current_user_id()
    or v_student_id in (select app_public.current_user_family_member_ids())
  ) then
    raise insufficient_privilege using message = 'Not authorized to settle this deposit';
  end if;
  if p_outcome = 'card' and not v_is_staff then
    raise insufficient_privilege using message = 'Only staff refund a deposit to the card';
  end if;

  select * into v_deposit
    from app_public.lesson_deposits d
   where d.lesson_id = p_lesson_id and d.status = 'held'
     for update;
  if v_deposit.id is null then
    return;
  end if;

  if p_outcome = 'kept' then
    update app_public.lesson_deposits set status = 'captured', updated_at = now()
     where id = v_deposit.id;
  elsif p_outcome = 'credit' then
    update app_public.lesson_deposits
       set status = 'refunded', refund_method = 'credit', updated_at = now()
     where id = v_deposit.id;
    v_payer_id := app_public.payer_id_for_student(v_student_id);
    v_reason := 'Deposit returned for cancelled lesson ' || p_lesson_id::text;
    insert into app_public.credits (payer_id, student_id, amount_cents, reason, created_by)
    select v_payer_id, v_student_id, v_deposit.amount_cents, v_reason, app_public.current_user_id()
    where not exists (
      select 1 from app_public.credits c where c.payer_id = v_payer_id and c.reason = v_reason
    );
  else
    if v_deposit.stripe_payment_intent_id is null then
      raise exception 'This deposit was not paid through Stripe, so it cannot be refunded to a card'
        using errcode = 'DNIED';
    end if;
    update app_public.lesson_deposits
       set status = 'refunded', refund_method = 'card', updated_at = now()
     where id = v_deposit.id;
  end if;

  return query select v_deposit.id, v_deposit.amount_cents, v_deposit.stripe_payment_intent_id;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.settle_lesson_deposit(uuid, text) to :DATABASE_VISITOR;

--! split: 6-credit-pays-deposit.sql
-- Account credit pays a booking deposit (docs/design/paid-booking.md, "Credit pays the deposit").
-- A credit is spent on a bill (credit_applications) or on a deposit (credit_deposit_spends). What
-- is left of a credit is its amount less both; credit_remaining_cents is the one place that sums
-- them. A deposit paid from credit then works as a card deposit does: a cancel returns it as
-- credit or the teacher keeps it, and completion applies it to the lesson's bill.

create table if not exists app_public.credit_deposit_spends (
  id uuid primary key default gen_random_uuid(),
  credit_id uuid not null references app_public.credits (id) on delete restrict,
  -- Restrict, so a deleted lesson cannot silently hand the credit back.
  deposit_id uuid not null references app_public.lesson_deposits (id) on delete restrict,
  amount_cents integer not null check (amount_cents > 0),
  created_at timestamptz not null default now(),
  unique (credit_id, deposit_id)
);
create index if not exists credit_deposit_spends_deposit_idx
  on app_public.credit_deposit_spends (deposit_id);

comment on table app_public.credit_deposit_spends is
  'Account credit spent on a booking deposit. Written only by app_public.book_hold_with_credit.';

alter table app_public.credit_deposit_spends enable row level security;
revoke all on app_public.credit_deposit_spends from :DATABASE_VISITOR;
grant select on app_public.credit_deposit_spends to :DATABASE_VISITOR;
drop policy if exists select_credit_deposit_spends on app_public.credit_deposit_spends;
create policy select_credit_deposit_spends on app_public.credit_deposit_spends for select using (
  app_public.current_user_role() = 'admin'
  or credit_id in (select id from app_public.credits where payer_id = app_public.current_user_id())
);

drop trigger if exists _audit on app_public.credit_deposit_spends;
create trigger _audit after insert or update or delete on app_public.credit_deposit_spends
  for each row execute procedure app_private.tg__audit_record();

/* What is left of a credit after what it paid toward bills and deposits. Expiry is not counted. */
create or replace function app_public.credit_remaining_cents(p_credit_id uuid) returns integer as $$
  select c.amount_cents
    - coalesce((select sum(ca.amount_cents) from app_public.credit_applications ca
                 where ca.credit_id = c.id), 0)::integer
    - coalesce((select sum(cds.amount_cents) from app_public.credit_deposit_spends cds
                 where cds.credit_id = c.id), 0)::integer
    from app_public.credits c
   where c.id = p_credit_id
$$ language sql stable set search_path to pg_catalog, pg_temp;

grant execute on function app_public.credit_remaining_cents(uuid) to :DATABASE_VISITOR;

-- Both spend tables carry credit_id, so one trigger function marks a credit consumed for either.
create or replace function app_private.tg_credit_applications__consume() returns trigger as $$
begin
  update app_public.credits
     set consumed_at = coalesce(consumed_at, now())
   where id = NEW.credit_id
     and consumed_at is null
     and app_public.credit_remaining_cents(NEW.credit_id) <= 0;
  return NEW;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _consume on app_public.credit_deposit_spends;
create trigger _consume after insert on app_public.credit_deposit_spends
  for each row execute procedure app_private.tg_credit_applications__consume();

create or replace function app_private.tg_credit_applications__validate() returns trigger as $$
declare
  v_credit_payer uuid;
  v_credit_amount integer;
  v_bill_payer uuid;
  v_bill_status app_public.bill_status;
  v_applied integer;
  v_bill_total integer;
  v_bill_adjustments integer;
  v_bill_credits integer;
  v_bill_payments integer;
begin
  select payer_id, amount_cents into v_credit_payer, v_credit_amount
    from app_public.credits where id = NEW.credit_id for update;
  select payer_id, status, total_cents into v_bill_payer, v_bill_status, v_bill_total
    from app_public.bills where id = NEW.bill_id for update;
  select coalesce(sum(amount_cents), 0) into v_bill_adjustments from app_public.bill_adjustments where bill_id = NEW.bill_id;
  select coalesce(sum(amount_cents), 0) into v_bill_credits from app_public.credit_applications where bill_id = NEW.bill_id and id <> coalesce(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);
  select coalesce(sum(amount_cents), 0) into v_bill_payments from app_public.payment_allocations where bill_id = NEW.bill_id;
  if v_credit_payer is null or v_bill_payer is null
     or v_credit_payer <> v_bill_payer then
    raise exception 'Credit and bill must belong to the same payer';
  end if;
  if v_bill_status not in ('issued', 'paid') then
    raise exception 'Credits can only be applied to issued bills';
  end if;
  -- Spent so far: other bill applications of this credit, and the deposits it paid.
  select coalesce(sum(amount_cents), 0) into v_applied
    from app_public.credit_applications
   where credit_id = NEW.credit_id
     and id <> coalesce(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);
  v_applied := v_applied + coalesce((
    select sum(amount_cents) from app_public.credit_deposit_spends where credit_id = NEW.credit_id
  ), 0);
  if v_applied + NEW.amount_cents > v_credit_amount then
    raise exception 'Credit applications exceed the credit amount';
  end if;
  if NEW.amount_cents > greatest(0, v_bill_total + v_bill_adjustments - v_bill_credits - v_bill_payments) then
    raise exception 'Credit application exceeds the bill outstanding balance';
  end if;
  return NEW;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

/*
 * Pays the caller's booking hold from the payer's account credit, when the unexpired credit left
 * covers the whole deposit. It confirms the hold as a paid deposit would (one lesson, one held
 * deposit, the lesson's bill obligation) and spends the credits that expire first. Returns the new
 * lesson, or null when the credit is too little (the caller then sends the payer to Checkout).
 * The caller has already checked the slot under the booking lock in this transaction.
 */
create or replace function app_public.book_hold_with_credit(p_hold_id uuid) returns uuid as $$
declare
  v_hold app_public.booking_holds;
  v_payer_id uuid;
  v_available integer;
  v_left integer;
  v_take integer;
  v_credit record;
  v_lesson_id uuid;
  v_deposit_id uuid;
begin
  select * into v_hold from app_public.booking_holds
   where id = p_hold_id and booked_by = app_public.current_user_id();
  if v_hold.id is null then
    raise exception 'Booking hold not found' using errcode = 'NTFND';
  end if;

  select sp.payer_id into v_payer_id
    from app_public.student_payers sp where sp.student_id = v_hold.student_id;
  if v_payer_id is null then
    return null;
  end if;

  -- Locked in id order, so two bookings that spend the same payer's credit wait, not deadlock.
  perform 1 from app_public.credits c
   where c.payer_id = v_payer_id and c.consumed_at is null
   order by c.id
     for update;
  select coalesce(sum(greatest(app_public.credit_remaining_cents(c.id), 0)), 0) into v_available
    from app_public.credits c
   where c.payer_id = v_payer_id and c.consumed_at is null
     and (c.expires_at is null or c.expires_at > now());
  if v_available < v_hold.deposit_cents then
    return null;
  end if;

  select confirmed.lesson_id into v_lesson_id
    from app_private.confirm_booking_hold(p_hold_id, null) confirmed;
  if v_lesson_id is null then
    raise exception 'The held time was taken while it was booked';
  end if;
  select d.id into v_deposit_id from app_public.lesson_deposits d where d.lesson_id = v_lesson_id;

  v_left := v_hold.deposit_cents;
  for v_credit in
    select c.id, app_public.credit_remaining_cents(c.id) as remaining_cents
      from app_public.credits c
     where c.payer_id = v_payer_id and c.consumed_at is null
       and (c.expires_at is null or c.expires_at > now())
     order by c.expires_at nulls last, c.created_at, c.id
  loop
    exit when v_left = 0;
    continue when v_credit.remaining_cents <= 0;
    v_take := least(v_left, v_credit.remaining_cents);
    insert into app_public.credit_deposit_spends (credit_id, deposit_id, amount_cents)
    values (v_credit.id, v_deposit_id, v_take);
    v_left := v_left - v_take;
  end loop;

  return v_lesson_id;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.book_hold_with_credit(uuid) to :DATABASE_VISITOR;
