/*
 * users.role is null for a free member: someone with an account who has not been admitted to
 * lessons. app_private.admit_user is how an account gets its first role; the admin role editor
 * (app_public.set_user_role) is the only other writer.
 *
 * Reruns safely.
 */

create or replace function app_private.admit_user(
  p_user_id uuid,
  p_role app_public.user_role default 'student'
) returns void as $$
  update app_public.users set role = p_role where id = p_user_id and role is null;
$$ language sql volatile security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_private.admit_user(uuid, app_public.user_role) from public;

comment on function app_private.admit_user(uuid, app_public.user_role) is
  'Gives a free member (null role) a role. An account that already has a role keeps it.';

-- A lesson rate or a course enrollment admits its student.
create or replace function app_private.tg__admit_student() returns trigger as $$
begin
  perform app_private.admit_user(NEW.student_id);
  return null;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _200_admit_student on app_public.student_rates;
create trigger _200_admit_student
  after insert on app_public.student_rates
  for each row execute function app_private.tg__admit_student();

drop trigger if exists _200_admit_student on app_public.enrollments;
create trigger _200_admit_student
  after insert on app_public.enrollments
  for each row execute function app_private.tg__admit_student();

-- The insert trigger on users schedules the testimonial prompt for an account that starts with a
-- role. This schedules it for one admitted later.
create or replace function app_private.tg_users__schedule_testimonial_prompt() returns trigger as $$
begin
  update app_private.user_secrets
     set testimonial_next_prompt_at =
       now() + make_interval(days => app_private.testimonial_reminder_interval_days())
   where user_id = NEW.id and testimonial_next_prompt_at is null;
  return null;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _500_schedule_testimonial_prompt on app_public.users;
create trigger _500_schedule_testimonial_prompt
  after update of role on app_public.users
  for each row when (OLD.role is null and NEW.role in ('student', 'parent'))
  execute function app_private.tg_users__schedule_testimonial_prompt();

-- Role rules that must hold for a null role -----------------------------------

drop trigger if exists _200_one_family_per_student on app_public.users;
create constraint trigger _200_one_family_per_student
  after update of role on app_public.users
  for each row when (NEW.role = 'student' and OLD.role is distinct from 'student')
  execute function app_private.tg_users__one_family_per_student();

create or replace function app_private.assert_family_billing_contact(p_family_id uuid) returns void as $$
begin
  -- Lock the family row so two transactions that each change one side of the rule (a
  -- student joins as the last parent leaves) cannot both pass. `for no key update` does not
  -- conflict with the key-share locks that foreign keys to the family take, so inserts that
  -- reference the family do not wait on this check. Each check statement below takes a fresh
  -- snapshot after the lock, so it sees the other transaction's commit.
  perform 1 from app_public.families where id = p_family_id for no key update;

  if exists (
    select 1
      from app_public.family_memberships fm
      join app_public.users u on u.id = fm.user_id
     where fm.family_id = p_family_id
       and fm.is_billing_contact
       and u.role is distinct from 'parent'
  ) then
    raise exception 'A family''s billing contact must be a parent' using errcode = 'BLCNT';
  end if;

  if exists (
    select 1
      from app_public.family_memberships fm
      join app_public.users u on u.id = fm.user_id
     where fm.family_id = p_family_id
       and u.role = 'student'
  ) and not exists (
    select 1
      from app_public.family_memberships fm
     where fm.family_id = p_family_id
       and fm.is_billing_contact
  ) then
    raise exception 'A family needs a parent as its billing contact before it can have students' using errcode = 'BLCNT';
  end if;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

create or replace function app_private.join_family(p_family_id uuid, p_user_id uuid) returns void as $$
begin
  -- Lock the family first. A concurrent join then waits for this one to commit, and the
  -- insert below takes its snapshot after that wait, so it sees the owner and billing
  -- contact this join committed. Without the lock, both joins can read "no billing contact"
  -- and the second is dropped by the conflict clause.
  perform 1 from app_public.families where id = p_family_id for no key update;

  -- Name the (family_id, user_id) key so any other violation, such as a second billing
  -- contact, is raised instead of skipped.
  insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
  select
    p_family_id,
    u.id,
    u.role is distinct from 'student' and not exists (
      select 1 from app_public.family_memberships
       where family_id = p_family_id and is_owner
    ),
    u.role is not distinct from 'parent' and not exists (
      select 1 from app_public.family_memberships
       where family_id = p_family_id and is_billing_contact
    )
  from app_public.users u
  where u.id = p_user_id
  on conflict (family_id, user_id) do nothing;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

-- Admission on the paths that create or join an account -------------------------

create or replace function app_public.accept_invitation_to_family(invitation_id uuid, code text default null)
returns void as $$
declare
  v_family app_public.families;
begin
  v_family = app_public.family_for_invitation(invitation_id, code);
  perform app_private.admit_user(
    app_public.current_user_id(),
    coalesce(
      (select i.invited_role::app_public.user_role
         from app_public.family_invitations i
        where i.id = accept_invitation_to_family.invitation_id),
      'student'
    )
  );
  perform app_private.join_family(v_family.id, app_public.current_user_id());
  delete from app_public.family_invitations where id = invitation_id;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

create or replace function app_public.create_child(
  p_family_id uuid,
  p_child_name text
) returns app_public.users as $$
declare
  v_base citext;
  v_username citext;
  v_counter int := 0;
  v_user app_public.users;
begin
  if app_public.current_user_id() is null then
    raise exception 'You must log in to create a child' using errcode = 'LOGIN';
  end if;

  if not exists (
    select 1 from app_public.family_memberships
    where family_memberships.family_id = create_child.p_family_id
    and family_memberships.user_id = app_public.current_user_id()
  ) then
    raise exception 'You must be a member of this family' using errcode = 'DNIED';
  end if;

  v_base := lower(regexp_replace(trim(p_child_name), '\s+', '_', 'g'));
  v_base := regexp_replace(v_base, '[^a-z0-9_]', '', 'g');
  if v_base = '' then
    v_base := 'student';
  end if;

  v_username := v_base;
  loop
    if not exists (select 1 from app_public.users where username = v_username) then
      exit;
    end if;
    v_counter := v_counter + 1;
    v_username := v_base || v_counter::text;
  end loop;

  v_user := app_private.really_create_user(
    username => v_username,
    name => p_child_name,
    avatar_url => null,
    email_is_verified => false,
    email => null,
    password => null
  );

  perform app_private.admit_user(v_user.id);
  select * into v_user from app_public.users where id = v_user.id;

  insert into app_public.family_memberships (family_id, user_id)
    values (create_child.p_family_id, v_user.id);

  return v_user;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

create or replace function app_public.invite_account(
  p_name text,
  p_email citext,
  p_role app_public.user_role,
  p_family_id uuid default null,
  p_message text default null
) returns app_public.users as $$
declare
  v_user app_public.users;
  v_email_id uuid;
begin
  if app_public.current_user_role() is null
    or app_public.current_user_role() not in ('admin', 'teacher') then
    raise exception 'Only staff can invite people' using errcode = 'DNIED';
  end if;
  if (p_role in ('student', 'parent')) is not true then
    raise exception 'Invite a student or a parent' using errcode = 'DNIED';
  end if;
  if coalesce(trim(p_name), '') = '' then
    raise exception 'A name is required' using errcode = 'DNIED';
  end if;

  -- Two invitations to one address would both pass the check below without this lock.
  perform pg_advisory_xact_lock(hashtext(lower(p_email::text)));
  if exists (select 1 from app_public.user_emails where email = p_email) then
    raise exception 'An account already uses that email address' using errcode = 'EMTKN';
  end if;

  v_user := app_private.really_create_user(
    username => app_private.unique_username(p_name),
    name => trim(p_name),
    avatar_url => null,
    email_is_verified => false
  );
  perform app_private.admit_user(v_user.id, p_role);
  select * into v_user from app_public.users where id = v_user.id;

  -- The invitation goes in before the address, so the address's trigger sees it and sends
  -- no separate verification email. Its insert trigger queues the invitation email.
  insert into app_public.family_invitations (user_id, invited_by, message, expires_at)
    values (v_user.id, app_public.current_user_id(), nullif(trim(p_message), ''), now() + interval '30 days');

  insert into app_public.user_emails (user_id, email) values (v_user.id, p_email)
    returning id into v_email_id;
  -- The verification token is a login credential here, so it gets the magic link's length.
  update app_private.user_email_secrets
    set verification_token = encode(gen_random_bytes(32), 'hex')
    where user_email_id = v_email_id;

  if p_family_id is not null then
    perform app_private.join_family(p_family_id, v_user.id);
  end if;

  return v_user;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

/*
 * Refusals that a null role would skip. With no role, `current_user_role() = 'admin'` is null,
 * `if not (null or false) then` does not run, and the function goes on. `is not true` refuses on
 * null as it does on false.
 */

create or replace function app_public.enqueue_prepaid_lesson_generation(payment_id uuid)
returns void as $$
begin
  if (app_public.current_user_role() in ('admin', 'teacher')) is not true then
    raise insufficient_privilege using message = 'Only admins and teachers may enqueue lesson generation';
  end if;

  perform graphile_worker.add_job(
    'lessons__generate_prepaid_period',
    json_build_object(
      'studentId', (select mp.student_id from app_public.monthly_payments mp where mp.id = payment_id),
      'billingMonth', (select to_char(mp.billing_month, 'YYYY-MM-DD') from app_public.monthly_payments mp where mp.id = payment_id),
      -- The staff member who asked for the lessons, who gets no lesson-change notice.
      'actorId', app_public.current_user_id()
    ),
    job_key := 'lessons__generate_prepaid_period:' || payment_id::text,
    job_key_mode := 'replace'
  );
end;
$$ language plpgsql volatile security definer
set search_path to pg_catalog, public, pg_temp;

create or replace function app_public.settle_single_booking_cancellation(
  p_lesson_id uuid, p_captured_deposit_cents integer default 0
) returns void as $$
declare
  v_student_id uuid;
  v_payer_id uuid;
  v_bill_id uuid;
  v_reason text;
begin
  select student_id into v_student_id
    from app_public.lessons
   where id = p_lesson_id;
  if v_student_id is null then
    raise exception 'Lesson not found' using errcode = 'NTFND';
  end if;
  if (
    app_public.current_user_role() = 'admin'
    or v_student_id = app_public.current_user_id()
    or v_student_id in (select app_public.current_user_family_member_ids())
  ) is not true then
    raise insufficient_privilege using message = 'Not authorized to settle this booking';
  end if;

  select b.id, b.payer_id into v_bill_id, v_payer_id
    from app_public.bill_line_items bli
    join app_public.bills b on b.id = bli.bill_id
   where bli.lesson_id = p_lesson_id
   limit 1;
  if v_bill_id is null then
    return;
  end if;

  update app_public.bills
     set status = case when status in ('draft', 'issued') then 'cancelled' else status end,
         cancelled_at = case when status in ('draft', 'issued') then now() else cancelled_at end
   where id = v_bill_id;

  if p_captured_deposit_cents > 0 then
    v_reason := 'Captured deposit for cancelled single booking ' || p_lesson_id::text;
    insert into app_public.credits (payer_id, student_id, amount_cents, reason, created_by)
    select v_payer_id, v_student_id, p_captured_deposit_cents, v_reason, app_public.current_user_id()
    where not exists (
      select 1 from app_public.credits
       where payer_id = v_payer_id and reason = v_reason
    );
  end if;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

create or replace function app_public.home_visit_mileage_cents(p_student_id uuid) returns integer as $$
begin
  if (
    app_public.current_user_role() in ('admin', 'teacher')
    or p_student_id = app_public.current_user_id()
    or p_student_id in (select app_public.current_user_family_member_ids())
  ) is not true then
    raise exception 'Student not found' using errcode = 'NTFND';
  end if;
  return app_private.student_mileage_cents(p_student_id);
end;
$$ language plpgsql stable security definer set search_path to pg_catalog, pg_temp;

create or replace function app_public.settle_lesson_deposit(
  p_lesson_id uuid,
  p_outcome text
) returns table (deposit_id uuid, amount_cents integer, stripe_payment_intent_id text) as $$
declare
  v_student_id uuid;
  v_payer_id uuid;
  v_is_staff boolean := coalesce(app_public.current_user_role() in ('admin', 'teacher'), false);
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
  if (
    v_is_staff
    or v_student_id = app_public.current_user_id()
    or v_student_id in (select app_public.current_user_family_member_ids())
  ) is not true then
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

-- The same rule for an answer: a free member who asks about another reader gets false, not null.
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
     )) is true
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

-- The column, and the accounts that were never admitted -------------------------

-- Runs once, while the column still refuses null: a later run must not clear a role an admin
-- has set since. An account staff invited (an invitation with no family) stays admitted.
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'app_public' and table_name = 'users'
       and column_name = 'role' and is_nullable = 'NO'
  ) then
    alter table app_public.users
      alter column role drop not null,
      alter column role drop default;

    update app_public.users u
       set role = null
     where u.role = 'student'
       and not exists (select 1 from app_public.family_memberships m where m.user_id = u.id)
       and not exists (select 1 from app_public.student_rates r where r.student_id = u.id)
       and not exists (select 1 from app_public.enrollments e where e.student_id = u.id)
       and not exists (
         select 1 from app_public.family_invitations i
          where i.user_id = u.id and i.family_id is null
       );

    -- Run the deferred checks now, so a later statement can still alter the table.
    set constraints all immediate;
    set constraints all deferred;
  end if;
end;
$$;

comment on column app_public.users.role is
  'Null for a free member: an account that has not been admitted to lessons.';
