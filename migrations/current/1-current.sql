-- How a contact-form visitor wants to be reached. Rows saved before the form asked keep '{}'.
alter table app_public.contact_submissions
  add column if not exists contact_methods text[] not null default '{}';

alter table app_public.contact_submissions
  drop constraint if exists contact_methods_known;
alter table app_public.contact_submissions
  add constraint contact_methods_known
  check (contact_methods <@ array['email', 'call', 'text']);

comment on column app_public.contact_submissions.contact_methods is
  'The ways the visitor agreed to be contacted: email, call, text. Empty for rows saved before the form asked.';
