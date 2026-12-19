// The site's service worker (docs/design/notices.md, "Browser push"). It only shows pushed
// notices and opens them. It has no fetch handler and caches nothing, so a deploy is never hidden
// behind a stale copy of the site.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// Every push shows a notification: a browser revokes a subscription whose pushes show none.
self.addEventListener("push", (event) => {
  let notice = {};
  try {
    notice = event.data ? event.data.json() : {};
  } catch {
    notice = {};
  }
  event.waitUntil(
    self.registration.showNotification(notice.title || "DFG Music Lessons", {
      body: notice.body || "You have a new notice.",
      tag: notice.tag,
      icon: "/icons/app-icon-192.png",
      data: { path: notice.path || "/dashboard" },
    }),
  );
});

// Focus an open tab of the site and take it to the notice's page, or open a new one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.path || "/dashboard", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const tab = tabs.find((client) => new URL(client.url).origin === self.location.origin);
      if (tab) {
        await tab.focus();
        return tab.navigate(url).catch(() => self.clients.openWindow(url));
      }
      return self.clients.openWindow(url);
    })(),
  );
});
