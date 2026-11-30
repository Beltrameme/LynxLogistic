import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Outlet } from "react-router-dom";

import AdminSidebar from "../components/layout/AdminSidebar";
import AdminTopbar, {
  AdminNotification,
} from "../components/layout/AdminTopbar";
import MobileWebNotice from "../components/layout/MobileWebNotice";
import NotificationPermissionNotice from "../components/notifications/NotificationPermissionNotice";
import ReportDetailModal from "../components/liquidaciones/ReportDetailModal";

import { useAuth } from "../context/AuthContext";
import { useIsMobileViewport } from "../hooks/useIsMobileViewport";
import { registerAdminWebPush } from "../lib/webPush";
import { FullBleedProvider } from "./fullBleedPage";

const API_URL = process.env.REACT_APP_BASE_URL || "http://localhost:5000";

// `fullBleed` lo pide una pantalla puntual con useFullBleedPage() (hoy, solo
// Mensajería) para ocupar todo el viewport sin el padding ni el alto libre
// de las demás. Sin eso, el layout queda exactamente como estaba: la página
// puede crecer más que el viewport y scrollea entera (minHeight, no height).
const shellStyle = (fullBleed: boolean): React.CSSProperties => ({
  minHeight: "100vh",
  height: fullBleed ? "100vh" : undefined,
  overflow: fullBleed ? "hidden" : undefined,
  background: "var(--background)",
  color: "var(--text-primary)",
  display: "flex",
});

const contentShellStyle = (fullBleed: boolean): React.CSSProperties => ({
  flex: 1,
  minWidth: 0,
  minHeight: fullBleed ? 0 : undefined,
  overflow: fullBleed ? "hidden" : undefined,
  display: "flex",
  flexDirection: "column",
});

const mainStyle = (fullBleed: boolean): React.CSSProperties => (fullBleed
  ? { flex: 1, minHeight: 0, overflow: "hidden", padding: 0, display: "flex", flexDirection: "column" }
  : { flex: 1, padding: "var(--page-padding)" });

const innerContentStyle = (fullBleed: boolean): React.CSSProperties => (fullBleed
  ? { width: "100%", flex: 1, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }
  : { width: "100%" });

function normalizeApiNotification(item: any): AdminNotification {
  return {
    id: String(item.id ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`),
    title: item.title || "Lynx",
    body: item.body || item.message || "Nueva notificación",
    data: item.data || {},
    receivedAt:
      item.created_at ||
      item.createdAt ||
      item.received_at ||
      item.receivedAt ||
      new Date().toISOString(),
    read: Boolean(item.read || item.seen || item.is_read),
  };
}

function normalizePushPayload(payload: any): AdminNotification {
  const notification =
    payload?.notification || payload?.message || payload || {};

  return {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    title: notification.title || "Lynx",
    body: notification.body || "Nueva notificación",
    data: notification.data || {},
    receivedAt: notification.receivedAt || new Date().toISOString(),
    read: false,
  };
}

// La campana se vuelve a consultar cada 45 s: si llega la misma lista (mismos
// ids, mismo leído), no se toca el estado. Cada cambio re-renderiza todo el
// layout, también un modal abierto: «Aprobar con cambios» (ReportDetailModal
// → OverrideEditModal) volvía a cargar el formulario y se perdía lo editado.
function mismaLista(a: AdminNotification[], b: AdminNotification[]) {
  return a.length === b.length && a.every((n, i) => n.id === b[i].id && n.read === b[i].read);
}

const AdminLayout = () => {
  const [collapsed, setCollapsed] = useState<boolean>(false);
  const [fullBleed, setFullBleed] = useState(false);
  const [notifications, setNotifications] = useState<AdminNotification[]>([]);
  // Reporte abierto al clickear una notificación de Reporte Operativo (ver
  // informe "Sprint Operativo", Parte 4).
  const [openReportId, setOpenReportId] = useState<string | number | null>(null);

  const { token, userId, permissionsError, retryPermissions } = useAuth();
  const isMobile = useIsMobileViewport();

  const unreadNotificationsCount = useMemo(
    () => notifications.filter((notification) => !notification.read).length,
    [notifications],
  );

  const handleToggleSidebar = useCallback(() => {
    setCollapsed((prev) => !prev);
  }, []);

  const fetchNotifications = useCallback(async () => {
    if (!token) return;

    try {
      const response = await fetch(`${API_URL}/v2/notifications/my`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        console.error(
          "[Lynx Notifications] Error cargando notificaciones",
          response.status,
        );
        return;
      }

      const data = await response.json();

      const rawNotifications = Array.isArray(data)
        ? data
        : data.notifications || data.data || [];

      const normalizedNotifications = rawNotifications
        .map(normalizeApiNotification)
        .slice(0, 50);

      setNotifications((prev) => (mismaLista(prev, normalizedNotifications) ? prev : normalizedNotifications));
    } catch (error) {
      console.error("[Lynx Notifications] Error cargando notificaciones", error);
    }
  }, [token]);

  const addNotification = useCallback((notification: AdminNotification) => {
    setNotifications((prev) => {
      const exists = prev.some((item) => item.id === notification.id);

      if (exists) return prev;

      return [notification, ...prev].slice(0, 50);
    });
  }, []);

  const markNotificationAsRead = useCallback(
    async (notificationId: string) => {
      setNotifications((prev) =>
        prev.map((notification) =>
          notification.id === notificationId
            ? { ...notification, read: true }
            : notification,
        ),
      );

      if (!token) return;

      try {
        const response = await fetch(`${API_URL}/v2/notifications/seen`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ids: [notificationId],
          }),
        });

        if (!response.ok) {
          fetchNotifications();
        }
      } catch (error) {
        console.error(
          "[Lynx Notifications] Error marcando notificación como leída",
          error,
        );
        fetchNotifications();
      }
    },
    [fetchNotifications, token],
  );

  const markNotificationsAsRead = useCallback(async () => {
    const unreadIds = notifications
      .filter((notification) => !notification.read)
      .map((notification) => notification.id);

    if (!unreadIds.length) return;

    setNotifications((prev) =>
      prev.map((notification) => ({
        ...notification,
        read: true,
      })),
    );

    if (!token) return;

    try {
      const response = await fetch(`${API_URL}/v2/notifications/seen`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ids: unreadIds,
        }),
      });

      if (!response.ok) {
        fetchNotifications();
      }
    } catch (error) {
      console.error(
        "[Lynx Notifications] Error marcando notificaciones como leídas",
        error,
      );
      fetchNotifications();
    }
  }, [fetchNotifications, notifications, token]);

  const markAllNotificationsAsRead = useCallback(async () => {
    setNotifications((prev) =>
      prev.map((notification) => ({
        ...notification,
        read: true,
      })),
    );

    if (!token) return;

    try {
      const response = await fetch(`${API_URL}/v2/notifications/seen`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      });

      if (!response.ok) {
        fetchNotifications();
      }
    } catch (error) {
      console.error(
        "[Lynx Notifications] Error marcando todas como leídas",
        error,
      );
      fetchNotifications();
    }
  }, [fetchNotifications, token]);

  const handleNotificationClick = useCallback((notification: AdminNotification) => {
    const reportId = notification.data?.reportId as string | number | undefined;
    if (reportId !== undefined && reportId !== null) setOpenReportId(reportId);
  }, []);

  useEffect(() => {
    fetchNotifications();
  }, [fetchNotifications]);

  // La campana se vuelve a consultar sola mientras la pestaña está a la
  // vista: el web push no llega en todos los navegadores y, sin esto, un
  // Turbo nuevo o escalado solo aparecía al recargar la página.
  useEffect(() => {
    const t = window.setInterval(() => { if (document.visibilityState === "visible") fetchNotifications(); }, 45_000);
    const onVisible = () => { if (document.visibilityState === "visible") fetchNotifications(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearInterval(t); document.removeEventListener("visibilitychange", onVisible); };
  }, [fetchNotifications]);

  useEffect(() => {
    registerAdminWebPush({ token, userId }).catch((error) => {
      console.error("[Lynx Push] Error inicializando web push", error);
    });
  }, [token, userId]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    const handleServiceWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type !== "LYNX_PUSH_RECEIVED") return;

      console.log(
        "[Lynx Push] Notificación recibida en web app",
        event.data.payload,
      );

      addNotification(normalizePushPayload(event.data.payload));
    };

    navigator.serviceWorker.addEventListener(
      "message",
      handleServiceWorkerMessage,
    );

    return () => {
      navigator.serviceWorker.removeEventListener(
        "message",
        handleServiceWorkerMessage,
      );
    };
  }, [addNotification]);

  if (isMobile) {
    return <MobileWebNotice />;
  }

  return (
    <div style={shellStyle(fullBleed)}>
      <AdminSidebar collapsed={collapsed} onToggle={handleToggleSidebar} />

      <div style={contentShellStyle(fullBleed)}>
        <AdminTopbar
          notifications={notifications}
          unreadNotificationsCount={unreadNotificationsCount}
          onMarkNotificationAsRead={markNotificationAsRead}
          onMarkNotificationsAsRead={markNotificationsAsRead}
          onClearNotifications={markAllNotificationsAsRead}
          onNotificationClick={handleNotificationClick}
        />

        <NotificationPermissionNotice />

        <main style={mainStyle(fullBleed)}>
          <div style={innerContentStyle(fullBleed)}>
            {permissionsError ? (
              <div role="alert" style={{ border: "1px solid var(--danger)", color: "var(--danger)", borderRadius: "12px", padding: "10px 14px", marginBottom: "12px", display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" }}>
                <span>No se pudieron cargar tus permisos: el menú y algunas pantallas pueden faltar.</span>
                <button type="button" onClick={() => retryPermissions?.()} style={{ font: "inherit", cursor: "pointer", border: "1px solid var(--danger)", background: "transparent", color: "var(--danger)", borderRadius: "8px", padding: "4px 10px" }}>Reintentar</button>
              </div>
            ) : null}
            <FullBleedProvider value={setFullBleed}>
              <Outlet />
            </FullBleedProvider>
          </div>
        </main>
      </div>

      <ReportDetailModal
        open={openReportId !== null}
        reportId={openReportId}
        token={token}
        onClose={() => setOpenReportId(null)}
        onResolved={fetchNotifications}
      />
    </div>
  );
};

export default AdminLayout;