/*
 * An unclaimed invited account is claimed by proving its address: a login link, a
 * provider-verified OAuth email, or a password reset (docs/design/account-invitations.md,
 * "Claiming"). The functions here say which account such a proof signs in to; the login link's
 * half is in 7-magic-link-address.sql.
 *
 * Reruns safely.
 */

-- Staff invited it, and nobody has proven the address or set a way to log in since.
create or replace function app_private.is_unclaimed(p_user_id uuid) returns boolean as $$
  select exists (
    select 1
      from app_public.family_invitations i
      join app_public.users u on u.id = i.user_id
      join app_private.user_secrets s on s.user_id = u.id
      where i.user_id = p_user_id
        and i.family_id is null
        and not u.is_verified
        and s.password_hash is null
        and not exists (
          select 1 from app_public.user_authentications a where a.user_id = u.id
        )
  );
$$ language sql stable set search_path to pg_catalog, public, pg_temp;

/*
 * The address row whose account a proof of v_email signs in to: the verified one, else an
 * unclaimed account's. A row of nulls when neither exists.
 */
create or replace function app_private.email_proof_address(v_email citext)
returns app_public.user_emails as $$
  select e.*
    from app_public.user_emails e
    where e.email = v_email and (e.is_verified or app_private.is_unclaimed(e.user_id))
    order by e.is_verified desc, e.created_at
    limit 1;
$$ language sql stable set search_path to pg_catalog, public, pg_temp;

-- Records that the address was proven. It becomes primary when the account has no primary one.
create or replace function app_private.verify_address(p_email_id uuid) returns void as $$
begin
  update app_private.user_email_secrets
    set verification_token = null
    where user_email_id = p_email_id;
  update app_public.user_emails
    set
      is_verified = true,
      is_primary = is_primary or not exists (
        select 1 from app_public.user_emails other
          where other.user_id = user_emails.user_id and other.is_primary
      )
    where id = p_email_id and not is_verified;
end;
$$ language plpgsql volatile set search_path to pg_catalog, public, pg_temp;

-- Another account has verified this address, so a proof of it no longer signs in to this row's.
create or replace function app_private.is_taken(p_email_id uuid) returns boolean as $$
  select exists (
    select 1
      from app_public.user_emails e
      join app_public.user_emails holder
        on holder.email = e.email and holder.is_verified and holder.id <> e.id
      where e.id = p_email_id
  );
$$ language sql stable set search_path to pg_catalog, public, pg_temp;

/*
 * A signup with an unclaimed account's address makes no second account: it mails that account a
 * login link. True when it did.
 */
create or replace function app_private.send_invitation_login_link(v_email citext)
returns boolean as $$
declare
  v_address app_public.user_emails;
begin
  select * into v_address from app_private.email_proof_address(v_email);
  if v_address.id is null or v_address.is_verified then
    return false;
  end if;
  perform app_private.generate_magic_link(v_email);
  return true;
end;
$$ language plpgsql volatile strict security definer set search_path to pg_catalog, public, pg_temp;

create or replace function app_private.link_or_register_user(
  f_user_id uuid,
  f_service character varying,
  f_identifier character varying,
  f_profile json,
  f_auth_details json
) returns app_public.users as $$
declare
  v_matched_user_id uuid;
  v_matched_authentication_id uuid;
  v_email citext;
  v_name text;
  v_avatar_url text;
  v_user app_public.users;
  v_user_email app_public.user_emails;
begin
  -- See if a user account already matches these details
  select id, user_id
    into v_matched_authentication_id, v_matched_user_id
    from app_public.user_authentications
    where service = f_service
    and identifier = f_identifier
    limit 1;

  if v_matched_user_id is not null and f_user_id is not null and v_matched_user_id <> f_user_id then
    raise exception 'A different user already has this account linked.' using errcode = 'TAKEN';
  end if;

  v_email = f_profile ->> 'email';
  v_name := f_profile ->> 'name';
  v_avatar_url := f_profile ->> 'avatar_url';

  if v_matched_authentication_id is null then
    if f_user_id is not null then
      -- Link new account to logged in user account
      insert into app_public.user_authentications (user_id, service, identifier, details) values
        (f_user_id, f_service, f_identifier, f_profile) returning id, user_id into v_matched_authentication_id, v_matched_user_id;
      insert into app_private.user_authentication_secrets (user_authentication_id, details) values
        (v_matched_authentication_id, f_auth_details);
      perform graphile_worker.add_job(
        'user__audit',
        json_build_object(
          'type', 'linked_account',
          'user_id', f_user_id,
          'extra1', f_service,
          'extra2', f_identifier,
          'current_user_id', app_public.current_user_id()
        ));
    elsif v_email is not null
      and coalesce((f_profile ->> 'email_verified')::boolean, false) is true then
      -- Link by email only when the provider marks the address verified; an
      -- unverified provider address must not sign in as an existing user.
      select * into v_user_email from app_private.email_proof_address(v_email);
      if v_user_email.id is not null then
        -- Claims an unclaimed invited account.
        perform app_private.verify_address(v_user_email.id);
        insert into app_public.user_authentications (user_id, service, identifier, details) values
          (v_user_email.user_id, f_service, f_identifier, f_profile) returning id, user_id into v_matched_authentication_id, v_matched_user_id;
        insert into app_private.user_authentication_secrets (user_authentication_id, details) values
          (v_matched_authentication_id, f_auth_details);
        perform graphile_worker.add_job(
          'user__audit',
          json_build_object(
            'type', 'linked_account',
            'user_id', v_user_email.user_id,
            'extra1', f_service,
            'extra2', f_identifier,
            'current_user_id', app_public.current_user_id()
          ));
      end if;
    end if;
  end if;

  if v_matched_user_id is null and f_user_id is null and v_matched_authentication_id is null then
    -- Create and return a new user account
    return app_private.register_user(
      f_service,
      f_identifier,
      f_profile,
      f_auth_details,
      coalesce((f_profile ->> 'email_verified')::boolean, false)
    );
  end if;

  if v_matched_authentication_id is null then
    -- v_matched_authentication_id is null
    -- -> v_matched_user_id is null (they're paired)
    -- -> f_user_id is not null (because the if clause above)
    -- -> v_matched_authentication_id is not null (because of the separate if block above creating a user_authentications)
    -- -> contradiction.
    raise exception 'This should not occur';
  end if;

  update app_public.user_authentications
    set details = f_profile
    where id = v_matched_authentication_id;
  update app_private.user_authentication_secrets
    set details = f_auth_details
    where user_authentication_id = v_matched_authentication_id;
  update app_public.users
    set
      name = coalesce(users.name, v_name),
      avatar_url = coalesce(users.avatar_url, v_avatar_url)
    where id = v_matched_user_id
    returning  * into v_user;
  return v_user;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

create or replace function app_private.reset_password(user_id uuid, reset_token text, new_password text) returns app_private.sessions as $$
declare
  v_user app_public.users;
  v_user_secret app_private.user_secrets;
  v_token_max_duration interval = interval '3 days';
  v_session app_private.sessions;
begin
  select users.* into v_user
  from app_public.users
  where id = user_id;

  if v_user is null then
    return null;
  end if;

  -- Load their secrets
  select * into v_user_secret from app_private.user_secrets
  where user_secrets.user_id = v_user.id;

  -- Have there been too many reset attempts?
  if (
    v_user_secret.first_failed_reset_password_attempt is not null
  and
    v_user_secret.first_failed_reset_password_attempt > NOW() - v_token_max_duration
  and
    v_user_secret.failed_reset_password_attempts >= 20
  ) then
    raise exception 'Password reset locked - too many reset attempts' using errcode = 'LOCKD';
  end if;

  -- Not too many reset attempts, let's check the token
  if v_user_secret.reset_password_token is null
     or v_user_secret.reset_password_token is distinct from reset_token
     or v_user_secret.reset_password_token_generated is null
     or v_user_secret.reset_password_token_generated < now() - v_token_max_duration then
    -- Wrong or expired token, bump all the attempt tracking figures
    update app_private.user_secrets
    set
      failed_reset_password_attempts = (case when first_failed_reset_password_attempt is null or first_failed_reset_password_attempt < now() - v_token_max_duration then 1 else failed_reset_password_attempts + 1 end),
      first_failed_reset_password_attempt = (case when first_failed_reset_password_attempt is null or first_failed_reset_password_attempt < now() - v_token_max_duration then now() else first_failed_reset_password_attempt end)
    where user_secrets.user_id = v_user.id;
    return null;
  end if;

  -- Excellent - they're legit
  -- perform app_private.assert_valid_password(new_password);

  -- The mailed token proves the address. This claims an unclaimed invited account, which has
  -- only the invited address; it must be asked before the password below is set.
  -- Once another account has verified that address, the link is dead.
  if app_private.is_unclaimed(v_user.id) then
    if exists (
      select 1 from app_public.user_emails e
        where e.user_id = v_user.id and app_private.is_taken(e.id)
    ) then
      return null;
    end if;
    perform app_private.verify_address(e.id)
      from app_public.user_emails e where e.user_id = v_user.id;
  end if;

  -- Let's reset the password as requested
  update app_private.user_secrets
  set
    password_hash = crypt(new_password, gen_salt('bf')),
    failed_password_attempts = 0,
    first_failed_password_attempt = null,
    reset_password_token = null,
    reset_password_token_generated = null,
    failed_reset_password_attempts = 0,
    first_failed_reset_password_attempt = null
  where user_secrets.user_id = v_user.id;

  -- Revoke the users' sessions
  delete from app_private.sessions
  where sessions.user_id = v_user.id;

  -- Notify user their password was reset
  perform graphile_worker.add_job(
    'user__audit',
    json_build_object(
      'type', 'reset_password',
      'user_id', v_user.id,
      'current_user_id', app_public.current_user_id()
    ));

  -- Create a new session for the user
  insert into app_private.sessions (user_id) values (v_user.id) returning * into v_session;
  return v_session;
end;
$$ language plpgsql strict volatile;

-- The reset goes to the account a proof of the address signs in to.
create or replace function app_public.forgot_password(email citext) returns void as $$
declare
  v_user_email app_public.user_emails;
  v_token text;
  v_token_min_duration_between_emails interval = interval '3 minutes';
  v_token_max_duration interval = interval '3 days';
  v_now timestamptz = clock_timestamp(); -- Function can be called multiple during transaction
  v_latest_attempt timestamptz;
begin
  -- Find the matching user_email:
  select * into v_user_email from app_private.email_proof_address(forgot_password.email);
  -- Neither verified nor invited: an ordinary unverified account may still reset its password.
  if v_user_email.id is null then
    select user_emails.* into v_user_email
    from app_public.user_emails
    where user_emails.email = forgot_password.email
    order by id desc;
  end if;

  -- If there is no match:
  if v_user_email is null then
    -- This email doesn't exist in the system; trigger an email stating as much.

    -- We do not allow this email to be triggered more than once every 15
    -- minutes, so we need to track it:
    insert into app_private.unregistered_email_password_resets (email, latest_attempt)
      values (forgot_password.email, v_now)
      on conflict on constraint unregistered_email_pkey
      do update
        set latest_attempt = v_now, attempts = unregistered_email_password_resets.attempts + 1
        where unregistered_email_password_resets.latest_attempt < v_now - interval '15 minutes'
      returning latest_attempt into v_latest_attempt;

    if v_latest_attempt = v_now then
      perform graphile_worker.add_job(
        'user__forgot_password_unregistered_email',
        json_build_object('email', forgot_password.email::text)
      );
    end if;

    -- TODO: we should clear out the unregistered_email_password_resets table periodically.

    return;
  end if;

  -- There was a match.
  -- See if we've triggered a reset recently:
  if exists(
    select 1
    from app_private.user_email_secrets
    where user_email_id = v_user_email.id
    and password_reset_email_sent_at is not null
    and password_reset_email_sent_at > v_now - v_token_min_duration_between_emails
  ) then
    -- If so, take no action.
    return;
  end if;

  -- Fetch or generate reset token:
  update app_private.user_secrets
  set
    reset_password_token = (
      case
      when reset_password_token is null or reset_password_token_generated < v_now - v_token_max_duration
      then encode(gen_random_bytes(7), 'hex')
      else reset_password_token
      end
    ),
    reset_password_token_generated = (
      case
      when reset_password_token is null or reset_password_token_generated < v_now - v_token_max_duration
      then v_now
      else reset_password_token_generated
      end
    )
  where user_id = v_user_email.user_id
  returning reset_password_token into v_token;

  -- Don't allow spamming an email:
  update app_private.user_email_secrets
  set password_reset_email_sent_at = v_now
  where user_email_id = v_user_email.id;

  -- Trigger email send:
  perform graphile_worker.add_job(
    'user__forgot_password',
    json_build_object('id', v_user_email.user_id, 'email', v_user_email.email::text, 'token', v_token)
  );

end;
$$ language plpgsql strict security definer volatile set search_path to pg_catalog, public, pg_temp;
