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
