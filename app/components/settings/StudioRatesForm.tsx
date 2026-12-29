import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Effect } from "effect";
import { useState } from "react";
import type { StudioRate, StudioRates } from "../../../shared/api/studioRates.js";
import { LocationType } from "../../../shared/schemas.js";
import { api } from "../../lib/api.js";
import { getErrorMessage } from "../../lib/errors.js";
import { locationLabel } from "../lessons/helpers.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Input } from "../ui/Input.js";
import { Select } from "../ui/Select.js";

const queryKey = ["admin", "studio-rates"];

/** The studio's default price for each place, which a person with no rate of their own books at. */
export function StudioRatesForm() {
  const queryClient = useQueryClient();
  const rates = useQuery({
    queryKey,
    queryFn: () => Effect.runPromise(api.studioRatesAdmin.studioRates()),
  });
  return (
    <>
      <h3 className="mt-8 mb-4 text-lg font-semibold">Studio Rates</h3>
      <Card data-testid="studio-rates">
        {rates.data === undefined ? (
          <p className="text-sm text-muted">Loading...</p>
        ) : (
          <StudioRateFields
            key={JSON.stringify(rates.data)}
            saved={rates.data}
            onSaved={() => queryClient.invalidateQueries({ queryKey })}
          />
        )}
      </Card>
    </>
  );
}

type Draft = {
  dollars: string;
  minutes: StudioRate["lesson_duration_minutes"];
};

function StudioRateFields({ saved, onSaved }: { saved: StudioRates; onSaved: () => void }) {
  const [drafts, setDrafts] = useState<Record<LocationType, Draft>>(
    () =>
      Object.fromEntries(
        LocationType.literals.map((place) => {
          const rate = saved.find((candidate) => candidate.location_type === place);
          return [
            place,
            {
              dollars: rate ? (rate.rate_cents / 100).toFixed(2) : "",
              minutes: rate?.lesson_duration_minutes ?? 60,
            },
          ];
        }),
      ) as Record<LocationType, Draft>,
  );
  const save = useMutation({
    mutationFn: (next: StudioRates) =>
      Effect.runPromise(api.studioRatesAdmin.saveStudioRates({ payload: next })),
    onSuccess: onSaved,
  });

  const priced = LocationType.literals.filter((place) => drafts[place].dollars.trim() !== "");
  const next: Array<StudioRate> = priced.map((place) => ({
    location_type: place,
    rate_cents: Math.round(Number(drafts[place].dollars) * 100),
    lesson_duration_minutes: drafts[place].minutes,
  }));
  const valid = next.every((rate) => Number.isInteger(rate.rate_cents) && rate.rate_cents > 0);
  const edit = (place: LocationType, patch: Partial<Draft>) =>
    setDrafts((current) => ({
      ...current,
      [place]: { ...current[place], ...patch },
    }));

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted">
        A person with no rate of their own books at these prices, and their first booking copies the
        price into their own rate. Leave a price empty to leave that place out.
      </p>
      {LocationType.literals.map((place) => (
        <div key={place} className="grid gap-3 sm:grid-cols-2">
          <Input
            id={`studio-rate-${place}`}
            name={`studio-rate-${place}`}
            label={`${locationLabel[place]} price (USD)`}
            type="number"
            value={drafts[place].dollars}
            onChange={(dollars) => edit(place, { dollars })}
            data-testid={`studio-rate-${place}`}
          />
          <Select
            id={`studio-length-${place}`}
            name={`studio-length-${place}`}
            label={`${locationLabel[place]} length`}
            options={[
              { value: "30", label: "30 minutes" },
              { value: "60", label: "60 minutes" },
            ]}
            value={String(drafts[place].minutes)}
            onChange={(minutes) => edit(place, { minutes: minutes === "30" ? 30 : 60 })}
          />
        </div>
      ))}
      {save.isError ? (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {getErrorMessage(save.error, "Could not save the studio rates")}
        </p>
      ) : null}
      <div>
        <Button
          variant="primary"
          disabled={!valid || save.isPending || JSON.stringify(next) === JSON.stringify(saved)}
          onClick={() => save.mutate(next)}
          data-testid="save-studio-rates"
        >
          {save.isPending ? "Saving..." : "Save studio rates"}
        </Button>
      </div>
    </div>
  );
}
