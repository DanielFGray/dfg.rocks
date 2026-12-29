import { Effect } from "effect";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.js";

/**
 * Push on this browser (docs/design/notices.md, "Browser push"). The account's settings say which
 * notices may go by push; this says whether this browser receives them.
 *
 * - unsupported: the browser has no Push API.
 * - needs-install: an iPhone or iPad, where only a site added to the Home Screen gets push.
 * - blocked: the user refused notifications for the site in the browser.
 * - off / on: whether this browser holds a subscription.
 */
export type PushDevice = "unsupported" | "needs-install" | "blocked" | "off" | "on";

const pushDeviceKey = ["push-device"];

/** This browser's push state, and the actions that turn it on and off. */
export function usePushDevice() {
  const queryClient = useQueryClient();
  const state = useQuery({
    queryKey: pushDeviceKey,
    queryFn: loadPushDevice,
    // No row change alters this browser's push state, and loading it saves the subscription, so
    // invalidations (the realtime stream sends one on each connection) must not rerun it.
    staleTime: "static",
  });
  const set = (device: PushDevice) => queryClient.setQueryData(pushDeviceKey, device);
  const turnOn = useMutation({ mutationFn: turnOnPush, onSuccess: set });
  const turnOff = useMutation({ mutationFn: turnOffPush, onSuccess: set });
  return { device: state.data, turnOn, turnOff };
}

/**
 * Reads this browser's push state. A browser that holds a subscription sends it again, so the
 * subscription follows whoever is signed in now; one made with a key the site no longer uses is
 * dropped, and push reads as off.
 */
async function loadPushDevice(): Promise<PushDevice> {
  const ready = readiness();
  if (ready !== "ready") return ready;
  if (Notification.permission === "denied") return "blocked";
  const registration = await navigator.serviceWorker.getRegistration("/");
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return "off";
  const { publicKey } = await Effect.runPromise(api.push.pushKey());
  if (!madeWithKey(subscription, publicKey)) {
    await subscription.unsubscribe();
    return "off";
  }
  await saveSubscription(subscription);
  return "on";
}

/** Asks for permission and subscribes. Browsers allow the permission prompt only from a click. */
async function turnOnPush(): Promise<PushDevice> {
  const ready = readiness();
  if (ready !== "ready") return ready;
  // Asked first, while the click still counts as the user's gesture.
  const permission = await Notification.requestPermission();
  if (permission === "denied") return "blocked";
  if (permission !== "granted") return "off";
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  const { publicKey } = await Effect.runPromise(api.push.pushKey());
  const existing = await registration.pushManager.getSubscription();
  if (existing && !madeWithKey(existing, publicKey)) await existing.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: fromBase64Url(publicKey),
  });
  await saveSubscription(subscription);
  return "on";
}

async function turnOffPush(): Promise<PushDevice> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  const subscription = await registration?.pushManager.getSubscription();
  if (subscription) {
    await Effect.runPromise(
      api.push.deletePushSubscription({ payload: { endpoint: subscription.endpoint } }),
    );
    await subscription.unsubscribe();
  }
  return "off";
}

function readiness(): PushDevice | "ready" {
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return "ready";
  }
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return ios && !window.matchMedia("(display-mode: standalone)").matches
    ? "needs-install"
    : "unsupported";
}

async function saveSubscription(subscription: PushSubscription) {
  const json = subscription.toJSON();
  await Effect.runPromise(
    api.push.savePushSubscription({
      payload: {
        endpoint: subscription.endpoint,
        keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
      },
    }),
  );
}

function madeWithKey(subscription: PushSubscription, publicKey: string): boolean {
  const key = subscription.options.applicationServerKey;
  return key !== null && toBase64Url(new Uint8Array(key)) === publicKey.replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** How often a focused tab renews its focus. The server's lease is 90 seconds (server/services/push.ts). */
const focusRenewMs = 60_000;

/**
 * Tells the server while this tab has focus, so a new message pushes to none of the user's
 * browsers while they are looking at the site. Returns the cleanup for an effect.
 */
export function reportTabFocus(): () => void {
  const tab = crypto.randomUUID();
  let renew: ReturnType<typeof setInterval> | undefined;
  const send = (focused: boolean) =>
    // keepalive lets the report leave while the tab closes.
    fetch("/api/push/focus", {
      method: "POST",
      keepalive: true,
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-Requested-With": "dfg" },
      body: JSON.stringify({ tab, focused }),
    }).catch(() => undefined);
  const update = () => {
    const focused = document.visibilityState === "visible" && document.hasFocus();
    clearInterval(renew);
    renew = focused ? setInterval(() => void send(true), focusRenewMs) : undefined;
    void send(focused);
  };
  const leave = () => {
    clearInterval(renew);
    void send(false);
  };
  // visibilitychange fires on the document and bubbles to the window.
  const events = ["focus", "blur", "visibilitychange"] as const;
  for (const name of events) window.addEventListener(name, update);
  window.addEventListener("pagehide", leave);
  update();
  return () => {
    for (const name of events) window.removeEventListener(name, update);
    window.removeEventListener("pagehide", leave);
    leave();
  };
}
