import { useState } from "react";
import { usePushDevice } from "../lib/push.js";
import { getErrorMessage } from "../lib/errors.js";
import { Button } from "./ui/Button.js";

const dismissedKey = "push-banner-dismissed";

/**
 * Offers push on this browser until the user turns it on or says not now. Each browser answers for
 * itself, so the choice is kept in this browser's storage.
 */
export function PushBanner() {
  const { device, turnOn } = usePushDevice();
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(dismissedKey) !== null);
  if (dismissed || (device !== "off" && device !== "needs-install")) return null;
  const dismiss = () => {
    localStorage.setItem(dismissedKey, new Date().toISOString());
    setDismissed(true);
  };

  return (
    <div
      data-testid="push-banner"
      role="region"
      aria-label="Notifications on this device"
      // Fixed above the page, clear of the nav at the top and the Feedback button at the
      // bottom right, so it moves no page content.
      className="fixed inset-x-4 bottom-20 z-90 mx-auto flex max-w-xl flex-wrap items-center gap-3 rounded-xl border border-overlay/10 bg-card px-4 py-3 text-sm shadow-lg md:bottom-6 print:hidden"
    >
      <p className="min-w-60 flex-1">
        {device === "off"
          ? "Get a notification on this device when a new message arrives."
          : "To get notifications on this iPhone or iPad, tap Share, then Add to Home Screen, and open the site from your Home Screen."}
      </p>
      {device === "off" ? (
        <Button size="sm" disabled={turnOn.isPending} onClick={() => turnOn.mutate()}>
          Turn on
        </Button>
      ) : null}
      <Button size="sm" variant="ghost" onClick={dismiss} data-testid="push-banner-dismiss">
        Not now
      </Button>
      {turnOn.isError ? (
        <p role="alert" className="w-full text-red-600 dark:text-red-400">
          {getErrorMessage(turnOn.error, "Could not turn on notifications.")}
        </p>
      ) : null}
    </div>
  );
}
