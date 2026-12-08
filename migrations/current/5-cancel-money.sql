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
 * Whether a slot is free of scheduled lessons and live holds, for a lesson that is already booked
 * (a reschedule) or about to be (a staff booking). Like booking_slot_is_free, it takes the
 * transaction-scoped booking lock first. p_except_lesson_id names the lesson being moved, so it
 * does not collide with its own old time; null excludes nothing.
 */
create or replace function app_public.slot_is_free_except(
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

grant execute on function app_public.slot_is_free_except(timestamptz, integer, uuid) to :DATABASE_VISITOR;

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
