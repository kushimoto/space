// Spaces PWA Service Worker（最小構成）
// 方針: SSR/認証があるアプリなのでネットワーク優先。静的アセットのみプリキャッシュし、
//       オフライン時はキャッシュにフォールバックする。
const CACHE = "spaces-v1";
const ASSETS = [
  "/favicon.svg",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS).catch(() => {})));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  // ネットワーク優先。失敗時のみキャッシュを返す（オフライン用フォールバック）。
  event.respondWith(fetch(req).catch(() => caches.match(req)));
});

// Web Push 受信 → 通知を表示
self.addEventListener("push", (event) => {
  let payload = { title: "Spaces", body: "新しい通知があります", url: "/spaces" };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch (e) {
    if (event.data) payload.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: payload.tag || undefined,
      data: { url: payload.url || "/spaces" },
    })
  );
});

// 通知クリック → 該当URLを開く（既存タブがあればフォーカス）
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/spaces";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ("focus" in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })
  );
});
