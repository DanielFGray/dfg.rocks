-- A card payment is recorded once per Stripe payment intent. Payments an admin records by hand
-- keep any reference they like: only a reference that is a payment intent id is unique.
create unique index if not exists payments_stripe_payment_intent
  on app_public.payments (reference)
  where method = 'card' and reference like 'pi\_%';

/*
 * Records a payment that Stripe settled for a bill, and returns the payment's id. The Stripe
 * webhook calls it: that request has no signed-in user, so `BillingLedger.recordPayment`, which
 * runs as a user with RLS, cannot. Only the owner role can execute it.
 *
 * The payment is recorded for the whole amount Stripe charged. Up to the bill's open balance goes
 * to the bill, and the bill is paid when nothing is open. The rest becomes the payer's credit, as
 * `recordPayment` does with an excess: a bank payment settles days after the payer chose its
 * amount, and the bill may have been paid or changed meanwhile. A bill that is no longer issued
 * takes nothing, so the whole payment becomes credit.
 *
 * Calling it again with the same payment intent returns the first payment and changes nothing.
 */
create or replace function app_private.record_checkout_payment(
  p_bill_id uuid, p_payment_intent text, p_amount_cents integer
) returns uuid as $$
declare
  v_bill app_public.bills;
  v_payment_id uuid;
  v_payment_number integer;
  v_open_cents integer := 0;
  v_applied_cents integer;
begin
  -- The bill row lock serializes two deliveries for one bill.
  select * into v_bill from app_public.bills where id = p_bill_id for update;
  if v_bill.id is null then
    raise exception 'Bill not found' using errcode = 'NTFND';
  end if;

  select id into v_payment_id
    from app_public.payments
   where method = 'card' and reference = p_payment_intent;
  if v_payment_id is not null then
    return v_payment_id;
  end if;

  v_payment_number := app_public.next_payment_number();
  insert into app_public.payments (payer_id, payment_number, amount_cents, method, reference)
  values (v_bill.payer_id, v_payment_number, p_amount_cents, 'card', p_payment_intent)
  returning id into v_payment_id;

  if v_bill.status = 'issued' then
    v_open_cents := greatest(0, app_private.bill_open_cents(p_bill_id));
  end if;
  v_applied_cents := least(p_amount_cents, v_open_cents);
  if v_applied_cents > 0 then
    insert into app_public.payment_allocations (payment_id, bill_id, amount_cents)
    values (v_payment_id, p_bill_id, v_applied_cents);
    if v_applied_cents = v_open_cents then
      update app_public.bills set status = 'paid', paid_at = now() where id = p_bill_id;
    end if;
  end if;

  if p_amount_cents > v_applied_cents then
    -- The credit's creator is the payer: nobody on staff made it.
    insert into app_public.credits (
      payer_id, student_id, amount_cents, reason, created_by, source_payment_id
    ) values (
      v_bill.payer_id, null, p_amount_cents - v_applied_cents,
      'Excess payment credit from payment ' || v_payment_number, v_bill.payer_id, v_payment_id
    );
  end if;

  return v_payment_id;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_private.record_checkout_payment(uuid, text, integer) from public;
