-- Beta applications from /for-teachers. The form saves through the owner pool, so the visitor
-- role needs no insert grant; staff read and accept them as the visitor.
create table if not exists app_public.beta_applications (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,
  instruments text not null,
  student_count integer not null check (student_count >= 0),
  current_tools text not null default '',
  -- 1 means a solo teacher; more means a studio with that many teachers.
  teacher_count integer not null check (teacher_count >= 1),
  accepted boolean not null default false,
  created_at timestamptz not null default now(),
  constraint beta_instruments_length check (length(instruments) <= 500),
  constraint beta_current_tools_length check (length(current_tools) <= 2000)
);

alter table app_public.beta_applications enable row level security;

drop policy if exists admin_all on app_public.beta_applications;
create policy admin_all on app_public.beta_applications
  using (app_public.current_user_role() in ('admin', 'teacher'));

grant select on app_public.beta_applications to :DATABASE_VISITOR;
grant update (accepted) on app_public.beta_applications to :DATABASE_VISITOR;

comment on table app_public.beta_applications is
  'Applications to the hosted beta, from the public /for-teachers form.';
comment on column app_public.beta_applications.accepted is
  'Set by staff. Accepted rows fill the beta''s spots, which the page reads.';
