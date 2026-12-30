# Realtime outbox

Signed-in pages refetch their data when a row they show changes. The database records each change in an outbox table, and the API reads the outbox and sends each affected user a message over Server-Sent Events (`/api/events`).

## Writing

- A row trigger, `app_public.tg__graphql_subscription`, on each realtime table inserts one row in `app_private.realtime_events`: a topic, an event name and a subject (the id the API resolves to recipients).
- Each row records the transaction that wrote it, in `tx` (`pg_current_xact_id()`).
- A statement trigger sends an empty `NOTIFY realtime_events`. Postgres delivers it when the transaction commits.
- Writers take no lock for the outbox. They do not wait on each other, so a writer that holds a row lock cannot deadlock with another writer through the outbox.

## Reading

`server/services/realtimeOutbox.ts` reads; `server/services/realtime.ts` resolves recipients and publishes.

- An event's id is taken when the row is written, not when it commits. Ids therefore commit out of order, and a reader that remembers the last id it read would skip an event that commits late.
- The reader remembers a transaction watermark instead. In one statement it takes the snapshot's xmin, the oldest transaction still running, and the events with `tx` in `[watermark, xmin)`. Every transaction below xmin has ended, so that window is complete. The watermark then moves to xmin, so each transaction's events are read once.
- It reads on each notification. While committed events wait at or past xmin, it also reads every 250 ms: the older transaction that holds them back may end without writing an event, and so without a notification.
- A new process starts its watermark at the current xmin. Events from before it started were delivered by whichever process listened then.
- Rows older than 24 hours are deleted every hour.

## Sending

A stream holds no queue of messages. It holds the set of topics that changed since its last message, so a slow client costs at most one entry for each topic, and its next message names each query key once. No change is lost. A burst of notifications during a read of the outbox causes one more read, and rows in one read with the same topic and subject cause one recipient lookup.

The metrics beside the service (`server/services/realtime.ts`) show this at work. The pending gauge is the queue depth. There is no counter of dropped changes, because none is dropped: the coalesced counter counts the merged ones.

## Connecting

The hub keeps no history: a change published before a stream subscribes is never sent on it. This covers the first connection (the page's data is fetched before the stream opens) and every re-connect. So each stream sends one first message, after it has subscribed, with the query key `[]`, which matches every query. The client refetches all it shows, except queries with `staleTime: "static"`, which an invalidation does not rerun: a score drawing, which depends only on its file and track, and this browser's push state, which no row change alters and whose load saves the subscription. The cost is one extra fetch of each other query on screen per connection. The response headers, and so the client's `open` event, can arrive before the server has subscribed, which is why the client does not refetch on `open`.

The browser reopens a dropped connection itself, but an HTTP error response, such as a proxy's 502 during a restart, closes the `EventSource` for good. The client then opens a new one (`app/lib/hooks/useRealtimeSync.ts`): after 1 second, then doubling to at most 30 seconds, and from 1 second again once a message arrives. It does not give up, because it cannot read the status. A session that has ended therefore asks every 30 seconds until the page learns that it is signed out.

## Cost

Delivery waits for the oldest open write transaction on the whole Postgres cluster, in any database, because xmin covers them all. Transactions are normally short, so the wait is milliseconds. A write transaction left open stalls delivery until it ends. When the watermark has not moved for 30 seconds while events wait, the API logs a warning.
