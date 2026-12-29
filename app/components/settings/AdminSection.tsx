import { Effect } from "effect";
import { StudioRatesForm } from "./StudioRatesForm.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import type { Testimonial, WorkingHours } from "../../../shared/schemas.js";
import { defaultWorkingHours } from "../../../shared/workingHours.js";
import type { MileageSettings } from "../../../shared/api/homeAddresses.js";
import type { PaymentHandles } from "../../../shared/api/paymentHandles.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Input } from "../ui/Input.js";
import { TimeField } from "../ui/TimeField.js";
import { Time } from "@internationalized/date";

/* ---------------------------------------------------------------------------
 * Working hours types & constants
 * --------------------------------------------------------------------------- */

type DayHours = { start: string; end: string } | null;
type WorkingHoursMap = Record<string, DayHours>;

const days = [
  { index: "0", label: "Sunday" },
  { index: "1", label: "Monday" },
  { index: "2", label: "Tuesday" },
  { index: "3", label: "Wednesday" },
  { index: "4", label: "Thursday" },
  { index: "5", label: "Friday" },
  { index: "6", label: "Saturday" },
] as const;

function toWorkingHoursMap(wh: WorkingHours): WorkingHoursMap {
  const mapped: WorkingHoursMap = {};
  for (const day of days) {
    mapped[day.index] = wh[Number(day.index) as keyof WorkingHours] ?? null;
  }
  return mapped;
}

/* ---------------------------------------------------------------------------
 * AdminSection — Google Calendar + Working Hours (admin only)
 * --------------------------------------------------------------------------- */

export function AdminSection({
  gcalStatus,
  workingHoursData,
  testimonialReminderIntervalDays,
  testimonials,
  onRefresh,
}: {
  gcalStatus: { connected: boolean; calendar_id?: string | null };
  workingHoursData: WorkingHours;
  testimonialReminderIntervalDays: number;
  testimonials: Testimonial[];
  onRefresh: () => Promise<void>;
}) {
  const policyQuery = useQuery({
    queryKey: ["admin", "cancellation-policy"],
    queryFn: () => Effect.runPromise(api.lessonsAdmin.cancellationPolicySettings()),
  });

  const disconnectMutation = useMutation({
    mutationFn: () => Effect.runPromise(api.calendarAdmin.gcalDisconnect()),
    onSuccess: onRefresh,
  });

  const reviewTestimonialMutation = useMutation({
    mutationFn: ({ testimonialId, isApproved }: { testimonialId: string; isApproved: boolean }) =>
      Effect.runPromise(
        api.testimonialsAdmin.updateTestimonialApproval({
          params: { id: testimonialId },
          payload: { is_approved: isApproved },
        }),
      ),
    onSuccess: onRefresh,
  });

  const handleConnect = () => {
    window.location.assign("/api/admin/gcal/connect");
  };

  return (
    <section className="mb-12" data-testid="gcal-section">
      <h2 className="mb-4 text-xl font-semibold">Google Calendar</h2>

      {gcalStatus.connected ? (
        <Card>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-medium text-primary">Connected</p>
              <p className="text-sm text-muted">
                Calendar:{" "}
                {"calendar_id" in gcalStatus ? (gcalStatus.calendar_id ?? "primary") : "primary"}
              </p>
            </div>
            <Button
              variant="ghost"
              onClick={() => disconnectMutation.mutate()}
              tone="danger"
              data-testid="gcal-disconnect"
            >
              Disconnect
            </Button>
          </div>
        </Card>
      ) : (
        <Card>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-muted">Not connected</p>
              <p className="text-sm text-muted/60">
                Connect your Google Calendar to enable scheduling
              </p>
            </div>
            <Button variant="primary" onClick={handleConnect} data-testid="gcal-connect">
              Connect Calendar
            </Button>
          </div>
        </Card>
      )}

      <WorkingHoursForm saved={workingHoursData} onRefresh={onRefresh} />

      <StudioRatesForm />
      <MileageSettingsForm />
      <PaymentHandlesForm />

      {/* Cancellation Policy */}
      <h3 className="mt-8 mb-4 text-lg font-semibold">Cancellation Policy</h3>
      <Card>
        {policyQuery.isLoading ? (
          <p className="text-sm text-muted">Loading...</p>
        ) : policyQuery.error ? (
          <p className="text-sm text-red-500">Failed to load cancellation policy settings.</p>
        ) : policyQuery.data ? (
          <CancellationPolicyForm saved={policyQuery.data} />
        ) : null}
      </Card>

      <h3 className="mt-8 mb-4 text-lg font-semibold">Testimonial Reminders</h3>
      <Card>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="flex-1">
            <p className="font-medium text-primary">Reminder interval</p>
            <p className="text-sm text-muted">
              New students and parents will see the dashboard testimonial prompt after this many
              days, and reminder emails will repeat on the same cadence until they submit one.
            </p>
          </div>
          <ReminderIntervalForm saved={testimonialReminderIntervalDays} onRefresh={onRefresh} />
        </div>
      </Card>

      <h3 className="mt-8 mb-4 text-lg font-semibold">Testimonial Review</h3>
      <div className="flex flex-col gap-3" data-testid="testimonial-review-section">
        {testimonials.length > 0 ? (
          testimonials.map((testimonial) => {
            const isSavingReview =
              reviewTestimonialMutation.isPending &&
              reviewTestimonialMutation.variables?.testimonialId === testimonial.id;
            return (
              <Card key={testimonial.id} data-testid="testimonial-review-card">
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <p className="font-medium text-primary">{testimonial.display_name}</p>
                      <p className="text-sm text-muted">{testimonial.role_label}</p>
                    </div>
                    <span className="text-sm font-medium text-muted">
                      {testimonial.is_approved ? "Approved" : "Pending review"}
                    </span>
                  </div>
                  <p className="text-sm text-primary">{testimonial.body}</p>
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-xs text-muted">
                      Updated{" "}
                      {testimonial.updated_at.toLocaleDateString("en-US", {
                        month: "short",
                        day: "numeric",
                        year: "numeric",
                      })}
                    </p>
                    <Button
                      variant={testimonial.is_approved ? "outline" : "primary"}
                      data-testid="approve-testimonial"
                      onClick={() =>
                        reviewTestimonialMutation.mutate({
                          testimonialId: testimonial.id,
                          isApproved: !testimonial.is_approved,
                        })
                      }
                      disabled={isSavingReview}
                    >
                      {isSavingReview
                        ? "Saving..."
                        : testimonial.is_approved
                          ? "Hide from site"
                          : "Approve for site"}
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })
        ) : (
          <Card>
            <p className="text-sm text-muted">No testimonials have been submitted yet.</p>
          </Card>
        )}
      </div>
    </section>
  );
}

/** Starts from the saved hours; a refresh of the page data leaves the edits alone. */
function WorkingHoursForm({
  saved,
  onRefresh,
}: {
  saved: WorkingHours;
  onRefresh: () => Promise<void>;
}) {
  const [workingHours, setWorkingHours] = useState<WorkingHoursMap>(() =>
    toWorkingHoursMap(saved ?? defaultWorkingHours),
  );
  const saveHoursMutation = useMutation({
    mutationFn: (hours: WorkingHoursMap) =>
      Effect.runPromise(
        api.lessonsAdmin.saveWorkingHours({
          payload: {
            0: hours["0"] ?? null,
            1: hours["1"] ?? null,
            2: hours["2"] ?? null,
            3: hours["3"] ?? null,
            4: hours["4"] ?? null,
            5: hours["5"] ?? null,
            6: hours["6"] ?? null,
          },
        }),
      ),
    onSuccess: onRefresh,
  });

  const toggleDay = (index: string) => {
    setWorkingHours((prev) => ({
      ...prev,
      [index]: prev[index] ? null : { start: "09:00", end: "17:00" },
    }));
  };

  const updateDayTime = (index: string, field: "start" | "end", value: string) => {
    setWorkingHours((prev) => {
      const current = prev[index];
      if (!current) return prev;
      return { ...prev, [index]: { ...current, [field]: value } };
    });
  };

  return (
    <>
      {/* Working Hours */}
      <h3 className="mt-8 mb-4 text-lg font-semibold">Working Hours</h3>
      <div className="flex flex-col gap-2">
        {days.map((day) => (
          <Card key={day.index}>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <span className="w-24 font-medium text-primary">{day.label}</span>
              {workingHours[day.index] ? (
                <div className="flex flex-wrap items-center gap-2">
                  <TimeField
                    label="Start"
                    value={
                      workingHours[day.index]!.start
                        ? new Time(
                            Number(workingHours[day.index]!.start.split(":")[0]),
                            Number(workingHours[day.index]!.start.split(":")[1]),
                          )
                        : null
                    }
                    onChange={(v) => {
                      if (v)
                        updateDayTime(
                          day.index,
                          "start",
                          `${String(v.hour).padStart(2, "0")}:${String(v.minute).padStart(2, "0")}`,
                        );
                    }}
                    data-testid={`hours-start-${day.index}`}
                  />
                  <span className="text-muted">to</span>
                  <TimeField
                    label="End"
                    value={
                      workingHours[day.index]!.end
                        ? new Time(
                            Number(workingHours[day.index]!.end.split(":")[0]),
                            Number(workingHours[day.index]!.end.split(":")[1]),
                          )
                        : null
                    }
                    onChange={(v) => {
                      if (v)
                        updateDayTime(
                          day.index,
                          "end",
                          `${String(v.hour).padStart(2, "0")}:${String(v.minute).padStart(2, "0")}`,
                        );
                    }}
                    data-testid={`hours-end-${day.index}`}
                  />
                  <Button
                    variant="ghost"
                    onClick={() => toggleDay(day.index)}
                    tone="danger"
                    size="sm"
                    data-testid={`hours-off-${day.index}`}
                  >
                    Off
                  </Button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted">Not working</span>
                  <Button
                    variant="ghost"
                    onClick={() => toggleDay(day.index)}
                    tone="success"
                    size="sm"
                    data-testid={`hours-on-${day.index}`}
                  >
                    Enable
                  </Button>
                </div>
              )}
            </div>
          </Card>
        ))}
        <div className="mt-4 flex justify-end">
          <Button
            variant="primary"
            onClick={() => saveHoursMutation.mutate(workingHours)}
            data-testid="save-working-hours"
          >
            Save Working Hours
          </Button>
        </div>
      </div>
    </>
  );
}

/** Rendered once the policy has loaded, so it starts from the saved values. */
function CancellationPolicyForm({
  saved,
}: {
  saved: {
    cancellation_window_hours: number;
    late_cancel_charge_percent: number;
  };
}) {
  const queryClient = useQueryClient();
  const [policyWindowHours, setPolicyWindowHours] = useState(
    String(saved.cancellation_window_hours),
  );
  const [policyChargePercent, setPolicyChargePercent] = useState(
    String(saved.late_cancel_charge_percent),
  );
  const savePolicyMutation = useMutation({
    mutationFn: (payload: {
      cancellation_window_hours: number;
      late_cancel_charge_percent: number;
    }) => Effect.runPromise(api.lessonsAdmin.saveCancellationPolicySettings({ payload })),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: ["admin", "cancellation-policy"],
      }),
  });

  const parsedWindowHours = Number(policyWindowHours);
  const parsedChargePercent = Number(policyChargePercent);
  const canSavePolicy =
    Number.isInteger(parsedWindowHours) &&
    parsedWindowHours >= 0 &&
    parsedWindowHours <= 720 &&
    Number.isInteger(parsedChargePercent) &&
    parsedChargePercent >= 0 &&
    parsedChargePercent <= 100 &&
    (parsedWindowHours !== saved.cancellation_window_hours ||
      parsedChargePercent !== saved.late_cancel_charge_percent) &&
    !savePolicyMutation.isPending;

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
        <Input
          id="cancellation-window-hours"
          name="cancellation_window_hours"
          label="Cancellation window (hours)"
          type="number"
          placeholder="24"
          value={policyWindowHours}
          onChange={setPolicyWindowHours}
          data-testid="policy-window-hours-input"
        />
        <Input
          id="late-cancel-charge-percent"
          name="late_cancel_charge_percent"
          label="Late cancel charge (%)"
          type="number"
          placeholder="50"
          value={policyChargePercent}
          onChange={setPolicyChargePercent}
          data-testid="policy-charge-percent-input"
        />
      </div>
      <Button
        variant="primary"
        onClick={() =>
          savePolicyMutation.mutate({
            cancellation_window_hours: parsedWindowHours,
            late_cancel_charge_percent: parsedChargePercent,
          })
        }
        disabled={!canSavePolicy}
        data-testid="save-cancellation-policy"
      >
        {savePolicyMutation.isPending ? "Saving..." : "Save Policy"}
      </Button>
    </div>
  );
}

/** Starts from the saved interval; a refresh of the page data leaves the edit alone. */
function ReminderIntervalForm({
  saved,
  onRefresh,
}: {
  saved: number;
  onRefresh: () => Promise<void>;
}) {
  const [intervalDays, setIntervalDays] = useState(String(saved));
  const saveReminderIntervalMutation = useMutation({
    mutationFn: (nextIntervalDays: number) =>
      Effect.runPromise(
        api.testimonialsAdmin.saveTestimonialReminderInterval({
          payload: { interval_days: nextIntervalDays },
        }),
      ),
    onSuccess: onRefresh,
  });

  const parsedIntervalDays = Number(intervalDays);
  const canSaveInterval =
    Number.isInteger(parsedIntervalDays) &&
    parsedIntervalDays >= 1 &&
    parsedIntervalDays <= 365 &&
    parsedIntervalDays !== saved &&
    !saveReminderIntervalMutation.isPending;

  return (
    <div className="flex flex-col gap-2 sm:min-w-56">
      <Input
        id="testimonial-reminder-interval"
        name="testimonial-reminder-interval"
        label="Days between reminders"
        type="number"
        value={intervalDays}
        onChange={setIntervalDays}
        data-testid="testimonial-reminder-interval-input"
      />
      <Button
        variant="primary"
        onClick={() => saveReminderIntervalMutation.mutate(parsedIntervalDays)}
        disabled={!canSaveInterval}
        data-testid="save-testimonial-reminder-interval"
      >
        {saveReminderIntervalMutation.isPending ? "Saving..." : "Save Reminder Interval"}
      </Button>
    </div>
  );
}

/**
 * The home base, free radius and rate per mile that price a lesson at a student's home. The home
 * base address is sent to OpenRouteService, as each student's address is.
 */
function MileageSettingsForm() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ["admin", "mileage-settings"],
    queryFn: () => Effect.runPromise(api.mileageSettingsAdmin.mileageSettings()),
  });
  const saved = settings.data;
  return (
    <>
      <h3 className="mt-8 mb-4 text-lg font-semibold">Home Visit Mileage</h3>
      <Card data-testid="mileage-settings">
        {saved === undefined ? (
          <p className="text-sm text-muted">Loading...</p>
        ) : (
          <MileageFields
            key={JSON.stringify(saved)}
            saved={saved}
            onSaved={() =>
              queryClient.invalidateQueries({
                queryKey: ["admin", "mileage-settings"],
              })
            }
          />
        )}
      </Card>
    </>
  );
}

function MileageFields({ saved, onSaved }: { saved: MileageSettings; onSaved: () => void }) {
  const [homeBase, setHomeBase] = useState(saved.home_base_address);
  const [freeRadius, setFreeRadius] = useState(String(saved.free_radius_miles));
  const [rateDollars, setRateDollars] = useState((saved.rate_per_mile_cents / 100).toFixed(2));
  const save = useMutation({
    mutationFn: (next: MileageSettings) =>
      Effect.runPromise(api.mileageSettingsAdmin.saveMileageSettings({ payload: next })),
    onSuccess: onSaved,
  });

  const next: MileageSettings = {
    home_base_address: homeBase.trim(),
    free_radius_miles: Number(freeRadius),
    rate_per_mile_cents: Math.round(Number(rateDollars) * 100),
  };
  const valid =
    Number.isFinite(next.free_radius_miles) &&
    next.free_radius_miles >= 0 &&
    Number.isFinite(next.rate_per_mile_cents) &&
    next.rate_per_mile_cents >= 0;
  const changed = JSON.stringify(next) !== JSON.stringify(saved);

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted">
        A home visit costs the round-trip miles beyond the free radius, times the rate. Addresses,
        this one and each student's, are sent to OpenRouteService to work out driving distance.
        Leave the home base empty to turn mileage off.
      </p>
      <Input
        id="mileage-home-base"
        name="mileage-home-base"
        label="Home base address"
        value={homeBase}
        onChange={setHomeBase}
        data-testid="mileage-home-base-input"
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          id="mileage-free-radius"
          name="mileage-free-radius"
          label="Free radius (round-trip miles)"
          type="number"
          value={freeRadius}
          onChange={setFreeRadius}
          data-testid="mileage-free-radius-input"
        />
        <Input
          id="mileage-rate"
          name="mileage-rate"
          label="Rate per mile (USD)"
          type="number"
          value={rateDollars}
          onChange={setRateDollars}
          data-testid="mileage-rate-input"
        />
      </div>
      <div>
        <Button
          variant="primary"
          disabled={!valid || !changed || save.isPending}
          onClick={() => save.mutate(next)}
          data-testid="save-mileage-settings"
        >
          {save.isPending ? "Saving..." : "Save mileage settings"}
        </Button>
      </div>
    </div>
  );
}

/**
 * The studio's Venmo, Zelle and PayPal handles. A payer sees them on a bill's page, beside the
 * bill number to put in the payment's note; staff record those payments by hand.
 */
export function PaymentHandlesForm() {
  const queryClient = useQueryClient();
  const handles = useQuery({
    queryKey: ["admin", "payment-handles"],
    queryFn: () => Effect.runPromise(api.paymentHandlesAdmin.paymentHandles()),
  });
  const saved = handles.data;
  return (
    <>
      <h3 className="mt-8 mb-4 text-lg font-semibold">Payment Handles</h3>
      <Card data-testid="payment-handles">
        {saved === undefined ? (
          <p className="text-sm text-muted">Loading...</p>
        ) : (
          <PaymentHandleFields
            key={JSON.stringify(saved)}
            saved={saved}
            onSaved={() =>
              queryClient.invalidateQueries({
                queryKey: ["admin", "payment-handles"],
              })
            }
          />
        )}
      </Card>
    </>
  );
}

function PaymentHandleFields({ saved, onSaved }: { saved: PaymentHandles; onSaved: () => void }) {
  const [venmo, setVenmo] = useState(saved.venmo);
  const [zelle, setZelle] = useState(saved.zelle);
  const [paypal, setPaypal] = useState(saved.paypal);
  const save = useMutation({
    mutationFn: (next: PaymentHandles) =>
      Effect.runPromise(api.paymentHandlesAdmin.savePaymentHandles({ payload: next })),
    onSuccess: onSaved,
  });
  const next: PaymentHandles = {
    venmo: venmo.trim(),
    zelle: zelle.trim(),
    paypal: paypal.trim(),
  };
  const changed = JSON.stringify(next) !== JSON.stringify(saved);

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted">
        Shown on each bill. Leave a handle empty to leave that way of paying out.
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <Input
          id="handle-venmo"
          name="handle-venmo"
          label="Venmo"
          value={venmo}
          onChange={setVenmo}
          data-testid="handle-venmo-input"
        />
        <Input
          id="handle-zelle"
          name="handle-zelle"
          label="Zelle"
          value={zelle}
          onChange={setZelle}
          data-testid="handle-zelle-input"
        />
        <Input
          id="handle-paypal"
          name="handle-paypal"
          label="PayPal"
          value={paypal}
          onChange={setPaypal}
          data-testid="handle-paypal-input"
        />
      </div>
      <div>
        <Button
          variant="primary"
          disabled={!changed || save.isPending}
          onClick={() => save.mutate(next)}
          data-testid="save-payment-handles"
        >
          {save.isPending ? "Saving..." : "Save payment handles"}
        </Button>
      </div>
    </div>
  );
}
