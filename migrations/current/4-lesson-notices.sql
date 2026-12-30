-- Lesson-change notices (docs/design/notices.md, "Lesson notices"): a booked, moved or cancelled
-- lesson queues lessons__notify_change, which tells the student, their parents and staff.

alter table app_public.notice_opt_outs drop constraint if exists notice_opt_outs_kind_check;
alter table app_public.notice_opt_outs add constraint notice_opt_outs_kind_check
  check (kind in ('message', 'lesson_change'));

/*
 * Queues one job per student for the lessons one statement changed, so a month of generated
 * lessons is one notice. The job carries what changed, since the row may change again or be gone
 * before it runs.
 *
 * The actor, who gets no notice, is the session's user. Code that writes lessons for someone
 * without their session names them in the transaction setting my.actor: a user id, or 'staff' for
 * a change that some staff member made, which leaves all staff out.
 */
create or replace function app_private.tg_lessons__notify_change() returns trigger as $$
declare
  v_actor text := coalesce(
    app_public.current_user_id()::text,
    nullif(current_setting('my.actor', true), '')
  );
begin
  if tg_op = 'INSERT' then
    perform graphile_worker.add_job(
      'lessons__notify_change',
      json_build_object(
        'student_id', n.student_id,
        'actor', v_actor,
        'change', 'booked',
        'lessons', json_agg(json_build_object(
          'id', n.id,
          'scheduled_at', n.scheduled_at,
          'duration_minutes', n.duration_minutes,
          'location_type', n.location_type
        ) order by n.scheduled_at)
      ))
      from new_lessons n
     where n.status = 'scheduled' and n.scheduled_at > now()
     group by n.student_id;
  elsif tg_op = 'UPDATE' then
    perform graphile_worker.add_job(
      'lessons__notify_change',
      json_build_object(
        'student_id', n.student_id,
        'actor', v_actor,
        'change', 'moved',
        'lessons', json_agg(json_build_object(
          'id', n.id,
          'scheduled_at', n.scheduled_at,
          'duration_minutes', n.duration_minutes,
          'location_type', n.location_type,
          'previous_scheduled_at', o.scheduled_at
        ) order by n.scheduled_at)
      ))
      from old_lessons o
      join new_lessons n on n.id = o.id
     where o.status = 'scheduled' and n.status = 'scheduled'
       and (o.scheduled_at > now() or n.scheduled_at > now())
       -- To the minute: Google Calendar returns a time without the fraction it was sent.
       and row(date_trunc('minute', o.scheduled_at), o.duration_minutes, o.location_type)
           is distinct from
           row(date_trunc('minute', n.scheduled_at), n.duration_minutes, n.location_type)
     group by n.student_id;
    perform graphile_worker.add_job(
      'lessons__notify_change',
      json_build_object(
        'student_id', n.student_id,
        'actor', v_actor,
        'change', 'cancelled',
        'lessons', json_agg(json_build_object(
          'id', n.id,
          'scheduled_at', o.scheduled_at,
          'duration_minutes', o.duration_minutes,
          'location_type', o.location_type
        ) order by o.scheduled_at)
      ))
      from old_lessons o
      join new_lessons n on n.id = o.id
     where o.status = 'scheduled' and n.status = 'cancelled' and o.scheduled_at > now()
     group by n.student_id;
  else
    perform graphile_worker.add_job(
      'lessons__notify_change',
      json_build_object(
        'student_id', o.student_id,
        'actor', v_actor,
        'change', 'cancelled',
        'lessons', json_agg(json_build_object(
          'id', o.id,
          'scheduled_at', o.scheduled_at,
          'duration_minutes', o.duration_minutes,
          'location_type', o.location_type
        ) order by o.scheduled_at)
      ))
      from old_lessons o
     where o.status = 'scheduled' and o.scheduled_at > now()
     group by o.student_id;
  end if;
  return null;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

drop trigger if exists _600_notify_booked on app_public.lessons;
create trigger _600_notify_booked
  after insert on app_public.lessons
  referencing new table as new_lessons
  for each statement execute function app_private.tg_lessons__notify_change();

drop trigger if exists _600_notify_changed on app_public.lessons;
create trigger _600_notify_changed
  after update on app_public.lessons
  referencing old table as old_lessons new table as new_lessons
  for each statement execute function app_private.tg_lessons__notify_change();

drop trigger if exists _600_notify_deleted on app_public.lessons;
create trigger _600_notify_deleted
  after delete on app_public.lessons
  referencing old table as old_lessons
  for each statement execute function app_private.tg_lessons__notify_change();
