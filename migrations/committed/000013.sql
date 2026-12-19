--! Previous: sha1:d6cf3f03b120f98f3ae601dfbf44569a50db2e18
--! Hash: sha1:a889de76e9abd89a1e10176b6c308ee45015021e

--! split: 1-notices.sql
-- Notices: what a user is told about, and by which channel. A user gets every kind of notice by
-- every channel unless a row in notice_opt_outs turns that pair off, so a new account starts with
-- everything on and needs no row. Security mail and bill emails are not notices: they always go.

create table if not exists app_public.notice_opt_outs (
  user_id uuid not null default app_public.current_user_id() references app_public.users on delete cascade,
  kind text not null,
  channel text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, kind, channel)
);

-- The kinds and channels the app delivers. Each later kind or channel widens these checks.
alter table app_public.notice_opt_outs drop constraint if exists notice_opt_outs_kind_check;
alter table app_public.notice_opt_outs add constraint notice_opt_outs_kind_check check (kind in ('message'));
alter table app_public.notice_opt_outs drop constraint if exists notice_opt_outs_channel_check;
alter table app_public.notice_opt_outs add constraint notice_opt_outs_channel_check check (channel in ('email', 'push'));

alter table app_public.notice_opt_outs enable row level security;

drop policy if exists select_own on app_public.notice_opt_outs;
create policy select_own on app_public.notice_opt_outs for select
  using (user_id = app_public.current_user_id());
drop policy if exists insert_own on app_public.notice_opt_outs;
create policy insert_own on app_public.notice_opt_outs for insert
  with check (user_id = app_public.current_user_id());
drop policy if exists delete_own on app_public.notice_opt_outs;
create policy delete_own on app_public.notice_opt_outs for delete
  using (user_id = app_public.current_user_id());

grant select, insert (kind, channel), delete on app_public.notice_opt_outs to :DATABASE_VISITOR;

comment on table app_public.notice_opt_outs is
  'Each row turns off one kind of notice by one channel for its user. No row means on.';

-- The token in a notice email's unsubscribe link, which turns a notice off without sign-in. It can
-- only turn notices off, so it is kept as it is, not hashed.
alter table app_private.user_secrets
  add column if not exists notice_token text not null default encode(gen_random_bytes(18), 'hex');
-- The newest message an unread-messages email has covered, so the next email lists only newer ones.
-- It starts when the account (or this migration) does, so the first email does not list every
-- message left unread before message email existed.
alter table app_private.user_secrets
  add column if not exists messages_emailed_until timestamptz;
update app_private.user_secrets set messages_emailed_until = now()
  where messages_emailed_until is null;
alter table app_private.user_secrets
  alter column messages_emailed_until set default now(),
  alter column messages_emailed_until set not null;

/*
 * The users told about a message to `recipient_id`: the recipient, and when the recipient is a
 * student, each parent in the student's families. Every one of them can read the message
 * (app_public.messages' select_own policy lets family members read it).
 */
create or replace function app_private.message_notified_users(recipient_id uuid) returns setof uuid as $$
  select recipient_id
  union
  select parent.user_id
    from app_public.users student
    join app_public.family_memberships student_membership on student_membership.user_id = student.id
    join app_public.family_memberships parent on parent.family_id = student_membership.family_id
    join app_public.users parent_user on parent_user.id = parent.user_id
   where student.id = recipient_id
     and student.role = 'student'
     and parent_user.role = 'parent';
$$ language sql stable security definer set search_path to pg_catalog, public, pg_temp;

revoke all on function app_private.message_notified_users(uuid) from public;

/*
 * Turns off one kind of notice by one channel for a user whose unsubscribe token matches, for the
 * link in a notice email. Returns false when the token does not match.
 */
create or replace function app_private.unsubscribe_notice(
  p_user_id uuid, p_kind text, p_channel text, p_token text
) returns boolean as $$
begin
  if not exists (
    select 1 from app_private.user_secrets where user_id = p_user_id and notice_token = p_token
  ) then
    return false;
  end if;
  insert into app_public.notice_opt_outs (user_id, kind, channel)
    values (p_user_id, p_kind, p_channel)
    on conflict do nothing;
  return true;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

revoke all on function app_private.unsubscribe_notice(uuid, text, text, text) from public;

-- A new message queues messages__notify, which picks who to tell and how.
drop trigger if exists _500_notify on app_public.messages;
create trigger _500_notify after insert on app_public.messages
  for each row execute procedure app_private.tg__add_job('messages__notify');

--! split: 2-push.sql
-- Browser push (docs/design/notices.md, "Browser push"). The worker posts each push to the address
-- the user's browser gave, signed with this site's VAPID key.

-- One VAPID key pair per site URL, made on first use. A subscription is bound to the key it was made
-- with, so a copy of this database served at another URL (the staged copy) makes its own key and
-- never pushes to the subscriptions the copy carries.
create table if not exists app_private.push_keys (
  site_url text primary key,
  public_key text not null,
  private_key text not null,
  created_at timestamptz not null default now()
);

-- One row per browser that turned push on. It belongs to the session that sent it: signing out,
-- expiry or a password reset deletes the session and so stops push on that browser.
create table if not exists app_private.push_subscriptions (
  endpoint text primary key,
  session_id uuid not null references app_private.sessions on delete cascade,
  site_url text not null references app_private.push_keys on delete cascade,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists push_subscriptions_session_id_idx on app_private.push_subscriptions (session_id);

-- Which tab of the session has focus, and until when. A focused tab renews it while it keeps focus,
-- so a tab that closes without saying so stops counting at focused_until. The worker sends a user no
-- push while one of their sessions has focus.
alter table app_private.sessions add column if not exists focused_tab text;
alter table app_private.sessions add column if not exists focused_until timestamptz;

--! split: 3-mileage.sql
-- Mileage on home visits (docs/design/paid-booking.md, "Mileage"). A lesson at the student's home
-- copies its mileage when it is created, from the student's stored miles and the admin settings,
-- so a later address change does not change it. One rule prices the miles (app_public.mileage_cents)
-- and one trigger applies it to every way a lesson is made.

/*
 * max(0, round-trip miles - free radius miles) x rate per mile, in cents. Miles count in whole
 * tenths of a mile (each rounded half up), so the only rounding in the charge is the last step:
 * the cents round half up.
 */
create or replace function app_public.mileage_cents(
  p_round_trip_miles double precision,
  p_free_radius_miles double precision,
  p_rate_per_mile_cents integer
) returns integer as $$
  select floor(
    (greatest(0, round(p_round_trip_miles::numeric * 10) - round(p_free_radius_miles::numeric * 10))
      * p_rate_per_mile_cents + 5) / 10
  )::integer
$$ language sql immutable strict set search_path to pg_catalog, pg_temp;

grant execute on function app_public.mileage_cents(double precision, double precision, integer)
  to :DATABASE_VISITOR;

/* The miles a home visit uses: staff's override when set, else the computed round trip. */
create or replace function app_public.home_address_miles(h app_public.home_addresses)
returns double precision as $$
  select coalesce(h.miles_override, h.round_trip_miles)
$$ language sql stable set search_path to pg_catalog, pg_temp;

grant execute on function app_public.home_address_miles(app_public.home_addresses)
  to :DATABASE_VISITOR;

/*
 * The mileage a home visit for this student costs now: 0 when mileage is not set up (no home base
 * address), null when the student's miles are not known (no address, the miles job has not
 * finished, or the address could not be found, and staff have not entered miles).
 */
create or replace function app_private.student_mileage_cents(p_student_id uuid) returns integer as $$
declare
  v_settings jsonb;
  v_miles double precision;
begin
  select value into v_settings from app_private.admin_settings where key = 'mileage_settings';
  if coalesce(v_settings ->> 'home_base_address', '') = '' then
    return 0;
  end if;
  select app_public.home_address_miles(h) into v_miles
    from app_public.home_addresses h where h.student_id = p_student_id;
  if v_miles is null then
    return null;
  end if;
  return app_public.mileage_cents(
    v_miles,
    (v_settings ->> 'free_radius_miles')::double precision,
    (v_settings ->> 'rate_per_mile_cents')::integer
  );
end;
$$ language plpgsql stable security definer set search_path to pg_catalog, pg_temp;

/* The mileage a home visit would cost the student now, for the student, their family and staff. */
create or replace function app_public.home_visit_mileage_cents(p_student_id uuid) returns integer as $$
begin
  if not (
    app_public.current_user_role() in ('admin', 'teacher')
    or p_student_id = app_public.current_user_id()
    or p_student_id in (select app_public.current_user_family_member_ids())
  ) then
    raise exception 'Student not found' using errcode = 'NTFND';
  end if;
  return app_private.student_mileage_cents(p_student_id);
end;
$$ language plpgsql stable security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.home_visit_mileage_cents(uuid) to :DATABASE_VISITOR;

-- Added once, in one step: the default fills every existing lesson with 0 without firing row
-- triggers (no updated_at bump, no realtime row, no calendar job per lesson). Only the scheduled
-- home visits are then priced, at the student's mileage on the day this runs.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'app_public' and table_name = 'lessons' and column_name = 'mileage_cents'
  ) then
    alter table app_public.lessons
      add column mileage_cents integer default 0 check (mileage_cents >= 0);
    alter table app_public.lessons alter column mileage_cents drop default;
    update app_public.lessons set mileage_cents = app_private.student_mileage_cents(student_id)
     where location_type = 'in_person_teacher_travels' and status = 'scheduled';
  end if;
end;
$$;
comment on column app_public.lessons.mileage_cents is
  'Mileage for a lesson at the student''s home, copied when the lesson was made; 0 for any other place. Null on a home visit made while the student''s miles were not known (a recurring lesson, or one booked before mileage); the miles fill it in once they are known.';

-- Only the database owner's code writes mileage_cents. The visitor had every column; it keeps
-- every column but this one, so a new column needs its own grant here.
revoke insert, update on app_public.lessons from :DATABASE_VISITOR;
grant
  insert (id, student_id, gcal_event_id, scheduled_at, duration_minutes, location_type, status,
    cancellation_reason, cancelled_at, completed_at, created_at, updated_at, cancellation_fee_cents,
    remainder_due_cents, recurring_schedule_id, recurrence_date),
  update (id, student_id, gcal_event_id, scheduled_at, duration_minutes, location_type, status,
    cancellation_reason, cancelled_at, completed_at, created_at, updated_at, cancellation_fee_cents,
    remainder_due_cents, recurring_schedule_id, recurrence_date)
  on app_public.lessons to :DATABASE_VISITOR;

alter table app_public.booking_holds
  add column if not exists mileage_cents integer not null default 0 check (mileage_cents >= 0);
comment on column app_public.booking_holds.mileage_cents is
  'Mileage the held booking will carry, priced when the slot was held. The lesson copies it.';

/*
 * The mileage a new lesson or hold at this place carries: 0 away from the student's home, else
 * the student's current mileage. Unknown miles refuse it unless p_unknown_allowed, which only a
 * recurring lesson passes: a monthly job makes those with no one there to answer.
 */
create or replace function app_private.price_mileage(
  p_student_id uuid,
  p_location_type text,
  p_unknown_allowed boolean
) returns integer as $$
declare
  v_cents integer;
begin
  if p_location_type <> 'in_person_teacher_travels' then
    return 0;
  end if;
  v_cents := app_private.student_mileage_cents(p_student_id);
  if v_cents is null and not p_unknown_allowed then
    raise exception 'A lesson at home needs the driving distance to the student''s address first. Save the address, wait for it to be checked, then book again.'
      using errcode = 'DNIED';
  end if;
  return v_cents;
end;
$$ language plpgsql stable security definer set search_path to pg_catalog, pg_temp;

/*
 * Prices a lesson's mileage when it is made, and again when its place or student changes. A new
 * lesson that arrives with mileage set keeps it: only the database owner's code can set the
 * column (the visitor has no grant on it), and confirm_booking_hold does, to carry the price the
 * hold was given.
 */
create or replace function app_private.tg_lessons__price_mileage() returns trigger as $$
begin
  if tg_op = 'UPDATE'
     and new.location_type is not distinct from old.location_type
     and new.student_id is not distinct from old.student_id then
    return new;
  end if;
  if tg_op = 'INSERT' and new.mileage_cents is not null then
    return new;
  end if;
  new.mileage_cents := app_private.price_mileage(
    new.student_id, new.location_type::text, new.recurring_schedule_id is not null
  );
  return new;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

create or replace function app_private.tg_booking_holds__price_mileage() returns trigger as $$
begin
  new.mileage_cents := app_private.price_mileage(new.student_id, new.location_type::text, false);
  return new;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _300_price_mileage on app_public.lessons;
create trigger _300_price_mileage before insert or update of location_type, student_id
  on app_public.lessons for each row execute procedure app_private.tg_lessons__price_mileage();

drop trigger if exists _300_price_mileage on app_public.booking_holds;
create trigger _300_price_mileage before insert
  on app_public.booking_holds for each row execute procedure app_private.tg_booking_holds__price_mileage();

/* Fills in the scheduled home visits that were made while this student's miles were not known. */
create or replace function app_private.tg_home_addresses__fill_lesson_mileage() returns trigger as $$
begin
  update app_public.lessons
     set mileage_cents = app_private.student_mileage_cents(new.student_id)
   where student_id = new.student_id
     and status = 'scheduled'
     and location_type = 'in_person_teacher_travels'
     and mileage_cents is null;
  return new;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _600_fill_lesson_mileage on app_public.home_addresses;
create trigger _600_fill_lesson_mileage
  after update of round_trip_miles, miles_override on app_public.home_addresses
  for each row
  when (app_public.home_address_miles(new) is not null)
  execute procedure app_private.tg_home_addresses__fill_lesson_mileage();

/*
 * Turns a paid hold into a lesson with its deposit, once. Called by the Stripe webhook as the
 * database owner, with the hold id from the Checkout Session's metadata. Returns one row with the
 * new lesson's id, or with a credit's id when the time was taken after the hold expired; no row
 * when the hold is gone (already confirmed by a redelivered event, or released). The lesson
 * carries the mileage priced when the slot was held.
 */
create or replace function app_private.confirm_booking_hold(p_hold_id uuid, p_payment_intent_id text)
returns table (lesson_id uuid, credit_id uuid) as $$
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

  insert into app_public.lessons
    (student_id, scheduled_at, duration_minutes, location_type, status, mileage_cents)
  values (
    v_hold.student_id, v_hold.scheduled_at, v_hold.duration_minutes, v_hold.location_type,
    'scheduled', v_hold.mileage_cents
  )
  returning id into v_lesson_id;

  insert into app_public.lesson_deposits (lesson_id, amount_cents, status, stripe_payment_intent_id)
  values (v_lesson_id, v_hold.deposit_cents, 'held', p_payment_intent_id);

  return query select v_lesson_id, null::uuid;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

--! split: 4-realtime-window.sql
/*
 * Realtime outbox without a global lock. Each event records the transaction that wrote it. The
 * reader takes events only from transactions older than its snapshot's xmin, all of which have
 * ended, and moves its watermark to that xmin: each window of transactions is read once, so an
 * event whose id was taken early but committed late is not skipped. Writers no longer wait on
 * each other, so a writer that holds a row lock cannot deadlock with one that holds the outbox.
 */
alter table app_private.realtime_events
  add column if not exists tx xid8 not null default pg_current_xact_id();

create index if not exists realtime_events_tx_id_idx
  on app_private.realtime_events (tx, id);

comment on table app_private.realtime_events is
  E'Outbox of realtime change events, written by app_public.tg__graphql_subscription. The API reads them by transaction (tx) below its snapshot xmin, resolves recipients and fans out over SSE.';
comment on column app_private.realtime_events.tx is
  E'The transaction that wrote the event. Events are read once their transaction is older than every running one.';

create or replace function app_public.tg__graphql_subscription() returns trigger as $$
declare
  v_process_new bool = (TG_OP = 'INSERT' OR TG_OP = 'UPDATE');
  v_process_old bool = (TG_OP = 'UPDATE' OR TG_OP = 'DELETE');
  v_event text = TG_ARGV[0];
  v_topic text = TG_ARGV[1];
  v_attribute text = TG_ARGV[2];
  v_record record;
  v_sub text;
  v_last_sub text;
  v_i int = 0;
begin
  for v_i in 0..1 loop
    if (v_i = 0) and v_process_new is true then
      v_record = new;
    elsif (v_i = 1) and v_process_old is true then
      v_record = old;
    else
      continue;
    end if;
    execute 'select $1.' || quote_ident(v_attribute)
      using v_record
      into v_sub;
    -- An update that keeps the subject records one event, not two.
    if v_sub is not null and v_sub is distinct from v_last_sub then
      v_last_sub = v_sub;
      insert into app_private.realtime_events (topic, event, subject)
      values (v_topic, v_event, v_sub);
    end if;
  end loop;
  return v_record;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

--! split: 5-lesson-bill.sql
-- The bill for a lesson is made when staff complete it, not when it is booked
-- (docs/design/paid-booking.md, "Bill and invoice").

drop function if exists app_public.create_single_booking_obligation(uuid);
drop function if exists app_private.create_single_booking_obligation(uuid);

/*
 * One-time sign-in links for emails that open a bill (an invoice and its reminders). The 15-minute
 * magic link keeps one token per user in user_secrets; a bill email is read days later and several
 * can be unread together, so these tokens live in their own table with their own expiry. Only the
 * token's hash is stored, so a copy of the table cannot sign anyone in. A link belongs to its bill
 * and dies with the bill's open state: see tg_bills__drop_sign_in_links.
 */
drop table if exists app_private.sign_in_links;
create table app_private.sign_in_links (
  token_hash text primary key,
  user_id uuid not null references app_public.users (id) on delete cascade,
  bill_id uuid not null references app_public.bills (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index sign_in_links_expires_at on app_private.sign_in_links (expires_at);
create index sign_in_links_bill_id on app_private.sign_in_links (bill_id);

comment on table app_private.sign_in_links is
  'One-time sign-in tokens for links in bill emails. verify_magic_link consumes them.';

/* Makes a link for a bill valid for p_valid, deletes the expired ones, and returns the token to mail. */
drop function if exists app_private.create_sign_in_link(uuid, interval);
create or replace function app_private.create_sign_in_link(
  p_user_id uuid, p_bill_id uuid, p_valid interval
) returns text as $$
declare
  v_token text := encode(gen_random_bytes(32), 'hex');
begin
  delete from app_private.sign_in_links where expires_at < now();
  insert into app_private.sign_in_links (token_hash, user_id, bill_id, expires_at)
  values (encode(digest(v_token, 'sha256'), 'hex'), p_user_id, p_bill_id, now() + p_valid);
  return v_token;
end;
$$ language plpgsql volatile strict security definer set search_path to pg_catalog, public, pg_temp;

/*
 * A bill that is paid or voided has no use for its links. Whatever pays it (a webhook, staff, a
 * credit) changes its status, so the trigger sees every path; a copy of an old email can no
 * longer sign anyone in.
 */
create or replace function app_private.tg_bills__drop_sign_in_links() returns trigger as $$
begin
  delete from app_private.sign_in_links where bill_id = new.id;
  return null;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

drop trigger if exists _drop_sign_in_links on app_public.bills;
create trigger _drop_sign_in_links
  after update of status on app_public.bills
  for each row
  when (new.status <> 'issued' and old.status is distinct from new.status)
  execute function app_private.tg_bills__drop_sign_in_links();

/* Consumes a magic link token or an email's sign-in link token. Returns the user, or null. */
create or replace function app_private.verify_magic_link(v_token text)
returns app_public.users as $$
declare
  v_secrets app_private.user_secrets;
  v_user_id uuid;
  v_user app_public.users;
begin
  select * into v_secrets from app_private.user_secrets
    where magic_link_token = v_token
      and magic_link_token_expires_at > now();
  if found then
    update app_private.user_secrets
      set magic_link_token = null, magic_link_token_expires_at = null
      where user_id = v_secrets.user_id;
    v_user_id := v_secrets.user_id;
  else
    delete from app_private.sign_in_links
     where token_hash = encode(digest(v_token, 'sha256'), 'hex')
       and expires_at > now()
    returning user_id into v_user_id;
  end if;
  if v_user_id is null then
    return null;
  end if;
  select * into v_user from app_public.users where id = v_user_id;
  return v_user;
end;
$$ language plpgsql strict security definer set search_path to pg_catalog, public, pg_temp;

/*
 * What a bill still asks of its payer: its total and adjustments, less the credits applied to it
 * and the payments allocated to it.
 */
create or replace function app_private.bill_open_cents(p_bill_id uuid) returns integer as $$
  select (
    b.total_cents
    + coalesce((select sum(amount_cents) from app_public.bill_adjustments where bill_id = b.id), 0)
    - coalesce((select sum(amount_cents) from app_public.credit_applications where bill_id = b.id), 0)
    - coalesce((select sum(amount_cents) from app_public.payment_allocations where bill_id = b.id), 0)
  )::integer
  from app_public.bills b
  where b.id = p_bill_id
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

/*
 * Bills a completed lesson and returns its bill id (null when nothing is owed). Staff call it from
 * completion, in the transaction that marks the lesson completed.
 *
 * The charge:
 *   pay-per-lesson  the lesson's price at its length, plus its mileage;
 *   monthly plan    the minutes beyond the plan's length, priced at the plan's rate in effect on
 *                   the lesson's date, plus its mileage. A lesson within the plan owes nothing.
 * A held deposit is captured here: it becomes a credit for the payer, applied to the bill's open
 * balance, and what the bill does not use stays as credit. A bill the deposit covers is paid.
 *
 * A lesson booked before bills moved to completion already has an issued bill, made at booking
 * for the lesson's price alone. That bill is kept (an issued bill's amounts cannot change): the
 * deposit is applied to it and no second bill is made. Its mileage is not added.
 *
 * Calling it again for the same lesson changes nothing: the lesson row lock serializes callers,
 * the bill is found rather than made again, and a deposit is captured once. An open balance queues
 * the invoice email, once per bill.
 */
create or replace function app_public.bill_completed_lesson(p_lesson_id uuid)
returns uuid as $$
declare
  v_lesson app_public.lessons;
  v_rate app_public.student_rates;
  v_lesson_date date;
  v_plan_cents integer;
  v_plan_minutes integer;
  v_extra_minutes integer := 0;
  v_price_cents integer;
  v_total_cents integer;
  v_payer_id uuid;
  v_bill_id uuid;
  v_deposit app_public.lesson_deposits;
  v_credit_id uuid;
  v_open_cents integer := 0;
begin
  if app_public.current_user_role() is distinct from 'admin' then
    raise insufficient_privilege using message = 'Only an admin bills a lesson';
  end if;

  select * into v_lesson from app_public.lessons where id = p_lesson_id for update;
  if v_lesson.id is null then
    raise exception 'Lesson not found' using errcode = 'NTFND';
  end if;
  if v_lesson.status <> 'completed' then
    raise exception 'Only a completed lesson is billed' using errcode = 'DNIED';
  end if;

  select b.id into v_bill_id
    from app_public.bill_line_items bli
    join app_public.bills b on b.id = bli.bill_id
   where bli.lesson_id = p_lesson_id
   limit 1;

  v_payer_id := app_public.payer_id_for_student(v_lesson.student_id);

  if v_bill_id is null then
    select * into v_rate
      from app_public.student_rates sr
     where sr.student_id = v_lesson.student_id and sr.location_type = v_lesson.location_type;
    if v_rate.id is null then
      raise exception 'Set a student rate before completing this lesson' using errcode = 'DNIED';
    end if;
    if v_lesson.mileage_cents is null then
      raise exception 'Set the student''s miles first: this home visit was booked before they were known'
        using errcode = 'DNIED';
    end if;

    v_lesson_date := (v_lesson.scheduled_at at time zone 'America/Chicago')::date;
    if v_rate.billing_model = 'single_booking' then
      v_price_cents := app_public.lesson_price_cents(
        v_rate.rate_cents, v_rate.lesson_duration_minutes, v_lesson.duration_minutes
      );
    else
      select srh.rate_cents, srh.lesson_duration_minutes
        into v_plan_cents, v_plan_minutes
        from app_public.student_rate_history srh
       where srh.student_rate_id = v_rate.id
         and srh.effective_from <= v_lesson_date
         and (srh.effective_until is null or srh.effective_until >= v_lesson_date)
       order by srh.effective_from desc
       limit 1;
      -- A lesson dated before the rate's first history row falls back to the rate as it stands.
      v_plan_cents := coalesce(v_plan_cents, v_rate.rate_cents);
      v_plan_minutes := coalesce(v_plan_minutes, v_rate.lesson_duration_minutes);
      v_extra_minutes := greatest(0, v_lesson.duration_minutes - v_plan_minutes);
      v_price_cents := case
        when v_extra_minutes > 0
          then app_public.lesson_price_cents(v_plan_cents, v_plan_minutes, v_extra_minutes)
        else 0
      end;
    end if;
    v_total_cents := v_price_cents + v_lesson.mileage_cents;

    if v_total_cents > 0 then
      insert into app_public.bills (
        payer_id, bill_number, status, billing_period_start, billing_period_end, due_date,
        subtotal_cents, discount_cents, tax_cents, total_cents
      ) values (
        v_payer_id, app_public.next_bill_number(), 'draft', v_lesson_date, v_lesson_date,
        v_lesson_date, v_total_cents, 0, 0, v_total_cents
      ) returning id into v_bill_id;

      if v_price_cents > 0 then
        insert into app_public.bill_line_items (
          bill_id, student_id, line_type, description, quantity, unit_price_cents, amount_cents,
          lesson_id
        ) values (
          v_bill_id, v_lesson.student_id, 'single_booking',
          case when v_rate.billing_model = 'single_booking'
            then v_lesson.duration_minutes || '-minute lesson'
            else v_extra_minutes || ' minutes beyond the plan''s length'
          end,
          1, v_price_cents, v_price_cents, p_lesson_id
        );
      end if;
      if v_lesson.mileage_cents > 0 then
        insert into app_public.bill_line_items (
          bill_id, student_id, line_type, description, quantity, unit_price_cents, amount_cents,
          lesson_id
        ) values (
          v_bill_id, v_lesson.student_id, 'fee', 'Mileage for the home visit', 1,
          v_lesson.mileage_cents, v_lesson.mileage_cents, p_lesson_id
        );
      end if;
      update app_public.bills set status = 'issued', issued_at = now() where id = v_bill_id;
    end if;
  end if;

  select * into v_deposit
    from app_public.lesson_deposits d
   where d.lesson_id = p_lesson_id and d.status = 'held'
     for update;
  if v_deposit.id is not null then
    update app_public.lesson_deposits set status = 'captured', updated_at = now()
     where id = v_deposit.id;
    insert into app_public.credits (payer_id, student_id, amount_cents, reason, created_by)
    values (
      v_payer_id, v_lesson.student_id, v_deposit.amount_cents,
      'Captured deposit for single booking ' || p_lesson_id::text, app_public.current_user_id()
    )
    returning id into v_credit_id;
    if v_bill_id is not null
       and (select status from app_public.bills where id = v_bill_id) = 'issued' then
      v_open_cents := app_private.bill_open_cents(v_bill_id);
      if v_open_cents > 0 then
        insert into app_public.credit_applications (credit_id, bill_id, amount_cents)
        values (v_credit_id, v_bill_id, least(v_deposit.amount_cents, v_open_cents));
        if v_deposit.amount_cents >= v_open_cents then
          update app_public.bills set status = 'paid', paid_at = now() where id = v_bill_id;
        end if;
      end if;
    end if;
  end if;

  if v_bill_id is not null
     and (select status from app_public.bills where id = v_bill_id) = 'issued' then
    v_open_cents := app_private.bill_open_cents(v_bill_id);
    -- One invoice per bill: a job already queued is replaced by the same job, and a sent one has
    -- left its notification row.
    if v_open_cents > 0
       and not exists (select 1 from app_public.bill_notifications where bill_id = v_bill_id) then
      perform graphile_worker.add_job(
        'bills__email', json_build_object('bill_id', v_bill_id, 'kind', 'invoice'),
        job_key => 'bills__email:invoice:' || v_bill_id::text
      );
    end if;
  else
    v_open_cents := 0;
  end if;

  update app_public.lessons set remainder_due_cents = v_open_cents where id = p_lesson_id;
  return v_bill_id;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_public.bill_completed_lesson(uuid) from public;
grant execute on function app_public.bill_completed_lesson(uuid) to :DATABASE_VISITOR;

--! split: 6-bill-notifications.sql
-- A bill is emailed more than once: its invoice, then reminders and payment notices. Each send
-- is a row, so a bill's rows say when its payer was last written to.
alter table app_public.bill_notifications
  drop constraint if exists bill_notifications_bill_id_channel_key;

--! split: 7-bill-payments.sql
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

--! split: 8-bill-reminders.sql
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

--! split: 9-message-read-by-effective-reader.sql
-- A message is read by the person it is addressed to. A parent acting for a child reads the child's
-- messages, so the recipient test uses the effective user: the child while the parent acts for them
-- (and only a child in the parent's family), the signed-in user otherwise. A sibling the parent is
-- not acting for stays out of reach, and only `is_read` is writable (see the column grant).
drop policy if exists update_recipient on app_public.messages;
create policy update_recipient on app_public.messages for update
  using (recipient_id = app_public.current_effective_user_id());

-- Reading is the only change a visitor makes to a message. A table-wide update grant let the
-- recipient, and now a parent acting for them, rewrite the body, the sender or the recipient.
revoke update on app_public.messages from :DATABASE_VISITOR;
grant update (is_read) on app_public.messages to :DATABASE_VISITOR;

--! split: 10-lifetime-pass.sql
/*
 * The lifetime pass: a one-time purchase that opens the content for its buyer for good.
 * can_read_course (migrations/committed/000009.sql) gains the pass as one more way to reach a
 * course. The pass is personal: it covers its buyer only, never the buyer's family, so it is not
 * in family_payers and no other reader may read through it.
 *
 * The Stripe webhook writes rows as the owner role; the visitor only reads its own pass.
 * Every statement reruns safely (create or replace, if not exists, drop policy if exists).
 */

create table if not exists app_public.lifetime_passes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_public.users(id) on delete cascade,
  -- The Checkout Session that sold the pass. Unique: the webhook records a pass once per session,
  -- so a redelivered event cannot write a second row.
  stripe_checkout_session_id text not null unique,
  -- The payment the session collected, which charge.refunded names when the pass is refunded.
  stripe_payment_intent_id text,
  amount_cents integer not null,
  purchased_at timestamptz not null default now(),
  -- Set when Stripe refunds the payment in full; a partial refund leaves the pass standing.
  revoked_at timestamptz
);

-- Set once Stripe has been asked to end the buyer's monthly subscriptions at their period end.
-- Null while that request is still owed: the webhook retries it without touching the pass.
alter table app_public.lifetime_passes add column if not exists monthly_ended_at timestamptz;

-- Stripe does not order its events, so a full refund can arrive before the payment's completion
-- event. The webhook keeps the refunded payment here, and records a pass for it already revoked.
create table if not exists app_private.refunded_payments (
  stripe_payment_intent_id text primary key,
  refunded_at timestamptz not null default now()
);

comment on table app_private.refunded_payments is
  E'Payment intents Stripe has refunded in full. Written by the webhook as the owner role; no visitor reads it.';

create index if not exists lifetime_passes_user_id on app_public.lifetime_passes(user_id);

comment on table app_public.lifetime_passes is
  E'A lifetime pass a user bought once through Stripe Checkout. Written by the Stripe webhook as the owner role; the visitor reads only its own pass. revoked_at is set by a full refund, which takes the access back.';

alter table app_public.lifetime_passes enable row level security;

drop policy if exists select_visible on app_public.lifetime_passes;
create policy select_visible on app_public.lifetime_passes for select
  using (
    app_public.current_user_role() in ('admin', 'teacher')
    or user_id = app_public.current_user_id()
  );

-- The visitor only reads. The webhook writes as the owner role, which row security does not bind,
-- so no insert, update or delete grant goes to the visitor role.
grant select on app_public.lifetime_passes to :DATABASE_VISITOR;

-- A reader with an unrevoked pass reads every course. The branch stands beside the subscription
-- branch inside the same visibility guard, so an unrelated account still learns nothing about
-- another reader's pass.
create or replace function app_public.can_read_course(
  p_course_id uuid,
  p_reader_id uuid default app_public.current_user_id()
) returns boolean as $$
  with
  -- The learners a reader sees: the reader, and when the reader is a parent, the students in
  -- every family the parent belongs to. A sibling is not a learner of the reader's enrollment.
  learners as (
    select p_reader_id as user_id
    union
    select fm2.user_id
      from app_public.family_memberships fm1
      join app_public.family_memberships fm2 on fm2.family_id = fm1.family_id
      join app_public.users u on u.id = fm2.user_id
     where fm1.user_id = p_reader_id
       and u.role = 'student'
       and exists (
         select 1 from app_public.users r where r.id = p_reader_id and r.role = 'parent'
       )
  ),
  payers as (
    select p.user_id from app_public.family_payers(p_reader_id) as p(user_id)
  )
  select
    -- A public course is readable by anyone, a visitor with no account included. Its answer
    -- names no reader, so it is the same whoever asks about whom. ("and" binds tighter than
    -- "or": everything after this first branch is one branch.)
    exists (
      select 1 from app_public.courses c where c.id = p_course_id and c.visibility = 'public'
    )
    or
    -- Another user's access is reported only to staff and to members of a family the reader
    -- belongs to, so an unrelated account cannot probe it. A visitor with no account has no
    -- reader id, so nothing below applies to it.
    (p_reader_id = app_public.current_user_id()
     or app_public.current_user_role() in ('admin', 'teacher')
     or p_reader_id in (
       select fm.user_id
         from app_public.family_memberships fm
        where fm.family_id in (select app_public.current_user_member_family_ids())
     ))
    and (
      exists (
        select 1 from app_public.users u
         where u.id = p_reader_id and u.role in ('admin', 'teacher')
      )
      -- The course's own level: global needs an admitted account.
      or exists (
        select 1
          from app_public.courses c
          join app_public.users u on u.id = p_reader_id
         where c.id = p_course_id
           and c.visibility = 'global' and u.role is not null
      )
      or exists (
        select 1
          from app_public.enrollments e
         where e.course_id = p_course_id
           and e.student_id in (select user_id from learners)
      )
      or exists (
        select 1
          from app_public.recurring_schedules rs
          join app_public.student_rates sr on sr.id = rs.student_rate_id
         where rs.active
           and rs.starts_on <= (now() at time zone rs.timezone)::date
           and (rs.ends_on is null or rs.ends_on >= (now() at time zone rs.timezone)::date)
           and sr.student_id in (select user_id from learners)
      )
      or exists (
        select 1
          from app_public.subscriptions s
         where s.payer_id in (select user_id from payers)
           and app_public.subscription_is_live(s.status, s.current_period_end)
      )
      or exists (
        select 1
          from app_public.lifetime_passes lp
         where lp.user_id = p_reader_id
           and lp.revoked_at is null
      )
    );
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

comment on function app_public.can_read_course(uuid, uuid) is
  E'Whether a reader may read a course and its content. The reader defaults to the current user. True for staff; for anyone, a visitor with no account included, when the course is public; for an admitted reader (role not null) when it is global; for a reader who is enrolled in the course, or who has an active weekly lesson schedule, where a parent reader counts the schedules and enrollments of the students in their families (any course); or who or whose billing contacts have a live subscription (any course); or who holds an unrevoked lifetime pass, which covers its buyer only (any course). past_due keeps access while Stripe retries the card. A reader other than the current user is reported only to staff and to members of a family the reader belongs to; otherwise the answer is false. The course-access policies all call this function, so changing who may read a course changes it here.';
