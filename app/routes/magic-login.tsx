import { createFileRoute, Link } from "@tanstack/react-router";
import { signInWithMagicLink } from "../lib/authForms.js";
import { consumeLoginRedirect, normalizeLoginRedirect } from "../lib/loginRedirect.js";

/*
 * The landing page of a sign-in link in an email. Opening the page spends nothing: the token is
 * spent when the visitor presses the button, which posts it (see signInWithMagicLink).
 */
export const Route = createFileRoute("/magic-login")({
  head: () => ({ meta: [{ title: "Sign In | DFG Portal" }] }),
  validateSearch: (search: Record<string, unknown>) => ({
    ...(typeof search.token === "string" ? { token: search.token } : {}),
    ...(normalizeLoginRedirect(search.redirect)
      ? { redirect: normalizeLoginRedirect(search.redirect) }
      : {}),
    ...(typeof search.error === "string" ? { error: search.error } : {}),
  }),
  component: MagicLoginPage,
});

function MagicLoginPage() {
  const { token, redirect, error } = Route.useSearch();

  if (error) {
    return (
      <Notice title="Link Expired" message={error} redirect={redirect} testId="magic-login-error" />
    );
  }
  if (!token) {
    return (
      <Notice
        title="Invalid Link"
        message="This magic link is missing a token."
        redirect={redirect}
        testId="magic-login-missing"
      />
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <form
        method="post"
        action={signInWithMagicLink.url}
        // The redirect a login page remembered is only known in the browser.
        onSubmit={(event) => {
          const field = event.currentTarget.elements.namedItem("redirect");
          if (field instanceof HTMLInputElement) field.value = consumeLoginRedirect(redirect) ?? "";
        }}
        className="text-center"
      >
        <h1 className="mb-4 text-2xl font-bold text-primary">Sign in</h1>
        <p className="mb-6 text-sm text-muted">Press the button to sign in with this link.</p>
        <input type="hidden" name="token" value={token} />
        <input type="hidden" name="redirect" defaultValue={redirect ?? ""} />
        <button
          type="submit"
          data-testid="magic-login-submit"
          className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-semibold text-white transition-all hover:-translate-y-px hover:bg-accent-hover"
        >
          Sign in
        </button>
      </form>
    </main>
  );
}

function Notice(props: {
  title: string;
  message: string;
  redirect: string | undefined;
  testId: string;
}) {
  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="text-center" data-testid={props.testId}>
        <h1 className="mb-4 text-2xl font-bold text-primary">{props.title}</h1>
        <p className="mb-6 text-sm text-muted">{props.message}</p>
        <Link
          to="/login"
          search={{ redirect: props.redirect }}
          className="text-sm text-accent hover:underline"
        >
          Back to login
        </Link>
      </div>
    </main>
  );
}
