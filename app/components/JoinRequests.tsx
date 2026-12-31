import { Effect } from "effect";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { getErrorMessage } from "../lib/errors.js";
import { Button } from "./ui/Button.js";
import { Card } from "./ui/Card.js";

export const joinRequestsQuery = {
  queryKey: ["join-requests"],
  queryFn: () => Effect.runPromise(api.joinRequests.joinRequests()),
} as const;

/** The family offers waiting for this person, each with Join and Decline. */
export function JoinRequests({ className }: { className?: string }) {
  const queryClient = useQueryClient();
  const { data, error } = useQuery(joinRequestsQuery);
  const answer = useMutation({
    mutationFn: ({ id, join }: { id: string; join: boolean }) =>
      Effect.runPromise(
        join
          ? api.joinRequests.join({ params: { id } })
          : api.joinRequests.decline({ params: { id } }),
      ),
    // Joining changes who the person is: their role, their students and what they can read.
    onSuccess: () => queryClient.invalidateQueries(),
  });

  // Said here because onboarding waits for this list before it goes on.
  if (error) {
    return (
      <p role="alert" className="text-sm text-red-600 dark:text-red-400">
        {getErrorMessage(error, "Could not load your invitations. Reload the page.")}
      </p>
    );
  }
  if (!data || data.length === 0) return null;

  return (
    <div data-testid="join-requests" className={className}>
      <div className="space-y-3">
        {data.map((request) => (
          <Card key={request.id} data-testid={`join-request-${request.id}`}>
            <p className="mb-3">
              {request.inviter_name ?? "Someone"} invited you to join{" "}
              <span className="font-semibold">{request.family_name}</span>.
            </p>
            <div className="flex gap-3">
              <Button
                disabled={answer.isPending}
                onClick={() => answer.mutate({ id: request.id, join: true })}
                data-testid="join-request-join"
              >
                Join
              </Button>
              <Button
                variant="ghost"
                disabled={answer.isPending}
                onClick={() => answer.mutate({ id: request.id, join: false })}
                data-testid="join-request-decline"
              >
                Decline
              </Button>
            </div>
          </Card>
        ))}
        {answer.isError ? (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {getErrorMessage(answer.error, "Could not answer the invitation")}
          </p>
        ) : null}
      </div>
    </div>
  );
}
