-- Only the payer reads a family's bills, payments and credits. A family member who is not the
-- billing contact (a child) reads none of them. The payer is the user whose payer_relation() is
-- "self" (no family) or "billing_contact"; the rows carry that user's id as payer_id.
--
-- These replace the select policies of migrations/committed/000008.sql. The tables that hang off
-- a bill (bill_line_items, bill_adjustments, credit_applications, payment_allocations,
-- bill_notifications, monthly_billing_runs) select through "bill_id in (select id from bills)",
-- so they follow these policies.
drop policy if exists select_bills on app_public.bills;
create policy select_bills on app_public.bills for select using (
  app_public.current_user_role() = 'admin'
  or (
    payer_id = app_public.current_user_id()
    and app_public.payer_relation() in ('self', 'billing_contact')
  )
);

drop policy if exists select_payments on app_public.payments;
create policy select_payments on app_public.payments for select using (
  app_public.current_user_role() = 'admin'
  or (
    payer_id = app_public.current_user_id()
    and app_public.payer_relation() in ('self', 'billing_contact')
  )
);

drop policy if exists select_credits on app_public.credits;
create policy select_credits on app_public.credits for select using (
  app_public.current_user_role() = 'admin'
  or (
    payer_id = app_public.current_user_id()
    and app_public.payer_relation() in ('self', 'billing_contact')
  )
);
