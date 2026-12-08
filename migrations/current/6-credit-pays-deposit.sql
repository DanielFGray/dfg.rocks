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
