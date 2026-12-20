import { Effect, Result, Schema as S } from "effect";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getErrorMessage } from "../lib/errors.js";
import { runServerEffect } from "../lib/serverEffect.js";
import { callApi } from "../lib/inProcessCall.js";
import { forTeachers } from "../forTeachersContent.js";
import { BetaApplicationPayload } from "../../shared/api/betaApplications.js";
import { BetaApplications } from "../../server/services/betaApplications.js";
import { Main } from "../components/ui/Container.js";
import { Card } from "../components/ui/Card.js";
import { Button } from "../components/ui/Button.js";
import { Input } from "../components/ui/Input.js";
import { Textarea } from "../components/ui/Textarea.js";

/** How many applications staff have accepted, read on the server so the first paint knows it. */
export const getBetaStatus = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    BetaApplications.use((service) => service.acceptedCount()).pipe(
      Effect.map((accepted) => ({ accepted })),
    ),
  ),
);

// The form posts here, so it works before the page hydrates or with JavaScript off. The
// submission goes through /api/beta-applications in this process, which holds the honeypot and
// rate limit. Both outcomes redirect back to the page, which shows the result.
export const submitBetaApplication = createServerFn({ method: "POST" })
  .validator((data) => {
    if (!(data instanceof FormData)) throw new Error("FormData expected");
    const decoded = S.decodeUnknownResult(BetaApplicationPayload)({
      name: data.get("name"),
      email: data.get("email"),
      instruments: data.get("instruments"),
      student_count: countField(data.get("student_count")),
      current_tools: data.get("current_tools") ?? "",
      teacher_count: countField(data.get("teacher_count")),
      website: data.get("website") ?? "",
    });
    // A form the visitor can fix (a missing field, a count that is not a number) goes back to it.
    return Result.getOrThrowWith(decoded, (issue) =>
      redirect({ to: "/for-teachers", search: { error: issue.message } }),
    );
  })
  .handler(async ({ data }) => {
    await callApi((api) => api.betaApplications.submit({ payload: data })).catch((error) => {
      throw redirect({
        to: "/for-teachers",
        search: { error: getErrorMessage(error, "The application could not be sent. Try again.") },
      });
    });
    throw redirect({ to: "/for-teachers", search: { sent: true as const } });
  });

/** A number field's text as a number. An empty field is NaN, so the schema refuses it. */
const countField = (value: FormDataEntryValue | null) =>
  typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;

export const Route = createFileRoute("/for-teachers")({
  head: () => ({
    meta: [
      { title: "For teachers | dfg.rocks" },
      { name: "description", content: forTeachers.sub },
    ],
  }),
  loader: () => getBetaStatus(),
  validateSearch: (search: Record<string, unknown>) => ({
    ...(search.sent === true || search.sent === "true" ? { sent: true as const } : {}),
    ...(typeof search.error === "string" ? { error: search.error } : {}),
  }),
  component: ForTeachersPage,
});

function ForTeachersPage() {
  const { accepted } = Route.useLoaderData();
  const { sent, error } = Route.useSearch();
  const full = accepted >= forTeachers.beta.spots;

  return (
    <Main data-testid="for-teachers" className="mx-auto max-w-3xl space-y-12">
      <section className="space-y-4">
        <h1 className="text-4xl font-bold tracking-tight">{forTeachers.headline}</h1>
        <p className="text-lg text-muted">{forTeachers.sub}</p>
        <Link to={forTeachers.demo.href} data-testid="demo-link" className="font-semibold">
          {forTeachers.demo.label}
        </Link>
      </section>

      <section className="space-y-3">
        <h2 className="text-2xl font-semibold">{forTeachers.featuresHeading}</h2>
        <ul className="list-disc space-y-2 pl-6 text-muted">
          {forTeachers.features.map((feature) => (
            <li key={feature}>{feature}</li>
          ))}
        </ul>
      </section>

      <Card className="space-y-2" data-testid="beta-offer">
        <h2 className="text-2xl font-semibold">
          {forTeachers.beta.heading}: {forTeachers.beta.spots} spots
        </h2>
        <p>{forTeachers.beta.offer}</p>
        <p className="text-muted">{forTeachers.beta.multiTeacher}</p>
        <p data-testid="beta-spots-left" className="text-sm text-muted">
          {full
            ? forTeachers.beta.allTaken
            : forTeachers.beta.spotsOpen(forTeachers.beta.spots - accepted, forTeachers.beta.spots)}
        </p>
      </Card>

      <section className="space-y-3">
        <p className="text-muted">
          {forTeachers.openSource.text}{" "}
          <a
            href={forTeachers.openSource.repo.href}
            className="font-semibold"
            rel="noreferrer"
            target="_blank"
          >
            {forTeachers.openSource.repo.label}
          </a>
        </p>
      </section>

      {full ? (
        <section>
          <h2 className="text-2xl font-semibold">{forTeachers.beta.fullHeading}</h2>
          <p className="text-muted">{forTeachers.beta.fullBody}</p>
        </section>
      ) : null}

      {sent ? (
        <Card data-testid="beta-thanks">
          <p>{full ? forTeachers.beta.waitlistThanks : forTeachers.beta.thanks}</p>
        </Card>
      ) : (
        <BetaApplicationForm waitlist={full} error={error} />
      )}
    </Main>
  );
}

function BetaApplicationForm({ waitlist, error }: { waitlist: boolean; error?: string }) {
  return (
    <form
      data-testid="beta-form"
      method="post"
      action={submitBetaApplication.url}
      className="space-y-4"
    >
      <h2 className="text-2xl font-semibold">
        {waitlist ? forTeachers.beta.waitlistHeading : forTeachers.beta.applyHeading}
      </h2>
      <p className="text-sm text-muted">{forTeachers.formNote}</p>
      <Input id="beta-name" name="name" label="Name" required />
      <Input id="beta-email" name="email" type="email" label="Email" required />
      <Input id="beta-instruments" name="instruments" label="Instruments you teach" required />
      <Input
        id="beta-students"
        name="student_count"
        type="number"
        label="Roughly how many students"
        required
      />
      <Input
        id="beta-teachers"
        name="teacher_count"
        type="number"
        label="Teachers in your studio (1 if you teach alone)"
        defaultValue="1"
        required
      />
      <Textarea id="beta-tools" name="current_tools" label="What you use now (optional)" />
      {/* A field people never see; a bot that fills it is refused. */}
      <div aria-hidden="true" className="hidden">
        <label>
          Website
          <input tabIndex={-1} autoComplete="off" name="website" />
        </label>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}
      <Button type="submit" variant="primary">
        {waitlist ? forTeachers.beta.waitlistButton : forTeachers.beta.applyButton}
      </Button>
    </form>
  );
}
