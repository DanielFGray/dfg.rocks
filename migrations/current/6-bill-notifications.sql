-- A bill is emailed more than once: its invoice, then reminders and payment notices. Each send
-- is a row, so a bill's rows say when its payer was last written to.
alter table app_public.bill_notifications
  drop constraint if exists bill_notifications_bill_id_channel_key;
