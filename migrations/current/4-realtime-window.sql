/*
 * Realtime outbox without a global lock. Each event records the transaction that wrote it. The
 * reader takes events only from transactions older than its snapshot's xmin, all of which have
 * ended, and moves its watermark to that xmin: each window of transactions is read once, so an
 * event whose id was taken early but committed late is not skipped. Writers no longer wait on
 * each other, so a writer that holds a row lock cannot deadlock with one that holds the outbox.
 */
alter table app_private.realtime_events
  add column if not exists tx xid8 not null default pg_current_xact_id();

create index if not exists realtime_events_tx_id_idx
  on app_private.realtime_events (tx, id);

comment on table app_private.realtime_events is
  E'Outbox of realtime change events, written by app_public.tg__graphql_subscription. The API reads them by transaction (tx) below its snapshot xmin, resolves recipients and fans out over SSE.';
comment on column app_private.realtime_events.tx is
  E'The transaction that wrote the event. Events are read once their transaction is older than every running one.';

create or replace function app_public.tg__graphql_subscription() returns trigger as $$
declare
  v_process_new bool = (TG_OP = 'INSERT' OR TG_OP = 'UPDATE');
  v_process_old bool = (TG_OP = 'UPDATE' OR TG_OP = 'DELETE');
  v_event text = TG_ARGV[0];
  v_topic text = TG_ARGV[1];
  v_attribute text = TG_ARGV[2];
  v_record record;
  v_sub text;
  v_last_sub text;
  v_i int = 0;
begin
  for v_i in 0..1 loop
    if (v_i = 0) and v_process_new is true then
      v_record = new;
    elsif (v_i = 1) and v_process_old is true then
      v_record = old;
    else
      continue;
    end if;
    execute 'select $1.' || quote_ident(v_attribute)
      using v_record
      into v_sub;
    -- An update that keeps the subject records one event, not two.
    if v_sub is not null and v_sub is distinct from v_last_sub then
      v_last_sub = v_sub;
      insert into app_private.realtime_events (topic, event, subject)
      values (v_topic, v_event, v_sub);
    end if;
  end loop;
  return v_record;
end;
$$ language plpgsql volatile security definer set search_path to pg_catalog, public, pg_temp;
