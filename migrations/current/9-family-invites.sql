/*
 * Email invitations create the account when they are sent
 * (docs/design/account-invitations.md). An invitation is up to two family_invitations rows:
 * an account invitation (no family) when it created the account, which holds the login link,
 * and a family offer (family and user) that the invited person joins or declines.
 *
 * Reruns safely.
 */

/*
 * The account an invitation creates, with its account invitation and unverified address. The
 * caller has checked who may invite, and holds the address's advisory lock.
 */
create or replace function app_private.create_invited_account(
  p_name text,
  p_email citext,
  p_role app_public.user_role,
  p_message text default null
) returns app_public.users as $$
declare
  v_user app_public.users;
  v_email_id uuid;
begin
  if coalesce(trim(p_name), '') = '' then
    raise exception 'A name is required' using errcode = 'DNIED';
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

  return v_user;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

revoke all on function app_private.create_invited_account(text, citext, app_public.user_role, text) from public;

/* Staff invitations join the chosen family at once, so they make no family offer. */
create or replace function app_public.invite_account(
  p_name text,
  p_email citext,
  p_role app_public.user_role,
  p_family_id uuid default null,
  p_message text default null
) returns app_public.users as $$
declare
  v_user app_public.users;
begin
  if app_public.current_user_role() is null
    or app_public.current_user_role() not in ('admin', 'teacher') then
    raise exception 'Only staff can invite people' using errcode = 'DNIED';
  end if;
  if (p_role in ('student', 'parent')) is not true then
    raise exception 'Invite a student or a parent' using errcode = 'DNIED';
  end if;

  -- Two invitations to one address would both pass the check below without this lock.
  perform pg_advisory_xact_lock(hashtext(lower(p_email::text)));
  if exists (select 1 from app_public.user_emails where email = p_email) then
    raise exception 'An account already uses that email address' using errcode = 'EMTKN';
  end if;

  v_user := app_private.create_invited_account(p_name, p_email, p_role, p_message);
  if p_family_id is not null then
    perform app_private.join_family(p_family_id, v_user.id);
  end if;

  return v_user;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

/*
 * A family owner invites a co-parent by email. An address with no account gets one, as a
 * parent. Either way the invited person joins only when they say so. Inviting the same
 * person again replaces the offer. The result does not say whether the account existed.
 */
drop function if exists app_public.invite_to_family(uuid, citext, citext, text);
create or replace function app_public.invite_to_family(
  p_family_id uuid,
  p_name text,
  p_email citext
) returns void as $$
declare
  v_user_id uuid;
  v_account_invitation_id uuid;
begin
  if app_public.current_user_id() is null then
    raise exception 'You must log in to invite a user' using errcode = 'LOGIN';
  end if;
  if not exists (
    select 1 from app_public.family_memberships
     where family_id = p_family_id and user_id = app_public.current_user_id() and is_owner
  ) then
    raise exception 'You''re not the owner of this family' using errcode = 'DNIED';
  end if;
  -- Checked before the address is looked up, so the refusal says nothing about an account.
  if coalesce(p_name, '') !~ '\S' then
    raise exception 'A name is required' using errcode = 'DNIED';
  end if;

  perform pg_advisory_xact_lock(hashtext(lower(p_email::text)));
  -- Several accounts may hold one address unverified; only one may hold it verified.
  select user_id into v_user_id
    from app_public.user_emails
   where email = p_email
   order by is_verified desc, created_at
   limit 1;

  if exists (
    select 1 from app_public.family_memberships
     where family_id = p_family_id and user_id = v_user_id
  ) then
    raise exception 'Cannot invite someone who is already a member' using errcode = 'ISMBR';
  end if;

  if v_user_id is null then
    select id into v_user_id
      from app_private.create_invited_account(p_name, p_email, 'parent');
  else
    -- Someone who has not claimed their invited account needs its link again, not a notice
    -- to log in.
    update app_public.family_invitations i
       set expires_at = now() + interval '30 days'
      from app_public.users u
     where i.user_id = v_user_id and i.family_id is null and u.id = i.user_id and not u.is_verified
    returning i.id into v_account_invitation_id;
    if v_account_invitation_id is not null then
      perform graphile_worker.add_job(
        'family_invitations__send_invite', json_build_object('id', v_account_invitation_id)
      );
    end if;
  end if;

  delete from app_public.family_invitations
   where family_id = p_family_id and (user_id = v_user_id or email = p_email);
  insert into app_public.family_invitations
    (family_id, user_id, email, invited_role, invited_by, expires_at)
    values (p_family_id, v_user_id, p_email, 'parent', app_public.current_user_id(), now() + interval '30 days');
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

grant execute on function app_public.invite_to_family(uuid, text, citext) to :DATABASE_VISITOR;

/* Staff resend a login link; the account's family offers last as long as the new link. */
create or replace function app_public.resend_account_invitation(p_invitation_id uuid) returns void as $$
declare
  v_user_id uuid;
begin
  if app_public.current_user_role() is null
    or app_public.current_user_role() not in ('admin', 'teacher') then
    raise exception 'Only staff can resend invitations' using errcode = 'DNIED';
  end if;

  update app_public.family_invitations i
    set expires_at = now() + interval '30 days'
    from app_public.users u
    where i.id = p_invitation_id and i.family_id is null and u.id = i.user_id and not u.is_verified
    returning i.user_id into v_user_id;
  if v_user_id is null then
    raise exception 'No pending invitation to resend' using errcode = 'NTFND';
  end if;

  update app_public.family_invitations
    set expires_at = now() + interval '30 days'
    where user_id = v_user_id and family_id is not null;

  update app_private.user_email_secrets s
    set verification_token = encode(gen_random_bytes(32), 'hex')
    from app_public.user_emails e
    where s.user_email_id = e.id and e.user_id = v_user_id and not e.is_verified;

  perform graphile_worker.add_job('family_invitations__send_invite', json_build_object('id', p_invitation_id));
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

/*
 * As in migration 000011, and an offer made to an email address is accepted only by an
 * account that has verified that address: anyone can sign up with someone else's.
 */
create or replace function app_public.family_for_invitation(invitation_id uuid, code text = null)
  returns app_public.families as $$
declare
  v_invitation app_public.family_invitations;
  v_family app_public.families;
begin
  if app_public.current_user_id() is null then
    raise exception 'You must log in to accept an invitation' using errcode = 'LOGIN';
  end if;

  select * into v_invitation from app_public.family_invitations
    where id = invitation_id and family_id is not null;

  if v_invitation is null then
    raise exception 'We could not find that invitation' using errcode = 'NTFND';
  end if;

  if v_invitation.expires_at is not null and v_invitation.expires_at < now() then
    raise exception 'This invitation has expired' using errcode = 'DNIED';
  end if;

  if v_invitation.user_id is not null then
    if v_invitation.user_id is distinct from app_public.current_user_id() then
      raise exception 'That invitation is not for you' using errcode = 'DNIED';
    end if;
    if v_invitation.email is not null and not exists (
      select 1 from app_public.user_emails e
       where e.user_id = app_public.current_user_id()
         and e.email = v_invitation.email
         and e.is_verified
    ) then
      raise exception 'Verify the email address this invitation was sent to, then join' using errcode = 'DNIED';
    end if;
  else
    if v_invitation.code is distinct from code then
      raise exception 'Incorrect invitation code' using errcode = 'DNIED';
    end if;
  end if;

  select * into v_family from app_public.families where id = v_invitation.family_id;

  return v_family;
end;
$$ language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp;

/* The family offers waiting for the signed-in account's answer. */
create or replace function app_public.my_join_requests()
returns table (id uuid, family_name text, inviter_name text) as $$
  select i.id, f.name, inviter.name
    from app_public.family_invitations i
    join app_public.families f on f.id = i.family_id
    left join app_public.users inviter on inviter.id = i.invited_by
   where i.user_id = app_public.current_user_id()
     and (i.expires_at is null or i.expires_at > now())
     and not exists (
       select 1 from app_public.family_memberships m
        where m.family_id = i.family_id and m.user_id = i.user_id
     )
   order by i.created_at;
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_public.my_join_requests() from public;
grant execute on function app_public.my_join_requests() to :DATABASE_VISITOR;

create or replace function app_public.decline_family_invitation(p_invitation_id uuid) returns void as $$
begin
  delete from app_public.family_invitations
   where id = p_invitation_id
     and family_id is not null
     and user_id = app_public.current_user_id();
  if not found then
    raise exception 'We could not find that invitation' using errcode = 'NTFND';
  end if;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_public.decline_family_invitation(uuid) from public;
grant execute on function app_public.decline_family_invitation(uuid) to :DATABASE_VISITOR;

-- An invitation is not membership: the invited person sees the family's name in
-- my_join_requests and nothing else of the family until they join.
drop policy if exists select_invited on app_public.families;
drop policy if exists select_invited on app_public.family_memberships;
drop function if exists app_public.current_user_invited_family_ids();

-- Email invitations from before accounts were made on send: their link no longer works.
update app_public.family_invitations
   set expires_at = now()
 where family_id is not null and user_id is null and email is not null and expires_at is null;
