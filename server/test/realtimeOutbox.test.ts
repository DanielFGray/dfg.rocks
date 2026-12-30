/**
 * The realtime outbox (app_private.realtime_events): writers to tables with a realtime trigger
 * never wait on each other for the outbox, and the reader delivers each committed event once,
 * whatever order the writers commit in.
 */
import { randomUUID } from "node:crypto";
import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Metric, Option, Stream } from "effect";
import { afterAll, describe } from "vitest";
import { databaseLayer } from "../databaseLayer.js";
import { Realtime } from "../services/realtime.js";
import { outboxStart, readOutbox } from "../services/realtimeOutbox.js";
import { sqlSession } from "./sqlSession.js";

const session = sqlSession();
afterAll(() => session.end());

const services = Realtime.layer.pipe(Layer.provideMerge(databaseLayer));

type Client = { query: (text: string, values?: unknown[]) => Promise<unknown> };

it.layer(services, { excludeTestServices: true })("the outbox reader", (test) => {
  test.effect("holds back an event that commits before an older writer, then reads both once", () =>
    Effect.gen(function* () {
      const [early, late] = [randomUUID(), randomUUID()];
      const watermark = yield* outboxStart;
      const older = yield* openWriter(early);
      yield* writeEvent(session.owner, late);

      const meanwhile = yield* readOutbox(watermark);
      yield* older.end("commit");

      expect(meanwhile.events.map((event) => event.subject)).not.toContain(late);
      expect(meanwhile.waiting).toBe(true);
      expect(yield* readUntil(meanwhile.bound, [early, late], [early, late])).toEqual({
        [early]: 1,
        [late]: 1,
      });
    }),
  );

  test.effect("reads an event held back by a writer that then rolls back", () =>
    Effect.gen(function* () {
      const [rolledBack, kept] = [randomUUID(), randomUUID()];
      const watermark = yield* outboxStart;
      const older = yield* openWriter(rolledBack);
      yield* writeEvent(session.owner, kept);
      yield* older.end("rollback");

      expect(yield* readUntil(watermark, [rolledBack, kept], [kept])).toEqual({
        [rolledBack]: 0,
        [kept]: 1,
      });
    }),
  );

  test.effect("delivers an event held back by a writer that ends with no event of its own", () =>
    Effect.gen(function* () {
      const [rolledBack, kept] = [randomUUID(), randomUUID()];
      const realtime = yield* Realtime;
      const changes = yield* realtime.subscribe([kept]);
      const delivered = yield* changes.pipe(
        Stream.runHead,
        Effect.timeout("10 seconds"),
        Effect.forkScoped,
      );
      const older = yield* openWriter(rolledBack);
      // This commit notifies, but its event is held back while the older writer is open.
      yield* writeEvent(session.owner, kept);
      // Long enough for the reader to handle that notification and find the event waiting.
      yield* Effect.sleep("500 millis");
      // The rollback sends no notification: only the reader's timer reads the event again.
      yield* older.end("rollback");

      const message = yield* Fiber.join(delivered);
      expect(message).toEqual(Option.some([["messages"], ["dashboard"]]));
    }),
  );

  test.effect("merges changes that arrive before a slow stream reads them", () =>
    Effect.gen(function* () {
      const userId = randomUUID();
      const realtime = yield* Realtime;
      const before = yield* metricValues;
      const coalescedBefore = before.realtime_invalidations_coalesced_total ?? 0;

      yield* Effect.gen(function* () {
        const slow = yield* realtime.subscribe([userId]);
        const witness = yield* realtime.subscribe([userId]);
        const seen = new Set<string>();
        // Reads as fast as it is sent to, and ends once both topics have been published.
        const published = yield* witness.pipe(
          Stream.takeUntil((keys) => {
            for (const [name] of keys) seen.add(name);
            return seen.has("messages") && seen.has("my-lessons");
          }),
          Stream.runDrain,
          Effect.timeout("10 seconds"),
          Effect.forkScoped,
        );
        // One transaction, so one read of the outbox takes all of them.
        yield* Effect.promise(() =>
          session.owner.query(
            `insert into app_private.realtime_events (topic, event, subject)
             select topic, 'update', $1
             from generate_series(1, 50), unnest(array['rt:messages', 'rt:lessons']) as topic`,
            [userId],
          ),
        );
        yield* Fiber.join(published);

        // A second transaction on a topic still pending on slow merges into slow's pending set.
        const secondRead = yield* witness.pipe(
          Stream.runHead,
          Effect.timeout("10 seconds"),
          Effect.forkScoped,
        );
        yield* writeEvent(session.owner, userId, "rt:messages");
        yield* Fiber.join(secondRead);

        const queued = yield* metricValues;
        expect(queued.realtime_subscribers).toBe(2);
        expect(queued.realtime_pending_invalidations).toBe(2);
        expect(
          (queued.realtime_invalidations_coalesced_total ?? 0) - coalescedBefore,
        ).toBeGreaterThanOrEqual(99);
        expect(queued.realtime_outbox_read_events).toBeGreaterThanOrEqual(1);

        const merged = yield* slow.pipe(Stream.runHead);
        // A change of another topic: a second message for the burst would come before it.
        yield* writeEvent(session.owner, userId, "rt:practice_logs");
        const next = yield* slow.pipe(Stream.runHead, Effect.timeout("10 seconds"));

        expect(Option.map(merged, (keys) => keys.map(([name]) => name).sort())).toEqual(
          Option.some([
            "admin-lessons",
            "auth",
            "available-slots",
            "dashboard",
            "messages",
            "my-lessons",
          ]),
        );
        expect(next).toEqual(Option.some([["practice-logs"]]));
        // witness never read rt:practice_logs, so one topic remains pending until witness closes.
        expect((yield* metricValues).realtime_pending_invalidations).toBe(1);
      }).pipe(Effect.scoped);

      const closed = yield* metricValues;
      expect(closed.realtime_subscribers).toBe(0);
      expect(closed.realtime_pending_invalidations).toBe(0);
    }),
  );
});

describe("writers to realtime tables", () => {
  it("do not deadlock when each holds a row the other then updates", async () => {
    const [first, second] = await Promise.all([
      session.createUser("student", "rt_a"),
      session.createUser("student", "rt_b"),
    ]);
    const a = await session.owner.connect();
    const b = await session.owner.connect();
    try {
      await a.query("begin");
      await b.query("begin");
      // Each update fires the users realtime trigger and locks its row.
      await touchUser(a, first);
      const bHoldsSecond = touchUser(b, second);
      await Promise.race([bHoldsSecond, new Promise((resolve) => setTimeout(resolve, 300))]);
      // a now waits for b's row. A global outbox lock held by a would make b wait on a: a cycle.
      const aWaitsForSecond = touchUser(a, second);

      await bHoldsSecond;
      await b.query("commit");
      await aWaitsForSecond;
      await a.query("commit");
    } finally {
      await a.query("rollback").catch(() => undefined);
      await b.query("rollback").catch(() => undefined);
      a.release();
      b.release();
    }
  });
});

/** Writes one event for `subject`; its own transaction unless `client` has one open. */
const writeEvent = (client: Client, subject: string, topic = "rt:messages") =>
  Effect.promise(() =>
    client.query(
      `insert into app_private.realtime_events (topic, event, subject) values ($2, 'insert', $1)`,
      [subject, topic],
    ),
  );

/** A transaction on its own connection with one event written in it, left open until `end`. */
const openWriter = (subject: string) =>
  Effect.gen(function* () {
    const client = yield* Effect.acquireRelease(
      Effect.promise(() => session.owner.connect()),
      (c) =>
        Effect.promise(async () => {
          await c.query("rollback");
          c.release();
        }),
    );
    yield* Effect.promise(() => client.query("begin"));
    yield* writeEvent(client, subject);
    return { end: (how: "commit" | "rollback") => Effect.promise(() => client.query(how)) };
  });

/**
 * Reads from `watermark` until every subject in `expected` has arrived, then once more, and
 * returns how many times each of `subjects` was read. Other test files write events too, and
 * their open transactions can hold the window back for a moment, so this reads more than once.
 */
const readUntil = Effect.fn(function* (watermark: string, subjects: string[], expected: string[]) {
  const seen = new Map(subjects.map((subject) => [subject, 0]));
  const tally = (events: ReadonlyArray<{ readonly subject: string }>) => {
    for (const { subject } of events) {
      const count = seen.get(subject);
      if (count !== undefined) seen.set(subject, count + 1);
    }
  };
  let at = watermark;
  const deadline = Date.now() + 10_000;
  while (expected.some((subject) => seen.get(subject) === 0) && Date.now() < deadline) {
    const window = yield* readOutbox(at);
    tally(window.events);
    at = window.bound;
    yield* Effect.sleep("50 millis");
  }
  // One more window: nothing already read may come again.
  tally((yield* readOutbox(at)).events);
  return Object.fromEntries(seen);
});

const touchUser = (client: Client, id: string) =>
  client.query(`update app_public.users set updated_at = now() where id = $1`, [id]);

const metricValues = Effect.map(Metric.snapshot, (entries) =>
  Object.fromEntries(
    entries.flatMap((entry) => {
      switch (entry.type) {
        case "Counter":
          return [[entry.id, Number(entry.state.count)]];
        case "Gauge":
          return [[entry.id, Number(entry.state.value)]];
        default:
          return [];
      }
    }),
  ),
);
