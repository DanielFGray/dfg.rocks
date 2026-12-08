import { Radio, RadioGroup } from "react-aria-components";

export type DepositChoice = "card" | "credit";

const money = (cents: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);

const optionClass =
  "flex cursor-pointer items-start gap-3 rounded-lg border border-overlay/10 p-3 text-sm text-primary data-selected:border-accent data-focus-visible:ring-2 data-focus-visible:ring-accent/60 data-disabled:cursor-not-allowed data-disabled:opacity-50";

/**
 * How staff return the deposit a cancelled lesson holds. They choose each time: no choice is
 * preselected, so a refund is never a default.
 */
export function CancelDepositChoice({
  amountCents,
  paidByCard,
  value,
  onChange,
}: {
  amountCents: number;
  /** False when no Stripe payment is behind the deposit, so only credit can return it. */
  paidByCard: boolean;
  value: DepositChoice | null;
  onChange: (choice: DepositChoice) => void;
}) {
  return (
    <RadioGroup
      aria-label={`Return the ${money(amountCents)} deposit`}
      value={value}
      onChange={(next) => onChange(next as DepositChoice)}
      className="mb-6 flex flex-col gap-2"
      data-testid="cancel-deposit-choice"
    >
      <p className="text-sm font-medium text-primary">
        This lesson holds a {money(amountCents)} deposit. Return it as:
      </p>
      <Radio value="card" isDisabled={!paidByCard} className={optionClass}>
        <span>
          Refund to the card
          {paidByCard ? null : (
            <span className="block text-xs text-muted">Not paid through Stripe.</span>
          )}
        </span>
      </Radio>
      <Radio value="credit" className={optionClass}>
        <span>Account credit for the payer</span>
      </Radio>
    </RadioGroup>
  );
}
