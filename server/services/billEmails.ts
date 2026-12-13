import { Config, Context, Effect, Layer, Option, Schema } from "effect";
import { sql } from "kysely";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";
import { makeAddJob } from "../addJob.js";
import { OwnerPool } from "../pools.js";

/** The `bills__email` job: which bill to email about, and why. */
export const BillEmail = Schema.Struct({
  bill_id: Schema.String,
  kind: Schema.Literals(["invoice", "payment_failed"]),
});

/** How long a bill email's sign-in link works. Reminders mail a fresh link every 7 days. */
const linkValidDays = 30;

const copy = {
  invoice: {
    subject: (billNumber: number) => `Invoice #${billNumber}`,
    heading: (billNumber: number) => `Invoice #${billNumber}`,
    intro:
      "Here is your invoice. You can pay it online with a card, Cash App Pay or a bank account.",
  },
  payment_failed: {
    subject: (billNumber: number) => `Payment on invoice #${billNumber} did not go through`,
    heading: (billNumber: number) => `Payment on invoice #${billNumber} did not go through`,
    intro:
      "Your bank payment toward this bill failed, so it has not been applied. The bill is still open. You can try again with a card or another bank account.",
  },
} as const;

/**
 * Emails a bill to its payer. The email's button signs the payer in once (an address the payer
 * has verified) and opens the bill. Bill emails always go: a payer cannot switch them off.
 */
export class BillEmails extends Context.Service<BillEmails>()("dfg-rocks/billEmails", {
  make: Effect.gen(function* () {
    // The pool is bound here: the worker task runs where no pool is provided.
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const addJob = makeAddJob(pool);
    const rootUrl = Config.NonEmptyString("VITE_ROOT_URL");

    return {
      /** The worker task `app_public.bill_completed_lesson` queues. */
      send: Effect.fn("BillEmails.send")(
        function* ({ bill_id, kind }: typeof BillEmail.Type) {
          const bill = yield* owner.maybe(BillRow, (k) =>
            k
              .selectFrom("app_public.bills as b")
              .innerJoin("app_public.users as payer", "payer.id", "b.payer_id")
              .leftJoinLateral(
                (eb) =>
                  eb
                    .selectFrom("app_public.user_emails")
                    .select(["email", "is_verified"])
                    .whereRef("user_id", "=", "payer.id")
                    .orderBy("is_primary", "desc")
                    .orderBy("is_verified", "desc")
                    .limit(1)
                    .as("address"),
                (join) => join.onTrue(),
              )
              .select([
                "b.id",
                "b.payer_id",
                "b.bill_number",
                "b.status",
                "payer.name",
                "payer.username",
                "address.email",
                "address.is_verified",
                sql<number>`b.total_cents
                  + coalesce((select sum(amount_cents) from app_public.bill_adjustments where bill_id = b.id), 0)
                  - coalesce((select sum(amount_cents) from app_public.credit_applications where bill_id = b.id), 0)
                  - coalesce((select sum(amount_cents) from app_public.payment_allocations where bill_id = b.id), 0)`.as(
                  "open_cents",
                ),
              ])
              .where("b.id", "=", bill_id),
          );
          // The bill was paid or voided before the job ran, or its payer has no address.
          if (Option.isNone(bill)) return;
          const { value } = bill;
          if (value.status !== "issued" || value.open_cents <= 0 || !value.email) return;

          const lines = yield* owner.all(LineRow, (k) =>
            k
              .selectFrom("app_public.bill_line_items")
              .select(["description", "amount_cents"])
              .where("bill_id", "=", bill_id)
              .orderBy("amount_cents", "desc")
              .orderBy("description"),
          );

          const root = yield* rootUrl.pipe(Effect.orDie);
          const bill_path = `/bills/${bill_id}`;
          const link = new URL("/magic-login", root);
          if (value.is_verified) {
            const token = yield* owner.one(TokenRow, (k) =>
              k.selectNoFrom(
                sql<string>`app_private.create_sign_in_link(${value.payer_id}::uuid, make_interval(days => ${linkValidDays}))`.as(
                  "token",
                ),
              ),
            );
            link.search = new URLSearchParams({
              token: token.token,
              redirect: bill_path,
            }).toString();
          } else {
            // An unverified address proves nothing, so the link opens the bill after a sign-in.
            link.pathname = bill_path;
          }

          const text = copy[kind];
          yield* addJob("send_email", {
            options: {
              to: value.email,
              subject: `${text.subject(value.bill_number)}: ${dollars(value.open_cents)} due`,
            },
            template: "bill_email.mjml",
            variables: {
              displayName: value.name?.trim() || value.username,
              heading: text.heading(value.bill_number),
              intro: text.intro,
              amountDue: dollars(value.open_cents),
              rows: lines.map((line) => ({
                description: line.description,
                amount: dollars(line.amount_cents),
              })),
              billLink: link.href,
            },
          });
          yield* owner.exec((k) =>
            k.insertInto("app_public.bill_notifications").values({ bill_id, channel: "email" }),
          );
        },
        (effect) => pool.withTransaction(effect).pipe(toDatabaseError),
      ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const dollars = (cents: number) =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

const BillRow = Schema.Struct({
  id: Schema.String,
  payer_id: Schema.String,
  bill_number: Schema.Finite,
  status: Schema.Literals(["cancelled", "draft", "issued", "paid", "void"]),
  name: Schema.NullOr(Schema.String),
  username: Schema.String,
  email: Schema.NullOr(Schema.String),
  is_verified: Schema.NullOr(Schema.Boolean),
  open_cents: Schema.Finite,
});

const LineRow = Schema.Struct({ description: Schema.String, amount_cents: Schema.Finite });

const TokenRow = Schema.Struct({ token: Schema.String });
