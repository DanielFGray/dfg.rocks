import { useEffect, useState } from "react";
import { Effect } from "effect";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { getErrorMessage } from "../../lib/errors.js";
import type { HomeAddress } from "../../../shared/api/homeAddresses.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Input } from "../ui/Input.js";

/** How often the card asks again while the miles job has not finished. */
const pendingPollMs = 2000;
/** Polls stop after this many answers, so an unconfigured server is not asked forever. */
const maxPendingPolls = 30;

const milesText = (miles: number) => `${miles.toFixed(1)} mi`;

/** What the family and staff see about the miles. Staff see the computed miles beside an override. */
function milesStatusText(home: HomeAddress): string {
  if (home.miles_override !== null)
    return `Round trip: ${milesText(home.miles_override)} (set by staff)`;
  if (home.miles_status === "ready" && home.round_trip_miles !== null) {
    return `Round trip: ${milesText(home.round_trip_miles)}`;
  }
  if (home.miles_status === "failed")
    return "We could not find this address. Check it and save again.";
  return "Looking up the driving distance...";
}

/**
 * A student's home address, which prices a lesson at their home. The student, a parent in the
 * family and staff may edit it; staff may also correct the miles by hand.
 */
export function HomeAddressCard({ studentId, isStaff }: { studentId: string; isStaff: boolean }) {
  const queryClient = useQueryClient();
  const queryKey = ["home-address", studentId];
  const { data: home } = useQuery({
    queryKey,
    queryFn: () => Effect.runPromise(api.homeAddresses.homeAddress({ params: { studentId } })),
    refetchInterval: (query) =>
      query.state.data?.miles_status === "pending" && query.state.dataUpdateCount < maxPendingPolls
        ? pendingPollMs
        : false,
  });

  return home === undefined ? null : (
    <HomeAddressForm
      studentId={studentId}
      isStaff={isStaff}
      home={home}
      onChange={() => queryClient.invalidateQueries({ queryKey })}
    />
  );
}

function HomeAddressForm({
  studentId,
  isStaff,
  home,
  onChange,
}: {
  studentId: string;
  isStaff: boolean;
  home: HomeAddress | null;
  onChange: () => void;
}) {
  const [address, setAddress] = useState(home?.address ?? "");
  const [override, setOverride] = useState(home?.miles_override?.toString() ?? "");
  // A new address clears the override on the server, so the draft follows the saved value.
  const savedOverride = home?.miles_override?.toString() ?? "";
  useEffect(() => setOverride(savedOverride), [savedOverride]);

  const saveAddress = useMutation({
    mutationFn: (next: string) =>
      Effect.runPromise(
        api.homeAddresses.saveHomeAddress({ params: { studentId }, payload: { address: next } }),
      ),
    onSuccess: onChange,
  });
  const saveMiles = useMutation({
    mutationFn: (miles: number | null) =>
      Effect.runPromise(
        api.homeAddressesStaff.setHomeAddressMiles({ params: { studentId }, payload: { miles } }),
      ),
    onSuccess: onChange,
  });

  const trimmed = address.trim();
  const overrideMiles = Number(override);
  const canSetMiles =
    override.trim() !== "" && Number.isFinite(overrideMiles) && overrideMiles >= 0;

  return (
    <Card className="mb-8" data-testid="home-address-card">
      <h2 className="mb-1 text-xl font-semibold tracking-tight">Home address</h2>
      <p className="mb-4 text-sm text-muted">
        For lessons at home. The address text is sent to OpenRouteService, a mapping service, to
        work out the driving distance. Nothing else about you is sent.
      </p>
      <Input
        id={`home-address-${studentId}`}
        name="home-address"
        label="Address"
        autoComplete="street-address"
        placeholder="123 Example St, Springfield"
        value={address}
        onChange={setAddress}
        error={saveAddress.isError ? getErrorMessage(saveAddress.error) : undefined}
        data-testid="home-address-input"
      />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          variant="primary"
          disabled={trimmed === "" || trimmed === home?.address || saveAddress.isPending}
          onClick={() => saveAddress.mutate(trimmed)}
          data-testid="save-home-address"
        >
          {saveAddress.isPending ? "Saving..." : "Save address"}
        </Button>
        {home ? (
          <p className="text-sm text-muted" data-testid="home-address-miles">
            {milesStatusText(home)}
          </p>
        ) : null}
      </div>

      {isStaff && home ? (
        <div className="mt-6 border-t border-overlay/5 pt-4">
          <Input
            id={`home-address-miles-${studentId}`}
            name="home-address-miles"
            label="Round-trip miles (staff)"
            type="number"
            value={override}
            onChange={setOverride}
            error={saveMiles.isError ? getErrorMessage(saveMiles.error) : undefined}
            data-testid="home-address-miles-input"
          />
          <p className="mt-1 text-xs text-muted">
            Replaces the computed miles until the address changes.
          </p>
          <div className="mt-3 flex gap-2">
            <Button
              variant="outline"
              disabled={!canSetMiles || saveMiles.isPending}
              onClick={() => saveMiles.mutate(overrideMiles)}
              data-testid="save-home-address-miles"
            >
              Set miles
            </Button>
            {home.miles_override !== null ? (
              <Button
                variant="ghost"
                disabled={saveMiles.isPending}
                onClick={() => {
                  setOverride("");
                  saveMiles.mutate(null);
                }}
                data-testid="clear-home-address-miles"
              >
                Use computed miles
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </Card>
  );
}
