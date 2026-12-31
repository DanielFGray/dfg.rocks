import { useState } from "react";
import { Effect } from "effect";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { getErrorMessage } from "../../lib/errors.js";
import { instrumentsProblem, type StudentProfile } from "../../../shared/studentProfile.js";
import { InstrumentPicker } from "../onboarding/InstrumentPicker.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Textarea } from "../ui/Textarea.js";

/** A student edits the profile they gave at onboarding: instruments, experience, background. */
export function ProfileSection({
  profile,
  onRefresh,
}: {
  profile: StudentProfile;
  onRefresh: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(profile);
  const save = useMutation({
    mutationFn: (payload: StudentProfile) =>
      Effect.runPromise(api.accounts.saveMyProfile({ payload })),
    onSuccess: onRefresh,
  });
  // An edit clears the last save's "Saved" or error.
  const edit = (change: Partial<StudentProfile>) => {
    save.reset();
    setDraft((current) => ({ ...current, ...change }));
  };
  const problem = instrumentsProblem(draft.instruments);
  const backgroundTooLong = draft.background.length > 4000;

  return (
    <Card className="mb-8" data-testid="profile-settings">
      <h2 className="mb-1 text-xl font-semibold tracking-tight">Your profile</h2>
      <p className="mb-4 text-sm text-muted">
        Your teacher sees this. Pick every instrument you are interested in.
      </p>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate(draft);
        }}
      >
        <InstrumentPicker
          idPrefix="profile"
          value={draft.instruments}
          onChange={(instruments) => edit({ instruments })}
          disabled={save.isPending}
        />
        <Textarea
          id="profile-background"
          name="background"
          label="Your background"
          rows={5}
          value={draft.background}
          onChange={(background) => edit({ background })}
          disabled={save.isPending}
          error={backgroundTooLong ? "Use 4000 characters or fewer" : undefined}
          data-testid="profile-background"
        />
        {save.isError ? (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {getErrorMessage(save.error, "Could not save your profile.")}
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          <Button
            type="submit"
            disabled={save.isPending || backgroundTooLong || problem !== null}
            data-testid="save-profile"
          >
            {save.isPending ? "Saving..." : "Save profile"}
          </Button>
          {problem ? <p className="text-sm text-muted">{problem}</p> : null}
          {save.isSuccess ? (
            <p role="status" className="text-sm text-muted" data-testid="profile-saved">
              Saved
            </p>
          ) : null}
        </div>
      </form>
    </Card>
  );
}
