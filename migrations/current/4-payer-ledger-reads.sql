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
