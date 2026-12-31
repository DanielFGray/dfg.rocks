/*
 * A magic link names the address it was mailed to. Following it proves that address and no other
 * one of the account's (docs/design/account-invitations.md, "Login links").
 *
 * Reruns safely.
 */

alter table app_private.user_secrets
  add column if not exists magic_link_email_id uuid
    references app_public.user_emails (id) on delete set null;

comment on column app_private.user_secrets.magic_link_email_id is
  'The address magic_link_token was mailed to. Null once that address is removed, which ends the link.';

create or replace function app_private.generate_magic_link(v_email citext)
returns void as $$
declare
  v_address app_public.user_emails;
  v_token text;
begin
  select * into v_address
    from app_public.user_emails
    where email = v_email and is_verified;
  if not found then
    return; -- silently ignore unknown emails
  end if;
  v_token := encode(gen_random_bytes(32), 'hex');
  update app_private.user_secrets
    set magic_link_token = v_token,
        magic_link_token_expires_at = now() + interval '15 minutes',
        magic_link_email_id = v_address.id
    where user_id = v_address.user_id;
  perform graphile_worker.add_job(
    'user__magic_link',
    json_build_object('id', v_address.user_id, 'email', v_email::text, 'token', v_token)
  );
end;
$$ language plpgsql strict security definer set search_path to pg_catalog, public, pg_temp;

/*
 * Consumes a magic link token or an email's sign-in link token. Returns the user, or null. A magic
 * link also verifies the address it names. A bill email's link verifies nothing: it is only made
 * for a verified address.
 */
create or replace function app_private.verify_magic_link(v_token text)
returns app_public.users as $$
declare
  v_secrets app_private.user_secrets;
  v_user_id uuid;
  v_user app_public.users;
begin
  select * into v_secrets from app_private.user_secrets
    where magic_link_token = v_token
      and magic_link_token_expires_at > now()
      and magic_link_email_id is not null
    for update;
  if found then
    update app_private.user_secrets
      set magic_link_token = null,
          magic_link_token_expires_at = null,
          magic_link_email_id = null
      where user_id = v_secrets.user_id;
    update app_public.user_emails
      set
        is_verified = true,
        is_primary = is_primary or not exists (
          select 1 from app_public.user_emails other
            where other.user_id = user_emails.user_id and other.is_primary
        )
      where id = v_secrets.magic_link_email_id and not is_verified;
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
