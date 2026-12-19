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
