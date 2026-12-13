/*
 * When bill reminders started. A reminder goes only for a bill issued after this moment, so the
 * bills that were open before reminders existed (and any a payer settled by hand) get no
 * first-run mail. The row is made when this migration first runs on a database, which is when
 * the feature ships there; running the migration again leaves it as it is.
 */
create table if not exists app_private.bill_reminder_settings (
  singleton boolean primary key default true check (singleton),
  starts_at timestamptz not null default now()
);
insert into app_private.bill_reminder_settings default values on conflict do nothing;

comment on table app_private.bill_reminder_settings is
  'One row: the moment bill reminders started. bills_due_reminder ignores bills issued before it.';

/*
 * The issued bills whose payer is due a reminder: issued after reminders started, an open
 * balance, a payer with an email address, and nothing emailed about the bill for 7 days. A bill
 * never emailed counts from the day it was issued, so a monthly bill and a bill whose first email
 * could not be sent both get their first email 7 days after issue. A bill for a lesson that is
 * not completed is skipped: only a booking-time bill (made before bills moved to completion) is
 * issued for a lesson that has not happened. The worker's daily sweep emails each bill returned.
 * `p_now` is the clock, so a test can ask who is due a week from now.
 */
drop function if exists app_private.bills_due_reminder();
create or replace function app_private.bills_due_reminder(p_now timestamptz default now())
returns setof uuid as $$
  select b.id
    from app_public.bills b
   where b.status = 'issued'
     and b.issued_at >= (select starts_at from app_private.bill_reminder_settings)
     and exists (select 1 from app_public.user_emails e where e.user_id = b.payer_id)
     and not exists (
       select 1
         from app_public.bill_line_items li
         join app_public.lessons l on l.id = li.lesson_id
        where li.bill_id = b.id and l.status <> 'completed'
     )
     and app_private.bill_open_cents(b.id) > 0
     and coalesce(
           (select max(n.sent_at) from app_public.bill_notifications n
             where n.bill_id = b.id and n.channel = 'email'),
           b.issued_at
         ) <= p_now - interval '7 days'
   order by b.issued_at, b.id
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_private.bills_due_reminder(timestamptz) from public;
