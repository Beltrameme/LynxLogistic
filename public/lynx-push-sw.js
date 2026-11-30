self.addEventListener("install", (event) => {
  console.log("[Lynx SW] instalado");
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  console.log("[Lynx SW] activo");
  event.waitUntil(self.clients.claim());
});

const parsePushPayload = (event) => {
  if (!event.data) return {};

  try {
    return event.data.json();
  } catch (jsonError) {
    try {
      const text = event.data.text();

      console.warn("[Lynx SW] payload no era JSON, usando texto plano", text);

      return {
        title: "Lynx",
        body: text || "Nueva notificación",
        data: {
          source: "plain-text-push",
        },
      };
    } catch (textError) {
      console.error("[Lynx SW] error parseando payload", {
        jsonError,
        textError,
      });

      return {};
    }
  }
};

self.addEventListener("push", (event) => {
  console.log("[Lynx SW] push recibido", event);

  const payload = parsePushPayload(event);
  const notification = payload.notification || payload.message || payload || {};

  const title = notification.title || "Lynx";
  const body = notification.body || "Nueva notificación";
  const data = notification.data || {};

  const normalizedNotification = {
    title,
    body,
    data,
    receivedAt: new Date().toISOString(),
  };

  event.waitUntil(
    (async () => {
      const clientsList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      clientsList.forEach((client) => {
        client.postMessage({
          type: "LYNX_PUSH_RECEIVED",
          payload: normalizedNotification,
        });
      });

      await self.registration.showNotification(title, {
        body,
        data,
        icon: "/logo192.png",
        badge: "/logo192.png",
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientsList) => {
        if (clientsList.length > 0) {
          return clientsList[0].focus();
        }

        return self.clients.openWindow("/admin");
      })
  );
});