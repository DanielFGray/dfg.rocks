-- The bill for a lesson is made when staff complete it, not when it is booked
-- (docs/design/paid-booking.md, "Bill and invoice").

drop function if exists app_public.create_single_booking_obligation(uuid);
drop function if exists app_private.create_single_booking_obligation(uuid);

/*
 * One-time sign-in links for emails that open a bill (an invoice and its reminders). The 15-minute
 * magic link keeps one token per user in user_secrets; a bill email is read days later and several
 * can be unread together, so these tokens live in their own table with their own expiry. Only the
 * token's hash is stored, so a copy of the table cannot sign anyone in. A link belongs to its bill
 * and dies with the bill's open state: see tg_bills__drop_sign_in_links.
 */
drop table if exists app_private.sign_in_links;
create table app_private.sign_in_links (
  token_hash text primary key,
  user_id uuid not null references app_public.users (id) on delete cascade,
  bill_id uuid not null references app_public.bills (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index sign_in_links_expires_at on app_private.sign_in_links (expires_at);
create index sign_in_links_bill_id on app_private.sign_in_links (bill_id);

comment on table app_private.sign_in_links is
  'One-time sign-in tokens for links in bill emails. verify_magic_link consumes them.';

/* Makes a link for a bill valid for p_valid, deletes the expired ones, and returns the token to mail. */
drop function if exists app_private.create_sign_in_link(uuid, interval);
create or replace function app_private.create_sign_in_link(
  p_user_id uuid, p_bill_id uuid, p_valid interval
) returns text as $$
declare
  v_token text := encode(gen_random_bytes(32), 'hex');
begin
  delete from app_private.sign_in_links where expires_at < now();
  insert into app_private.sign_in_links (token_hash, user_id, bill_id, expires_at)
  values (encode(digest(v_token, 'sha256'), 'hex'), p_user_id, p_bill_id, now() + p_valid);
  return v_token;
end;
$$ language plpgsql volatile strict security definer set search_path to pg_catalog, public, pg_temp;

/*
 * A bill that is paid or voided has no use for its links. Whatever pays it (a webhook, staff, a
 * credit) changes its status, so the trigger sees every path; a copy of an old email can no
 * longer sign anyone in.
 */
create or replace function app_private.tg_bills__drop_sign_in_links() returns trigger as $$
begin
  delete from app_private.sign_in_links where bill_id = new.id;
  return null;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;

drop trigger if exists _drop_sign_in_links on app_public.bills;
create trigger _drop_sign_in_links
  after update of status on app_public.bills
  for each row
  when (new.status <> 'issued' and old.status is distinct from new.status)
  execute function app_private.tg_bills__drop_sign_in_links();

/* Consumes a magic link token or an email's sign-in link token. Returns the user, or null. */
create or replace function app_private.verify_magic_link(v_token text)
returns app_public.users as $$
declare
  v_secrets app_private.user_secrets;
  v_user_id uuid;
  v_user app_public.users;
begin
  select * into v_secrets from app_private.user_secrets
    where magic_link_token = v_token
      and magic_link_token_expires_at > now();
  if found then
    update app_private.user_secrets
      set magic_link_token = null, magic_link_token_expires_at = null
      where user_id = v_secrets.user_id;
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

/*
 * What a bill still asks of its payer: its total and adjustments, less the credits applied to it
 * and the payments allocated to it.
 */
create or replace function app_private.bill_open_cents(p_bill_id uuid) returns integer as $$
  select (
    b.total_cents
    + coalesce((select sum(amount_cents) from app_public.bill_adjustments where bill_id = b.id), 0)
    - coalesce((select sum(amount_cents) from app_public.credit_applications where bill_id = b.id), 0)
    - coalesce((select sum(amount_cents) from app_public.payment_allocations where bill_id = b.id), 0)
  )::integer
  from app_public.bills b
  where b.id = p_bill_id
$$ language sql stable security definer set search_path to pg_catalog, pg_temp;

/*
 * Bills a completed lesson and returns its bill id (null when nothing is owed). Staff call it from
 * completion, in the transaction that marks the lesson completed.
 *
 * The charge:
 *   pay-per-lesson  the lesson's price at its length, plus its mileage;
 *   monthly plan    the minutes beyond the plan's length, priced at the plan's rate in effect on
 *                   the lesson's date, plus its mileage. A lesson within the plan owes nothing.
 * A held deposit is captured here: it becomes a credit for the payer, applied to the bill's open
 * balance, and what the bill does not use stays as credit. A bill the deposit covers is paid.
 *
 * A lesson booked before bills moved to completion already has an issued bill, made at booking
 * for the lesson's price alone. That bill is kept (an issued bill's amounts cannot change): the
 * deposit is applied to it and no second bill is made. Its mileage is not added.
 *
 * Calling it again for the same lesson changes nothing: the lesson row lock serializes callers,
 * the bill is found rather than made again, and a deposit is captured once. An open balance queues
 * the invoice email, once per bill.
 */
create or replace function app_public.bill_completed_lesson(p_lesson_id uuid)
returns uuid as $$
declare
  v_lesson app_public.lessons;
  v_rate app_public.student_rates;
  v_lesson_date date;
  v_plan_cents integer;
  v_plan_minutes integer;
  v_extra_minutes integer := 0;
  v_price_cents integer;
  v_total_cents integer;
  v_payer_id uuid;
  v_bill_id uuid;
  v_deposit app_public.lesson_deposits;
  v_credit_id uuid;
  v_open_cents integer := 0;
begin
  if app_public.current_user_role() is distinct from 'admin' then
    raise insufficient_privilege using message = 'Only an admin bills a lesson';
  end if;

  select * into v_lesson from app_public.lessons where id = p_lesson_id for update;
  if v_lesson.id is null then
    raise exception 'Lesson not found' using errcode = 'NTFND';
  end if;
  if v_lesson.status <> 'completed' then
    raise exception 'Only a completed lesson is billed' using errcode = 'DNIED';
  end if;

  select b.id into v_bill_id
    from app_public.bill_line_items bli
    join app_public.bills b on b.id = bli.bill_id
   where bli.lesson_id = p_lesson_id
   limit 1;

  v_payer_id := app_public.payer_id_for_student(v_lesson.student_id);

  if v_bill_id is null then
    select * into v_rate
      from app_public.student_rates sr
     where sr.student_id = v_lesson.student_id and sr.location_type = v_lesson.location_type;
    if v_rate.id is null then
      raise exception 'Set a student rate before completing this lesson' using errcode = 'DNIED';
    end if;
    if v_lesson.mileage_cents is null then
      raise exception 'Set the student''s miles first: this home visit was booked before they were known'
        using errcode = 'DNIED';
    end if;

    v_lesson_date := (v_lesson.scheduled_at at time zone 'America/Chicago')::date;
    if v_rate.billing_model = 'single_booking' then
      v_price_cents := app_public.lesson_price_cents(
        v_rate.rate_cents, v_rate.lesson_duration_minutes, v_lesson.duration_minutes
      );
    else
      select srh.rate_cents, srh.lesson_duration_minutes
        into v_plan_cents, v_plan_minutes
        from app_public.student_rate_history srh
       where srh.student_rate_id = v_rate.id
         and srh.effective_from <= v_lesson_date
         and (srh.effective_until is null or srh.effective_until >= v_lesson_date)
       order by srh.effective_from desc
       limit 1;
      -- A lesson dated before the rate's first history row falls back to the rate as it stands.
      v_plan_cents := coalesce(v_plan_cents, v_rate.rate_cents);
      v_plan_minutes := coalesce(v_plan_minutes, v_rate.lesson_duration_minutes);
      v_extra_minutes := greatest(0, v_lesson.duration_minutes - v_plan_minutes);
      v_price_cents := case
        when v_extra_minutes > 0
          then app_public.lesson_price_cents(v_plan_cents, v_plan_minutes, v_extra_minutes)
        else 0
      end;
    end if;
    v_total_cents := v_price_cents + v_lesson.mileage_cents;

    if v_total_cents > 0 then
      insert into app_public.bills (
        payer_id, bill_number, status, billing_period_start, billing_period_end, due_date,
        subtotal_cents, discount_cents, tax_cents, total_cents
      ) values (
        v_payer_id, app_public.next_bill_number(), 'draft', v_lesson_date, v_lesson_date,
        v_lesson_date, v_total_cents, 0, 0, v_total_cents
      ) returning id into v_bill_id;

      if v_price_cents > 0 then
        insert into app_public.bill_line_items (
          bill_id, student_id, line_type, description, quantity, unit_price_cents, amount_cents,
          lesson_id
        ) values (
          v_bill_id, v_lesson.student_id, 'single_booking',
          case when v_rate.billing_model = 'single_booking'
            then v_lesson.duration_minutes || '-minute lesson'
            else v_extra_minutes || ' minutes beyond the plan''s length'
          end,
          1, v_price_cents, v_price_cents, p_lesson_id
        );
      end if;
      if v_lesson.mileage_cents > 0 then
        insert into app_public.bill_line_items (
          bill_id, student_id, line_type, description, quantity, unit_price_cents, amount_cents,
          lesson_id
        ) values (
          v_bill_id, v_lesson.student_id, 'fee', 'Mileage for the home visit', 1,
          v_lesson.mileage_cents, v_lesson.mileage_cents, p_lesson_id
        );
      end if;
      update app_public.bills set status = 'issued', issued_at = now() where id = v_bill_id;
    end if;
  end if;

  select * into v_deposit
    from app_public.lesson_deposits d
   where d.lesson_id = p_lesson_id and d.status = 'held'
     for update;
  if v_deposit.id is not null then
    update app_public.lesson_deposits set status = 'captured', updated_at = now()
     where id = v_deposit.id;
    insert into app_public.credits (payer_id, student_id, amount_cents, reason, created_by)
    values (
      v_payer_id, v_lesson.student_id, v_deposit.amount_cents,
      'Captured deposit for single booking ' || p_lesson_id::text, app_public.current_user_id()
    )
    returning id into v_credit_id;
    if v_bill_id is not null
       and (select status from app_public.bills where id = v_bill_id) = 'issued' then
      v_open_cents := app_private.bill_open_cents(v_bill_id);
      if v_open_cents > 0 then
        insert into app_public.credit_applications (credit_id, bill_id, amount_cents)
        values (v_credit_id, v_bill_id, least(v_deposit.amount_cents, v_open_cents));
        if v_deposit.amount_cents >= v_open_cents then
          update app_public.bills set status = 'paid', paid_at = now() where id = v_bill_id;
        end if;
      end if;
    end if;
  end if;

  if v_bill_id is not null
     and (select status from app_public.bills where id = v_bill_id) = 'issued' then
    v_open_cents := app_private.bill_open_cents(v_bill_id);
    -- One invoice per bill: a job already queued is replaced by the same job, and a sent one has
    -- left its notification row.
    if v_open_cents > 0
       and not exists (select 1 from app_public.bill_notifications where bill_id = v_bill_id) then
      perform graphile_worker.add_job(
        'bills__email', json_build_object('bill_id', v_bill_id, 'kind', 'invoice'),
        job_key => 'bills__email:invoice:' || v_bill_id::text
      );
    end if;
  else
    v_open_cents := 0;
  end if;

  update app_public.lessons set remainder_due_cents = v_open_cents where id = p_lesson_id;
  return v_bill_id;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, pg_temp;

revoke all on function app_public.bill_completed_lesson(uuid) from public;
grant execute on function app_public.bill_completed_lesson(uuid) to :DATABASE_VISITOR;
