/*
 * The issued bills whose payer is due a reminder: an open balance, and nothing emailed about the
 * bill for 7 days. A bill never emailed counts from the day it was issued, so a monthly bill, a
 * bill of a payer whose first email could not be sent, and a bill from before reminders all get
 * their first email 7 days after issue. The worker's daily sweep emails each bill returned.
 * `p_now` is the clock, so a test can ask who is due a week from now.
 */
drop function if exists app_private.bills_due_reminder();
create or replace function app_private.bills_due_reminder(p_now timestamptz default now())
returns setof uuid as $$
  select b.id
    from app_public.bills b
   where b.status = 'issued'
     and app_private.bill_open_cents(b.id) > 0
     and coalesce(
           (select max(n.sent_at) from app_public.bill_notifications n
             where n.bill_id = b.id and n.channel = 'email'),
           b.issued_at
         ) <= p_now - interval '7 days'
   order by b.issued_at, b.id
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_private.bills_due_reminder(timestamptz) from public;
