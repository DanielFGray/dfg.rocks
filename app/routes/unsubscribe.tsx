import { Effect, Option, Schema as S } from "effect";
import { useMutation } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Button } from "../components/ui/Button.js";
import { Card } from "../components/ui/Card.js";
import { api } from "../lib/api.js";
import { getErrorMessage } from "../lib/errors.js";
import { UnsubscribeQuery } from "../../shared/api/notices.js";
import { noticeChannelLabels, noticeKindLabels } from "../../shared/notices.js";

export const Route = createFileRoute("/unsubscribe")({
  head: () => ({ meta: [{ title: "Unsubscribe | DFG Portal" }] }),
  // A link that does not parse shows the "not valid" card instead of an error page.
  validateSearch: (search: Record<string, unknown>) => ({
    link: Option.getOrNull(S.decodeUnknownOption(UnsubscribeQuery)(search)),
  }),
  component: UnsubscribePage,
});

/**
 * The page a notice email's unsubscribe link opens. Opening it changes nothing, since mail
 * scanners fetch links; the button turns the notice off.
 */
function UnsubscribePage() {
  const { link } = Route.useSearch();
  const unsubscribe = useMutation({
    mutationFn: (query: UnsubscribeQuery) =>
      Effect.runPromise(api.noticesPublic.unsubscribe({ query })),
  });

  if (!link) {
    return (
      <Page>
        <h1 data-testid="unsubscribe-invalid" className="text-2xl font-bold tracking-tight">
          Link not valid
        </h1>
        <p className="mt-3 text-sm text-muted">
          This unsubscribe link is incomplete. You can change your notices in Settings.
        </p>
        <SettingsLink />
      </Page>
    );
  }

  const what = `${noticeChannelLabels[link.channel].toLowerCase()} about ${noticeKindLabels[link.kind].toLowerCase()}`;
  return (
    <Page>
      {unsubscribe.isSuccess ? (
        <>
          <h1 data-testid="unsubscribe-done" className="text-2xl font-bold tracking-tight">
            Unsubscribed
          </h1>
          <p className="mt-3 text-sm text-muted">
            You will get no more {what}. You can turn it back on in Settings.
          </p>
          <SettingsLink />
        </>
      ) : (
        <>
          <h1 className="text-2xl font-bold tracking-tight">Stop {what}?</h1>
          <p className="mt-3 text-sm text-muted">
            The portal still shows new messages when you sign in.
          </p>
          <Button
            className="mt-6"
            data-testid="unsubscribe-confirm"
            disabled={unsubscribe.isPending}
            onClick={() => unsubscribe.mutate(link)}
          >
            Unsubscribe
          </Button>
          {unsubscribe.isError ? (
            <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">
              {getErrorMessage(unsubscribe.error, "Could not unsubscribe. Try again.")}
            </p>
          ) : null}
        </>
      )}
    </Page>
  );
}

function Page({ children }: { children: React.ReactNode }) {
  return (
    <main data-testid="unsubscribe-page" className="flex min-h-screen items-center px-4 py-10">
      <div className="mx-auto w-full max-w-md">
        <Card className="text-center">{children}</Card>
      </div>
    </main>
  );
}

function SettingsLink() {
  return (
    <div className="mt-6 flex justify-center">
      <Link to="/settings" className="text-sm font-medium text-accent hover:underline">
        Go to Settings
      </Link>
    </div>
  );
}
