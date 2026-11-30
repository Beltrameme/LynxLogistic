// La campana del layout se consulta cada 45 s. Si llega la misma lista no
// re-renderiza el layout: un modal abierto (el reporte operativo, con
// «Aprobar con cambios») no se vuelve a armar y no pierde lo editado.
import React from "react";
import { act, render } from "@testing-library/react";
import AdminLayout from "./AdminLayout";

const mockModal = jest.fn();
jest.mock("../components/liquidaciones/ReportDetailModal", () => ({ __esModule: true, default: (props: any) => { mockModal(props); return null; } }));
jest.mock("../components/layout/AdminSidebar", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/layout/AdminTopbar", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/layout/MobileWebNotice", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/notifications/NotificationPermissionNotice", () => ({ __esModule: true, default: () => null }));
const mockAuth: any = { token: "tok", userId: 1 };
jest.mock("../context/AuthContext", () => ({ useAuth: () => mockAuth }));
jest.mock("../hooks/useIsMobileViewport", () => ({ useIsMobileViewport: () => false }));
jest.mock("../lib/webPush", () => ({ registerAdminWebPush: () => Promise.resolve() }));
// react-router-dom v7 no resuelve bajo el jest de este repo (ver
// AdminSidebar.test.tsx): mock virtual, el layout solo usa Outlet.
jest.mock("react-router-dom", () => ({ Outlet: () => null }), { virtual: true });

const notif = (id: number, read = false) => ({ id, title: "Turbo escalado", body: "Tienda Sur", data: {}, created_at: "2026-10-31T15:00:00Z", read });
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

let lista: any[];
const fetchFalso = jest.fn();
beforeEach(() => {
  lista = [notif(2), notif(1, true)];
  fetchFalso.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ notifications: lista }) }));
  (window as any).fetch = fetchFalso;
});
afterEach(() => { delete (window as any).fetch; });

test("la consulta de la campana que trae lo mismo no re-renderiza; una notificación nueva sí", async () => {
  jest.useFakeTimers();
  try {
    render(<AdminLayout />);
    await flush();
    expect(fetchFalso).toHaveBeenCalledTimes(1);
    const renders = mockModal.mock.calls.length;

    // Llega lo mismo, en objetos nuevos.
    lista = [notif(2), notif(1, true)];
    await act(async () => { jest.advanceTimersByTime(45_000); });
    await flush();
    expect(fetchFalso).toHaveBeenCalledTimes(2);
    expect(mockModal.mock.calls.length).toBe(renders);

    lista = [notif(3), notif(2), notif(1, true)];
    await act(async () => { jest.advanceTimersByTime(45_000); });
    await flush();
    expect(fetchFalso).toHaveBeenCalledTimes(3);
    expect(mockModal.mock.calls.length).toBeGreaterThan(renders);
  } finally { jest.useRealTimers(); }
});

test("si no cargaron los permisos, avisa y deja reintentar", async () => {
  const reintentar = jest.fn();
  mockAuth.permissionsError = true;
  mockAuth.retryPermissions = reintentar;
  try {
    const { getByRole } = render(<AdminLayout />);
    await flush();
    expect(getByRole("alert").textContent).toMatch(/No se pudieron cargar tus permisos/);
    getByRole("button", { name: "Reintentar" }).click();
    expect(reintentar).toHaveBeenCalledTimes(1);
  } finally {
    delete mockAuth.permissionsError;
    delete mockAuth.retryPermissions;
  }
});
