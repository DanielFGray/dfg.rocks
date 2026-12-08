import { usePushDevice, type PushDevice } from "../../lib/push.js";
import { getErrorMessage } from "../../lib/errors.js";
import { Button } from "../ui/Button.js";

const deviceText: Record<PushDevice, string> = {
  on: "Push notifications are on for this device.",
  off: "Push notifications are off for this device.",
  blocked: "This browser blocks notifications from this site. Allow them in the browser's site settings.",
  "needs-install":
    "On an iPhone or iPad, tap Share, then Add to Home Screen, and open the site from your Home Screen to turn on push.",
  unsupported: "This browser cannot get push notifications.",
};

/** Whether this browser gets push. The switches above say which notices may go by push. */
export function PushDeviceRow() {
  const { device, turnOn, turnOff } = usePushDevice();
  if (!device) return null;
  const error = turnOn.error ?? turnOff.error;

  return (
    <div data-testid="push-device" className="mt-6 border-t border-overlay/10 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-medium">This device</p>
          <p className="text-sm text-muted">{deviceText[device]}</p>
        </div>
        {device === "off" ? (
          <Button size="sm" disabled={turnOn.isPending} onClick={() => turnOn.mutate()}>
            Turn on
          </Button>
        ) : device === "on" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={turnOff.isPending}
            onClick={() => turnOff.mutate()}
          >
            Turn off
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
          {getErrorMessage(error, "Could not change push on this device.")}
        </p>
      ) : null}
    </div>
  );
}
