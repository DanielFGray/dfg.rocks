/*
 * The admin's free-members list. An account with no role is a free member: self-signed-up, not
 * admitted to lessons. app_public.list_free_members gathers what an admin needs to triage one —
 * sign-up date, sign-in provider, last session and the contact-form submissions the member's
 * verified email matches — and app_public.admit_free_member is the list's admit action. Both are
 * security definer, because the provider, the session and the admission live behind the visitor
 * role's reach; each checks the caller's role itself, the way set_user_role does.
 *
 * The submission match is computed in the query and stored nowhere. contact_submissions.email is
 * free text anyone can type, so the match is for the admin to read, never a basis for access.
 * The list keeps spam submissions and marks them with spam_reason, as the inbox labels them.
 *
 * Reruns safely.
 */

create or replace function app_public.list_free_members()
returns table(
  id uuid,
  username app_public.username,
  name text,
  email text,
  created_at timestamptz,
  provider text,
  last_session_at timestamptz,
  submissions json
) as $$
begin
  if app_public.current_user_role() in ('admin', 'teacher') is not true then
    raise exception 'Only staff can read the free-member list' using errcode = 'DNIED';
  end if;

  return query
  select
    u.id,
    u.username,
    u.name,
    (
      select e.email from app_public.user_emails e
      where e.user_id = u.id
      order by e.is_primary desc, e.created_at
      limit 1
    )::text,
    u.created_at,
    coalesce(
      (
        select a.service from app_public.user_authentications a
        where a.user_id = u.id
        order by a.updated_at desc
        limit 1
      ),
      case
        when exists (
          select 1 from app_private.user_secrets s
          where s.user_id = u.id and s.password_hash is not null
        ) then 'password'
      end
    ),
    (select max(x.created_at) from app_private.sessions x where x.user_id = u.id),
    coalesce(
      (
        select json_agg(row_to_json(m.*))
        from (
          select c.id, c.name, c.email, c.instrument, c.format, c.message, c.is_read, c.spam_reason, c.created_at
          from app_public.contact_submissions c
          join app_public.user_emails e
            on lower(e.email) = lower(c.email) and e.is_verified
          where e.user_id = u.id
          order by c.created_at desc
        ) m
      ),
      '[]'::json
    )
  from app_public.users u
  where u.role is null
  order by u.created_at desc;
end;
$$ language plpgsql stable security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.list_free_members() to :DATABASE_VISITOR;

comment on function app_public.list_free_members() is
  E'One row per free member (null role), for the admin''s list: sign-up date, provider (the newest linked login, or ''password'' when the account holds a password and no linked login), the newest session row still held (logout deletes it, so null means no session is held now, not that the member never signed in), and the contact submissions the member''s verified email matches, computed by lower(email) and stored nowhere, spam included and marked by spam_reason. Refuses a non-staff caller.';

create or replace function app_public.admit_free_member(
  p_user_id uuid,
  p_role app_public.user_role
) returns app_public.users as $$
declare
  v_user app_public.users;
begin
  if app_public.current_user_role() is distinct from 'admin' then
    raise exception 'Only an admin can admit a free member' using errcode = 'DNIED';
  end if;
  if p_role in ('student', 'parent') is not true then
    raise exception 'Admit a free member as a student or a parent' using errcode = 'DNIED';
  end if;

  perform app_private.admit_user(p_user_id, p_role);

  select * into v_user from app_public.users where id = p_user_id;
  if not found then
    raise exception 'User not found' using errcode = 'NTFND';
  end if;
  return v_user;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.admit_free_member(uuid, app_public.user_role) to :DATABASE_VISITOR;

comment on function app_public.admit_free_member(uuid, app_public.user_role) is
  E'Admits a free member as a student or a parent through app_private.admit_user, so a role gained meanwhile is kept and the role rules for null roles still apply. Returns the account''s current row, which the caller reads to see an admission that raced it.';

-- The list's "Add to family" action: the admin puts an existing account into a family at once,
-- through the same join step a staff-created account takes. The operator chose the direct add
-- over building a consumable invitation, which the Join/Decline invitations task will design.
create or replace function app_public.add_family_member(
  p_user_id uuid,
  p_family_id uuid
) returns void as $$
begin
  if app_public.current_user_role() is distinct from 'admin' then
    raise exception 'Only an admin can add a member to a family' using errcode = 'DNIED';
  end if;
  if not exists (select 1 from app_public.users where id = p_user_id) then
    raise exception 'User not found' using errcode = 'NTFND';
  end if;
  if exists (
    select 1 from app_public.family_memberships
    where family_id = p_family_id and user_id = p_user_id
  ) then
    raise exception 'That account is already a member' using errcode = 'ISMBR';
  end if;

  perform app_private.join_family(p_family_id, p_user_id);
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

grant execute on function app_public.add_family_member(uuid, uuid) to :DATABASE_VISITOR;

comment on function app_public.add_family_member(uuid, uuid) is
  E'Puts an existing account into a family at once, through app_private.join_family with its owner and billing-contact rules. Does not admit: a member keeps its role until something admits it.';
