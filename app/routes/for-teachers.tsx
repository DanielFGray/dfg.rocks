import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Effect } from "effect";
import { api } from "../lib/api.js";
import { getErrorMessage } from "../lib/errors.js";
import { forTeachers } from "../forTeachersContent.js";
import { Main } from "../components/ui/Container.js";
import { Card } from "../components/ui/Card.js";
import { Button } from "../components/ui/Button.js";
import { Input } from "../components/ui/Input.js";
import { Textarea } from "../components/ui/Textarea.js";

export const Route = createFileRoute("/for-teachers")({
  head: () => ({
    meta: [
      { title: "For teachers | dfg.rocks" },
      { name: "description", content: forTeachers.sub },
    ],
  }),
  component: ForTeachersPage,
});

const betaStatusQuery = {
  queryKey: ["beta-status"],
  queryFn: () => Effect.runPromise(api.betaApplications.status()),
};

function ForTeachersPage() {
  const status = useQuery(betaStatusQuery);
  const accepted = status.data?.accepted ?? 0;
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
        <h2 className="text-2xl font-semibold">What you get</h2>
        <ul className="list-disc space-y-2 pl-6 text-muted">
          {forTeachers.features.map((feature) => (
            <li key={feature}>{feature}</li>
          ))}
        </ul>
      </section>

      <Card className="space-y-2" data-testid="beta-offer">
        <h2 className="text-2xl font-semibold">Beta: {forTeachers.beta.spots} spots</h2>
        <p>
          Free for the first {forTeachers.beta.freeMonths} months, then the founding price:{" "}
          {forTeachers.beta.founderPrice}. Regular price {forTeachers.beta.regularPrice}.
        </p>
        <p className="text-muted">{forTeachers.beta.multiTeacher}</p>
        {status.isSuccess ? (
          <p data-testid="beta-spots-left" className="text-sm text-muted">
            {full
              ? "All spots are taken."
              : `${forTeachers.beta.spots - accepted} of ${forTeachers.beta.spots} spots open.`}
          </p>
        ) : null}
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

      <BetaApplicationForm waitlist={full} />
    </Main>
  );
}

type FormValues = {
  name: string;
  email: string;
  instruments: string;
  studentCount: string;
  currentTools: string;
  teacherCount: string;
};

const emptyForm: FormValues = {
  name: "",
  email: "",
  instruments: "",
  studentCount: "",
  currentTools: "",
  teacherCount: "1",
};

function BetaApplicationForm({ waitlist }: { waitlist: boolean }) {
  const [values, setValues] = useState<FormValues>(emptyForm);
  const [website, setWebsite] = useState("");
  const queryClient = useQueryClient();
  const submit = useMutation({
    mutationFn: () =>
      Effect.runPromise(
        api.betaApplications.submit({
          payload: {
            name: values.name,
            email: values.email,
            instruments: values.instruments,
            student_count: Number(values.studentCount),
            current_tools: values.currentTools,
            teacher_count: Number(values.teacherCount),
            website,
          },
        }),
      ),
    onSuccess: () => {
      setValues(emptyForm);
      void queryClient.invalidateQueries({ queryKey: betaStatusQuery.queryKey });
    },
  });
  const set = (field: keyof FormValues) => (value: string) =>
    setValues((prev) => ({ ...prev, [field]: value }));

  if (submit.isSuccess) {
    return (
      <Card data-testid="beta-thanks">
        <p>
          Thanks.{" "}
          {waitlist ? "You're on the waitlist for the next round." : "Your application is in."} I
          reply within a few days.
        </p>
      </Card>
    );
  }

  return (
    <form
      data-testid="beta-form"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit.mutate();
      }}
    >
      <h2 className="text-2xl font-semibold">
        {waitlist ? "Join the waitlist" : "Apply for the beta"}
      </h2>
      <p className="text-sm text-muted">{forTeachers.formNote}</p>
      <Input
        id="beta-name"
        name="name"
        label="Name"
        value={values.name}
        onChange={set("name")}
        required
      />
      <Input
        id="beta-email"
        name="email"
        type="email"
        label="Email"
        value={values.email}
        onChange={set("email")}
        required
      />
      <Input
        id="beta-instruments"
        name="instruments"
        label="Instruments you teach"
        value={values.instruments}
        onChange={set("instruments")}
        required
      />
      <Input
        id="beta-students"
        name="student_count"
        type="number"
        label="Roughly how many students"
        value={values.studentCount}
        onChange={set("studentCount")}
        required
      />
      <Input
        id="beta-teachers"
        name="teacher_count"
        type="number"
        label="Teachers in your studio (1 if you teach alone)"
        value={values.teacherCount}
        onChange={set("teacherCount")}
        required
      />
      <Textarea
        id="beta-tools"
        name="current_tools"
        label="What you use now (optional)"
        value={values.currentTools}
        onChange={set("currentTools")}
      />
      {/* A field people never see; a bot that fills it is refused. */}
      <div aria-hidden="true" className="hidden">
        <label>
          Website
          <input
            tabIndex={-1}
            autoComplete="off"
            name="website"
            value={website}
            onChange={(event) => setWebsite(event.target.value)}
          />
        </label>
      </div>
      {submit.isError ? (
        <p role="alert" className="text-sm text-red-500">
          {getErrorMessage(submit.error, "The application could not be sent. Try again.")}
        </p>
      ) : null}
      <Button type="submit" variant="primary" disabled={submit.isPending}>
        {waitlist ? "Join the waitlist" : "Send application"}
      </Button>
    </form>
  );
}
