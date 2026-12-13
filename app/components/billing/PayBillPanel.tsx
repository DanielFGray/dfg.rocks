import { Effect } from "effect";
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { payableRange } from "../../../shared/billPayment.js";
import type { PaymentHandles } from "../../../shared/api/paymentHandles.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Input } from "../ui/Input.js";
import { formatCents } from "./helpers.js";

/**
 * How a payer pays an issued bill: online through Stripe Checkout for any amount from half the
 * open balance to all of it, or by sending money to one of the studio's handles with the bill
 * number in the note, which staff then record by hand.
 */
export function PayBillPanel({
  billId,
  billNumber,
  outstandingCents,
  handles,
}: {
  billId: string;
  billNumber: number;
  outstandingCents: number;
  handles: PaymentHandles;
}) {
  const range = payableRange(outstandingCents);
  const [dollars, setDollars] = useState((outstandingCents / 100).toFixed(2));
  const amountCents = Math.round(Number(dollars) * 100);
  const valid =
    range !== null &&
    Number.isFinite(amountCents) &&
    amountCents >= range.minCents &&
    amountCents <= range.maxCents;

  const pay = useMutation({
    mutationFn: () =>
      Effect.runPromise(
        api.myBills.payBill({ params: { id: billId }, payload: { amount_cents: amountCents } }),
      ),
    onSuccess: ({ url }) => window.location.assign(url),
  });

  const handleList = [
    { name: "Venmo", value: handles.venmo },
    { name: "Zelle", value: handles.zelle },
    { name: "PayPal", value: handles.paypal },
  ].filter((handle) => handle.value !== "");

  return (
    <Card className="mb-6" data-testid="pay-bill">
      <div className="flex flex-col gap-4 p-4">
        <div>
          <h2 className="text-lg font-semibold text-primary">Pay this bill</h2>
          <p className="text-sm text-muted">
            {formatCents(outstandingCents)} is due.
            {range !== null && (
              <>
                {" "}
                Pay {formatCents(range.minCents)} to {formatCents(range.maxCents)} online with a
                card, Cash App Pay or a bank account. A bank payment takes a few days to arrive.
              </>
            )}
          </p>
        </div>
        {range !== null && (
          <div className="flex flex-wrap items-end gap-3">
            <Input
              id="pay-amount"
              name="pay-amount"
              label="Amount (USD)"
              type="number"
              value={dollars}
              onChange={setDollars}
              data-testid="pay-amount-input"
            />
            <Button
              variant="primary"
              disabled={!valid || pay.isPending}
              onClick={() => pay.mutate()}
              data-testid="pay-bill-button"
            >
              {pay.isPending ? "Opening..." : "Pay online"}
            </Button>
          </div>
        )}
        {pay.isError && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            Could not open the payment page. Try again in a moment.
          </p>
        )}
        {handleList.length > 0 && (
          <div data-testid="payment-handles-list">
            <p className="text-sm text-muted">
              Or send it to one of these, and put bill number {billNumber} in the note:
            </p>
            <ul className="mt-1 text-sm text-primary">
              {handleList.map((handle) => (
                <li key={handle.name}>
                  {handle.name}: <span className="font-medium">{handle.value}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Card>
  );
}
