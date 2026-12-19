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
