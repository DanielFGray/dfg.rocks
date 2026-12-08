import { Effect } from "effect";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { api } from "../../lib/api.js";
import { Button, LinkButton } from "../ui/Button.js";
import { formatDateTime } from "./helpers.js";

/**
 * The slots the signed-in person booked that still wait for their deposit. A payer who left Stripe
 * Checkout returns here to finish paying, or releases the slot so it is free again at once.
 */
export function HeldSlots() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: holds = [] } = useQuery({
    queryKey: ["booking-holds"],
    queryFn: () => Effect.runPromise(api.lessons.myBookingHolds()),
  });
  const release = useMutation({
    mutationFn: (id: string) =>
      Effect.runPromise(api.lessons.releaseBookingHold({ params: { id } })),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["booking-holds"] });
      // The released slot shows again among the open times.
      void router.invalidate();
    },
  });

  if (holds.length === 0) return null;
  return (
    <section className="mb-6 flex flex-col gap-3" aria-label="Held slots">
      {holds.map((hold) => (
        <div
          key={hold.id}
          data-testid="held-slot"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-overlay/20 p-4"
        >
          <p className="text-sm">
            <span className="font-semibold">{formatDateTime(hold.scheduled_at)}</span> is held for
            you until{" "}
            {hold.expires_at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}.
            Pay the deposit to book it.
          </p>
          <div className="flex gap-2">
            {hold.checkout_url !== null && (
              <LinkButton href={hold.checkout_url} size="sm">
                Finish paying
              </LinkButton>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={release.isPending}
              onClick={() => release.mutate(hold.id)}
            >
              Release
            </Button>
          </div>
        </div>
      ))}
      {release.isError && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          The slot could not be released. If you already paid, the lesson appears in My Lessons
          shortly.
        </p>
      )}
    </section>
  );
}
