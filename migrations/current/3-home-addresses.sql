-- A student's home address and the driving miles from the studio's home base.
-- The family or staff enter the address. A job geocodes it and stores the round-trip miles in
-- round_trip_miles; the job runs as the table owner, so the visitor has no grant on the computed
-- columns. Staff correct the miles through set_home_address_miles.
create table if not exists app_public.home_addresses (
  student_id uuid primary key references app_public.users on delete cascade,
  address text not null check (length(btrim(address)) between 1 and 300),
  round_trip_miles double precision check (round_trip_miles >= 0),
  miles_override double precision check (miles_override >= 0),
  miles_status text not null default 'pending' check (miles_status in ('pending', 'ready', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table app_public.home_addresses is
  'One home address per student. Its round-trip driving miles come from the home base in admin settings.';
comment on column app_public.home_addresses.round_trip_miles is
  'Round-trip driving miles from the home base, set by the miles job. Null until the job finishes.';
comment on column app_public.home_addresses.miles_override is
  'Miles staff entered by hand. It wins over round_trip_miles until the address changes.';
comment on column app_public.home_addresses.miles_status is
  'pending: the miles job has not finished; ready: round_trip_miles is set; failed: the address could not be found.';

alter table app_public.home_addresses enable row level security;

drop trigger if exists _100_timestamps on app_public.home_addresses;
create trigger _100_timestamps
  before insert or update on app_public.home_addresses
  for each row execute procedure app_private.tg__timestamps();

-- Who may read and change a student's address: the student, a parent in the student's family, and staff.
create or replace function app_public.can_edit_home_address(p_student_id uuid) returns boolean as $$
  select app_public.current_user_role() in ('admin', 'teacher')
      or p_student_id = app_public.current_user_id()
      or (app_public.current_user_role() = 'parent'
          and p_student_id in (select app_public.current_user_family_member_ids()));
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

drop policy if exists select_editor on app_public.home_addresses;
create policy select_editor on app_public.home_addresses for select
  using (app_public.can_edit_home_address(student_id));
drop policy if exists insert_editor on app_public.home_addresses;
create policy insert_editor on app_public.home_addresses for insert
  with check (app_public.can_edit_home_address(student_id));
drop policy if exists update_editor on app_public.home_addresses;
create policy update_editor on app_public.home_addresses for update
  using (app_public.can_edit_home_address(student_id))
  with check (app_public.can_edit_home_address(student_id));
drop policy if exists delete_editor on app_public.home_addresses;
create policy delete_editor on app_public.home_addresses for delete
  using (app_public.can_edit_home_address(student_id));

revoke all on app_public.home_addresses from :DATABASE_VISITOR;
grant select, delete on app_public.home_addresses to :DATABASE_VISITOR;
grant insert (student_id, address) on app_public.home_addresses to :DATABASE_VISITOR;
grant update (address) on app_public.home_addresses to :DATABASE_VISITOR;

-- A new address starts with no miles: the computed and overridden miles described the old one.
create or replace function app_private.tg_home_addresses__reset_miles() returns trigger as $$
begin
  new.round_trip_miles := null;
  new.miles_override := null;
  new.miles_status := 'pending';
  return new;
end;
$$ language plpgsql volatile set search_path to pg_catalog, pg_temp;

drop trigger if exists _200_reset_miles on app_public.home_addresses;
create trigger _200_reset_miles
  before update of address on app_public.home_addresses
  for each row when (old.address is distinct from new.address)
  execute function app_private.tg_home_addresses__reset_miles();

-- The row change authorizes and commits the miles job. The visitor has no general access to
-- graphile-worker, and OpenRouteService is called only after this commits.
create or replace function app_private.tg_home_addresses__queue_miles() returns trigger as $$
begin
  if tg_op = 'UPDATE' and old.address is not distinct from new.address then
    return null;
  end if;
  perform graphile_worker.add_job(
    'home_addresses__miles',
    json_build_object('studentId', new.student_id),
    job_key := 'home_addresses__miles:' || new.student_id::text,
    job_key_mode := 'replace'
  );
  return null;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _500_queue_miles on app_public.home_addresses;
create trigger _500_queue_miles
  after insert or update of address on app_public.home_addresses
  for each row
  execute function app_private.tg_home_addresses__queue_miles();

-- Staff set the miles by hand, or clear them with null. Only staff may call it.
create or replace function app_public.set_home_address_miles(
  p_student_id uuid,
  p_miles double precision
) returns app_public.home_addresses as $$
declare
  v_row app_public.home_addresses;
begin
  if app_public.current_user_role() in ('admin', 'teacher') is not true then
    raise exception 'Only staff can set the miles' using errcode = 'DNIED';
  end if;
  update app_public.home_addresses
     set miles_override = p_miles
   where student_id = p_student_id
   returning * into v_row;
  if not found then
    raise exception 'That student has no home address' using errcode = 'NTFND';
  end if;
  return v_row;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

comment on function app_public.set_home_address_miles(uuid, double precision) is
  'Staff only: sets (or with null clears) the miles that win over the computed miles until the address changes.';
