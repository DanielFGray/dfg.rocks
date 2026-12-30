# Runtime behavior and deployment

Production runs on the server-ansible platform (`~/build/server-ansible`), described by `cartridge.json`. A push of `main` to the control host releases: reconcile builds the Dockerfile from `main`'s committed tree, so the image never sees `.env` or `generated/`. Traefik ends TLS and sets `X-Real-Ip`, the only client-address header the rate limiter trusts. `cartridge.json` asks for Valkey, and the platform sets `VALKEY_URL` and `VALKEY_KEY_PREFIX` (`dfg-rocks:`, the only keys the app's Valkey user may touch). The platform creates `dfg_rocks_owner` and `dfg_rocks_visitor` group roles, a migration login in the owner role, and a NOINHERIT API login in the visitor role. The server prestart runs `bun run migrate`, which installs the graphile-worker schema and applies committed migrations.

The cartridge sets `OTEL_EXPORTER_OTLP_ENDPOINT` to the node collector at `http://host.containers.internal:4318`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_METRICS_EXPORTER=otlp` and `OTEL_TRACES_EXPORTER=otlp`. The server exports application and worker logs, spans and Effect metrics under the service name `dfg.rocks`; outside production the Effect DevTools also receive every span. Console logging remains enabled. Each signal exports only when the collector is set and its own exporter variable names otlp. Every HTTP request writes one response log line (method, path, status); a passing `/healthz` probe writes none and is not traced, while a failing probe logs its cause and its 503 line. Every service method runs in a `Feature.method` span, each database query in a database span, and each worker job in a `Worker.job` span. The request span records only the `x-ui-action` and `x-ui-feature` request headers. Effect redacts all URL query parameter values in telemetry, including nested redirect URLs. TanStack Start server functions receive the request context along with application services, so their spans and logs share the request trace.

## First admin

A new deployment has no admin, and the app has no page that creates one. `scripts/seed-admin.ts` creates it, and the image holds the script, so it runs inside the server container with that deployment's `DATABASE_URL` and `ADMIN_EMAIL`. Run it once, after the first release has applied the migrations. It needs no checkout and no database access from outside the host.

Open a shell in the running server container from the app host, then type:

```bash
bash
read -r ADMIN_USERNAME
read -rs ADMIN_PASSWORD
export ADMIN_USERNAME ADMIN_PASSWORD
bun scripts/seed-admin.ts
```

`read` keeps the password out of the process list and the shell history. `ADMIN_NAME` is optional. A second run with the same username changes nothing. The run fails, and writes nothing, when another account has already verified `ADMIN_EMAIL`.

A staged copy starts as a copy of production, so it already has production's accounts.

## Stopping

On SIGTERM or SIGINT, `runMain` closes the layer graph, so each finalizer runs once. The order is the reverse of the build order (`serveSite` in `server/shell/site.ts`):

1. Event streams (`/api/events`) end. The browser reconnects to the next process.
2. The server stops taking requests and gives those in flight 3 seconds, then closes their connections.
3. The job runner stops and waits for its running jobs.
4. The `LISTEN` connection and the database pools close.
5. The OTLP exporters flush pending logs, spans and metrics.

Nomad kills a process that has not exited 5 seconds after the signal (its default `kill_timeout`, which the cartridge cannot change), and a killed process runs no finalizer. A response that stays open until the server ends it must therefore end in `Site.endStreams`. A job still running at the kill stays locked for 4 hours and then runs again.

In development the next request after an edit builds the application again (`server/shell/liveApp.ts`). Stopping turns that off first, so an edit that no request has picked up is not imported or built, and the application that is serving stays open until its requests finish.

The server reads each setting with Effect `Config` where it uses it. Worker tasks read `process.env`, and the graphile-worker CLI takes `DATABASE_URL` from the environment.

The database layer builds stompbox's `Visitor` once: its first query proves the API pool answers and checks the role contract, so a database whose roles are wrong stops the server. The owner pool connects on first use. In production the server also waits for Valkey (a PING) before it starts the worker or opens its port (`server/dependencies.ts`); Valkey retries for about 78 s, then startup fails with `DependencyUnavailable` naming it. The worker runner starts while its layer builds (`worker/worker.ts`), and a runner that cannot start stops the server. After boot, a Valkey outage does not stop the server: each rate-limit rule applies its `whenStoreDown` policy, and `/healthz` reports a worker that stopped.

The Stripe key (`STRIPE_SECRET_KEY`) is read on each request, not at boot. The plans are declared in `shared/pricing.ts`; Stripe holds their prices under the lookup keys the file names, and `bun run stripe:sync` (`scripts/stripe-sync-prices.ts`) makes Stripe match the file. The server reads the active price of each sold plan with one list call by lookup key, caches it for an hour, and answers 503 while a sold plan has no price. Checkout needs the key and the cached price id; the portal needs only the key. A missing setting answers 503 from the endpoint that needs it, and the rest of the server runs.

Stripe API version: every Stripe call sends `Stripe-Version: 2026-10-28.endive` (`stripeApiVersion` in `server/services/stripe.ts`). The webhook endpoint in Stripe must be set to the same version, and the webhook decodes event payloads in that shape. Change the constant and the endpoint together.

Stripe webhook: `POST /api/stripe/webhook` reads `STRIPE_WEBHOOK_SECRET` on each request, like the keys above; missing answers 503. It verifies the `Stripe-Signature` header over the raw body bytes (HMAC-SHA256, timestamp within 5 minutes) before any database read. An event id already in `app_private.stripe_events` answers 200 with no Stripe call. Otherwise a `customer.subscription.*` event makes one call, `GET /v1/subscriptions/{id}` at the pinned version, before its transaction opens, and the row takes that copy rather than the event's. Stripe answering 404 writes the row as `canceled`; any other failure answers 500 and records nothing, so Stripe retries. Checkout copies the payer's id into the subscription's metadata (`subscription_data[metadata][payer_id]`), which is how the webhook finds the payer. A row is overwritten only when its stored `stripe_event_created` is not newer than the event's `created`. Each event id is inserted into `app_private.stripe_events` in the same transaction as its effect, so a redelivery changes nothing.

The Checkout events name the session kind by the metadata the app put on the session: `booking_hold_id` (a deposit), `bill_id` (a bill payment) or `buyer_id` (a lifetime pass, whose session is `mode=payment`). A paid lifetime session (`mode=payment`, `payment_status=paid`, from `checkout.session.completed` or `checkout.session.async_payment_succeeded`) records the buyer's pass in `app_public.lifetime_passes` first, in its own transaction and once by the session id, so a later failure never leaves a charged buyer without access. It then asks Stripe (`POST /v1/subscriptions/{id}`, `cancel_at_period_end=true`) to end every live monthly subscription the buyer holds, outside any transaction. Every subscription is asked on each attempt; when Stripe refuses any of them the delivery fails and Stripe retries it, and the retry repeats only the calls. `monthly_ended_at` is set once every call succeeded. A `charge.refunded` event that has refunded a payment in full (`amount_refunded = amount`) sets `revoked_at` on the pass of that payment and remembers the payment in `app_private.refunded_payments`, so a pass recorded by a later event for that payment is born revoked (Stripe does not order its events); a partial refund changes nothing. The pass insert and the refund each take a transaction-scoped advisory lock keyed by the payment intent first, so when the two overlap the later one sees what the earlier one committed. Other completed sessions are only recorded.
