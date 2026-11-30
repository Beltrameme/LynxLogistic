// Monitoreo LightData -> Current: alertas, clientes sin tienda (asociar,
// ya asociado, sin nombre, 409), contadores reales de la bandeja, aviso de
// tablas faltantes y error de red. Mismo patrón de mocks que ShelvesPage.test.tsx.
import React from "react";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import LightdataMonitorPage, { alertas, accionCliente, hace, duracion } from "./LightdataMonitorPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
// react-router-dom v7 no resuelve bajo el jest de este repo (ver
// AdminSidebar.test.tsx): mock virtual, la pantalla solo usa useNavigate.
const mockNavigate = jest.fn();
jest.mock("react-router-dom", () => ({ useNavigate: () => mockNavigate }), { virtual: true });

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const NOW = new Date("2026-10-15T15:00:00Z").getTime();
const minAgo = (m: number) => new Date(NOW - m * 60000).toISOString();

const baseStatus = {
  ok: true, scan_import: "on", sync_mode: "on", oauth_wait_seconds: 3600,
  sync_interval_seconds: 300, status_interval_seconds: 300, sync_lookback_days: 3,
  state: { name: "lightdata", mode: "on", since: minAgo(600), last_run_at: minAgo(2), last_result: { seen: 4 } },
  totals: { IMPORTED: 10, STORE_UNMAPPED: 3 }, oldest_pending_at: minAgo(30), stale_pending: 0, recent_errors: 0,
  status_pass: { last_run_at: minAgo(3), last_result: { seen: 10, changed: 2, closed: 1, errors: 0 } },
  imported_24h: { scan: 7, sync: 10 }, open_exceptions: { STORE_UNMAPPED: 1500, LEGACY_NOT_FOUND: 2 },
};

const cliente = (nombre: string, n: number, mapped: number[] = []) => ({
  cliente: nombre, n, first_seen_at: minAgo(60), last_seen_at: minAgo(5), mapped_store_ids: mapped,
});

// Respuestas por ruta; una ruta puede tener una lista (una por llamada).
function respond(map: Record<string, any>) {
  const calls: Record<string, number> = {};
  mockAuthFetch.mockImplementation(async (path: string) => {
    const key = Object.keys(map).find((k) => path.startsWith(k));
    let body = key ? map[key] : { ok: false };
    if (key && Array.isArray(body)) { const i = calls[key] ?? 0; calls[key] = i + 1; body = body[Math.min(i, body.length - 1)]; }
    if (body instanceof Error) throw body;
    const status = body?.__status ?? 200;
    return { ok: status < 400, status, json: async () => body } as any;
  });
}

const authValue = (over: any = {}) => ({ token: "tok", ...over } as any);

describe("reglas de la pantalla", () => {
  test("sin alertas cuando todo corre a tiempo", () => {
    expect(alertas(baseStatus as any, NOW)).toEqual([]);
  });
  test("sincronizador parado, pendiente viejo, errores y fuera de ventana", () => {
    const s = { ...baseStatus, state: { ...baseStatus.state, last_run_at: minAgo(40) }, oldest_pending_at: minAgo(300), recent_errors: 2, stale_pending: 5 };
    const a = alertas(s as any, NOW).join("\n");
    expect(a).toMatch(/sincronizador no corre/);
    expect(a).toMatch(/pendientes desde/);
    expect(a).toMatch(/2 envíos dieron error/);
    expect(a).toMatch(/5 envíos pendientes ya no se reintentan/);
  });
  test("con el sincronizador apagado no alerta por pendientes ni errores viejos", () => {
    const s = { ...baseStatus, sync_mode: "off", oldest_pending_at: minAgo(5000), recent_errors: 3, stale_pending: 9 };
    expect(alertas(s as any, NOW)).toEqual([]);
  });
  test("una espera a Mercado Libre larga no dispara «pendientes»", () => {
    const s = { ...baseStatus, oauth_wait_seconds: 4 * 3600, oldest_pending_at: minAgo(200) };
    expect(alertas(s as any, NOW)).toEqual([]);
  });
  test("copia de estados: nunca corrió o falló entera", () => {
    expect(alertas({ ...baseStatus, status_pass: null } as any, NOW).join()).toMatch(/copia de estados todavía no registró/);
    const fallo = { ...baseStatus, status_pass: { last_run_at: minAgo(1), last_result: { error: "boom" } } };
    expect(alertas(fallo as any, NOW).join()).toMatch(/falló: boom/);
  });
  test("en shadow no exige la copia de estados si el escaneo está apagado", () => {
    const s = { ...baseStatus, scan_import: "off", sync_mode: "shadow", status_pass: null };
    expect(alertas(s as any, NOW)).toEqual([]);
  });
  test("intervalo corto de pruebas: no alarma ni dice «0 min»", () => {
    const s = { ...baseStatus, sync_interval_seconds: 10, status_interval_seconds: 15,
      state: { ...baseStatus.state, last_run_at: minAgo(0.5) }, status_pass: { ...baseStatus.status_pass, last_run_at: minAgo(0.5) } };
    expect(alertas(s as any, NOW)).toEqual([]);
    expect(duracion(10)).toBe("10 s");
    expect(duracion(300)).toBe("5 min");
  });
  test("qué ofrecer por cliente según su mapeo vigente", () => {
    expect(accionCliente(cliente("", 3))).toBe("sin-nombre");
    expect(accionCliente(cliente("A", 1))).toBe("asociar");
    expect(accionCliente(cliente("A", 1, [4]))).toBe("asociado");
    expect(accionCliente(cliente("A", 1, [4, 5]))).toBe("ambiguo");
  });
  test("hace()", () => {
    expect(hace(null, NOW)).toBe("nunca");
    expect(hace(minAgo(5), NOW)).toBe("hace 5 min");
    expect(hace(minAgo(180), NOW)).toBe("hace 3 h");
  });
});

describe("LightdataMonitorPage", () => {
  beforeEach(() => { mockAuthFetch.mockReset(); mockNavigate.mockReset(); });

  test("tablas faltantes: lo dice claro", async () => {
    mockUseAuth.mockReturnValue(authValue());
    const missing = { ok: false, code: "SCHEMA_MISSING", __status: 503 };
    respond({ "/v2/integrations/lightdata/status": missing, "/v2/integrations/lightdata/unmapped-clients": missing, "/v2/stores": { ok: true, stores: [] } });
    render(<LightdataMonitorPage />);
    await waitFor(() => expect(screen.getByText(/faltan sus tablas/)).toBeInTheDocument());
  });

  test("sin red: mensaje en castellano", async () => {
    mockUseAuth.mockReturnValue(authValue());
    respond({ "/v2/integrations/lightdata/status": new TypeError("Failed to fetch"), "/v2/integrations/lightdata/unmapped-clients": { ok: true, clients: [] }, "/v2/stores": { ok: true, stores: [] } });
    render(<LightdataMonitorPage />);
    await waitFor(() => expect(screen.getByText(/Sin conexión con el servidor/)).toBeInTheDocument());
    expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument();
  });

  test("los contadores salen del conteo real, no de la lista", async () => {
    mockUseAuth.mockReturnValue(authValue());
    respond({
      "/v2/integrations/lightdata/status": baseStatus,
      "/v2/integrations/lightdata/unmapped-clients": { ok: true, clients: [cliente("Kiosco Pepe", 1500)] },
      "/v2/stores": { ok: true, stores: [] },
    });
    render(<LightdataMonitorPage />);
    await waitFor(() => expect(screen.getByText(/1\.502 abiertos/)).toBeInTheDocument());
    expect(screen.getByText(/1\.500 envíos/)).toBeInTheDocument();
  });

  test("asociar manda el pedido de Tiendas → Legacy y recarga la lista", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["sistema.monitoreo", "liquidaciones.ajustar"] }));
    respond({
      "/v2/integrations/lightdata/status": baseStatus,
      "/v2/integrations/lightdata/unmapped-clients": [
        { ok: true, clients: [cliente("Kiosco Pepe", 2)] },
        { ok: true, clients: [cliente("Kiosco Pepe", 2, [7])] },
      ],
      "/v2/stores": { ok: true, stores: [{ id: 7, nombre_fantasia: "Pepe SRL" }] },
      "/v1/liquidaciones/config/store-map": { ok: true },
    });
    render(<LightdataMonitorPage />);
    await waitFor(() => expect(screen.getByRole("option", { name: "Pepe SRL" })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Tienda para Kiosco Pepe"), { target: { value: "7" } });
    fireEvent.click(screen.getByText("Asociar"));
    await waitFor(() => expect(screen.getByText(/quedó asociado a Pepe SRL/)).toBeInTheDocument());
    expect(screen.getByText(/últimos 3 días/)).toBeInTheDocument();
    const call = mockAuthFetch.mock.calls.find(([p]) => p === "/v1/liquidaciones/config/store-map")!;
    expect(call[1]).toMatchObject({ method: "POST", json: true });
    expect(JSON.parse(String((call[1] as any).body))).toEqual({ legacyNombreFantasia: "Kiosco Pepe", storeId: 7 });
    // recargó: ahora figura como ya asociado y no ofrece asociar de nuevo
    await waitFor(() => expect(screen.getByText(/ya asociado a Pepe SRL/)).toBeInTheDocument());
    expect(screen.queryByText("Asociar")).not.toBeInTheDocument();
  });

  test("409 (ya asociado): lo explica sin decir «otro Store»", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["sistema.monitoreo", "liquidaciones.ajustar"] }));
    respond({
      "/v2/integrations/lightdata/status": baseStatus,
      "/v2/integrations/lightdata/unmapped-clients": { ok: true, clients: [cliente("Kiosco Pepe", 2)] },
      "/v2/stores": { ok: true, stores: [{ id: 7, nombre_fantasia: "Pepe SRL" }] },
      "/v1/liquidaciones/config/store-map": { ok: false, error: "\"Kiosco Pepe\" ya está mapeado a otro Store", __status: 409 },
    });
    render(<LightdataMonitorPage />);
    await waitFor(() => expect(screen.getByRole("option", { name: "Pepe SRL" })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Tienda para Kiosco Pepe"), { target: { value: "7" } });
    fireEvent.click(screen.getByText("Asociar"));
    await waitFor(() => expect(screen.getByText(/ya estaba asociado a una tienda/)).toBeInTheDocument());
    expect(screen.queryByText(/otro Store/)).not.toBeInTheDocument();
  });

  test("cliente sin nombre: no ofrece asociar, sí ignorar", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["sistema.monitoreo", "liquidaciones.ajustar"] }));
    respond({
      "/v2/integrations/lightdata/status": baseStatus,
      "/v2/integrations/lightdata/unmapped-clients": { ok: true, clients: [cliente("", 4)] },
      "/v2/stores": { ok: true, stores: [{ id: 7, nombre_fantasia: "Pepe SRL" }] },
    });
    render(<LightdataMonitorPage />);
    await waitFor(() => expect(screen.getByText("(sin nombre en LightData)")).toBeInTheDocument());
    expect(screen.queryByText("Asociar")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Ignorar"));
    await waitFor(() => expect(mockAuthFetch.mock.calls.some(([p, o]) => p === "/v2/integrations/lightdata/unmapped-clients" && (o as any)?.method === "PUT")).toBe(true));
    const put = mockAuthFetch.mock.calls.find(([p, o]) => p === "/v2/integrations/lightdata/unmapped-clients" && (o as any)?.method === "PUT")!;
    expect(JSON.parse(String((put[1] as any).body))).toEqual({ cliente: "", status: "IGNORED" });
  });

  test("sin finance_access no ofrece asociar", async () => {
    mockUseAuth.mockReturnValue(authValue());
    respond({
      "/v2/integrations/lightdata/status": baseStatus,
      "/v2/integrations/lightdata/unmapped-clients": { ok: true, clients: [cliente("Kiosco Pepe", 1)] },
      "/v2/stores": { ok: true, stores: [] },
    });
    render(<LightdataMonitorPage />);
    await waitFor(() => expect(screen.getByText("Kiosco Pepe")).toBeInTheDocument());
    expect(screen.queryByText("Asociar")).not.toBeInTheDocument();
    expect(screen.getByText(/acceso a Liquidaciones/)).toBeInTheDocument();
  });

  test("otra pestaña pide solo su motivo y avisa si hay más de los que muestra", async () => {
    mockUseAuth.mockReturnValue(authValue());
    const exc = { id: 1, provider: "lightdata", external_id: "900", reason: "LEGACY_NOT_FOUND", detail: { did: "900" }, attempts: 1, first_seen_at: minAgo(9), last_seen_at: minAgo(9) };
    respond({
      "/v2/integrations/lightdata/status": { ...baseStatus, open_exceptions: { LEGACY_NOT_FOUND: 250 } },
      "/v2/integrations/lightdata/unmapped-clients": { ok: true, clients: [] },
      "/v2/integrations/exceptions": { ok: true, exceptions: [exc] },
      "/v2/stores": { ok: true, stores: [] },
    });
    render(<LightdataMonitorPage />);
    await waitFor(() => expect(screen.getByRole("tab", { name: /No está en LightData/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("tab", { name: /No está en LightData/ }));
    await waitFor(() => expect(screen.getByText(/Etiqueta de LightData n\.º 900/)).toBeInTheDocument());
    expect(mockAuthFetch.mock.calls.some(([p]) => p === "/v2/integrations/exceptions?reason=LEGACY_NOT_FOUND&limit=200")).toBe(true);
    expect(screen.getByText(/Mostrando los 1 más recientes de 250/)).toBeInTheDocument();
  });
});
