// casm web's service worker: shows the notifications casm web sends with Web Push and opens the
// window on the thread when one is tapped. It has no fetch handler, so pages are never served
// from a cache.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  // A tag names the thread: a newer notice replaces the thread's earlier one and still alerts.
  const tag = typeof data.tag === "string" ? data.tag : undefined;
  event.waitUntil(
    self.registration.showNotification(typeof data.title === "string" ? data.title : "casm", {
      body: typeof data.body === "string" ? data.body : "",
      tag,
      renotify: tag !== undefined,
      icon: "/apple-touch-icon.png",
      data: { url: typeof data.url === "string" ? data.url : "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let url = new URL("/", self.location.origin);
  try {
    const target = new URL(event.notification.data?.url ?? "/", self.location.origin);
    if (target.origin === self.location.origin) url = target;
  } catch {
    // Keep the window's start page.
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
      for (const client of windows) {
        if (!("focus" in client)) continue;
        const focused = await client.focus();
        if (focused && "navigate" in focused) await focused.navigate(url.href).catch(() => {});
        return;
      }
      await self.clients.openWindow(url.href);
    }),
  );
});
