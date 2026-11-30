// Colectas en vivo · etapa 1: solapas Colectas / Choferes / Tiendas sobre la
// misma respuesta, búsqueda, totales, vista en la URL, detalle consolidado de
// tienda y corrección guiada. Datos con la forma del caso real Kalydon Prueba
// y de una tienda con dos colectas.
import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ColectasEnVivoPage from "./ColectasEnVivoPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
// react-router 7 no carga en el Jest de CRA (declara main ./dist/main.js, que no
// existe, y este Jest no lee "exports"): por eso ningún test del repo monta un
// router. Se reemplaza useSearchParams por uno equivalente sobre la URL de jsdom.
jest.mock("react-router-dom", () => {
  const R = require("react");
  return {
    useSearchParams: () => {
      const [p, setP] = R.useState(() => new URLSearchParams((globalThis as any).location.search));
      const set = (next: any) => setP((prev: URLSearchParams) => {
        const n = typeof next === "function" ? next(prev) : new URLSearchParams(next);
        (globalThis as any).history.replaceState({}, "", `?${n.toString()}`);
        return n;
      });
      return [p, set];
    },
  };
}, { virtual: true });
const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const auth = (profile: string) => ({
  token: "tok", isAuthenticated: true, adminProfile: profile, capabilities: { profile }, capabilitiesLoading: false,
  // Lo que hoy da cada perfil, traducido a permisos (puente del servidor).
  permissions: profile === "PICKER" ? ["colectas.recibir"] : ["colectas.ver", "colectas.recibir", "colectas.conciliar"],
} as unknown as ReturnType<typeof useAuth>);

const ctl = (over: Record<string, unknown> = {}) => ({ declaracion: "CORRECTA", conciliacion: "CORRECTA", conciliacion_fase: "APROBADA", recepcion: "PENDIENTE", recepcion_fase: "SIN_RECEPCION", con_diferencia: false, cerrada: false, finalizada: false, cierre: "ABIERTA", ...over });
const stop = (over: Record<string, unknown>) => ({
  sequence: 1, declared_at: "2026-11-16T16:28:38Z", declared_by_driver_id: 365, declared_source: "MOBILE", declarado_chofer: null, declaracion_corregida: false,
  reconciliation_status: "PENDIENTE", reconciliation_amount: null, reception_status: "PENDIENTE", received_count: 0,
  current_total_tienda: 0, sin_atribuir_tienda: 0, recibidos_tienda: 0, conciliado: null, conciliado_tienda: 0, remanente_tienda: 0, controles: ctl(), ...over,
});
const route = (over: Record<string, unknown>, stops: any[]) => ({
  status: "COMPLETED", scheduled_date: "2026-11-16", driver_username: null, template_id: 12, notes: null, departure_time: "13:50:00",
  driver_confirmation: "ACCEPTED", stops, stops_total: stops.length, stops_pending: 0, total_declared: stops.reduce((n, s) => n + (s.declared_count ?? 0), 0),
  last_declared_at: null, declaration_status: "INFORMADO", ...over,
});
const KALYDON_STOP = stop({
  route_id: 662, stop_id: 1525, store_id: 114, store_name: "KALYDON", declared_count: 248, declarado_chofer: 248,
  reconciliation_status: "APROBADA", reconciliation_amount: 248, current_total_tienda: 252, recibidos_tienda: 250, sin_atribuir_tienda: 250,
  conciliado: 248, conciliado_tienda: 248, remanente_tienda: 4,
});
const KALYDON = route({ route_id: 662, driver_id: 365, driver_name: "Fabián Alemanno", template_name: "kalydon prueba" }, [KALYDON_STOP]);
const DOBLE_A = route({ route_id: 701, driver_id: 1, driver_name: "Juan Pérez", template_name: "Doble mañana" }, [
  stop({ route_id: 701, stop_id: 9001, store_id: 500, store_name: "TIENDA DOBLE", declared_count: 30, declared_source: "WEB", declarado_chofer: 28, declaracion_corregida: true,
    reconciliation_status: "APROBADA", reconciliation_amount: 30, received_count: 32, current_total_tienda: 55, recibidos_tienda: 50, sin_atribuir_tienda: 2,
    conciliado: 30, conciliado_tienda: 50, remanente_tienda: 5, controles: ctl({ recepcion_fase: "EXCEDE", con_diferencia: true }) }),
]);
const DOBLE_B = route({ route_id: 702, driver_id: 2, driver_name: "Pedro Gómez", template_name: "Doble tarde" }, [
  stop({ route_id: 702, stop_id: 9002, store_id: 500, store_name: "TIENDA DOBLE", declared_count: 20, reconciliation_status: "APROBADA", reconciliation_amount: 20, received_count: 16,
    current_total_tienda: 55, recibidos_tienda: 50, sin_atribuir_tienda: 2, conciliado: 20, conciliado_tienda: 50, remanente_tienda: 5,
    controles: ctl({ recepcion: "DIFERENCIA", recepcion_fase: "CERRADA_CON_DIFERENCIA", con_diferencia: true, finalizada: true, cierre: "CERRADA_CON_DIFERENCIAS" }) }),
]);
const ROUTES = [KALYDON, DOBLE_A, DOBLE_B];
const PREVIEW = { elegibles: [], yaAprobadas: [], diferenciasPendientes: [], sinDeclaracion: [], depositosExcluidos: [], ambiguosExcluidos: [], grupos: [] };
const STORE_DAY = (storeId: number) => storeId === 114
  ? { store_id: 114, store_name: "KALYDON", fecha: "2026-11-16", current_total: 252, recibidos_tienda: 250, sin_atribuir_tienda: 250, conciliado_tienda: 248, remanente: 4, routes: [KALYDON],
      timeline: [{ control: "CONCILIACION", route_stop_id: 1525, at: "2026-11-16T16:29:12Z", decision: "APROBADA", valor: 248, anterior: null, observado: 248, ajuste: null, causa: null, origen: null, observacion: null, actor: "admin", n: 1 },
                 { control: "DECLARACION", route_stop_id: 1525, at: "2026-11-16T16:28:38Z", decision: "DECLARADA", valor: 248, anterior: null, observado: null, ajuste: null, causa: null, origen: "MOBILE", observacion: null, actor: "fabichofer", n: 1 }] }
  : { store_id: 500, store_name: "TIENDA DOBLE", fecha: "2026-11-16", current_total: 55, recibidos_tienda: 50, sin_atribuir_tienda: 2, conciliado_tienda: 50, remanente: 5, routes: [DOBLE_A, DOBLE_B], timeline: [] };

const json = (body: any, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body } as any);
let corregirBody: any = null;
let aprobarBody: any = null;
const DECL_248 = [{ declared_count: 248, previous_count: null, ajuste: null, source: "MOBILE", motivo: null, actor: "fabichofer", declared_at: "2026-11-16T16:28:38Z", user_name: null }];
let declHistory: any[] = DECL_248;
let recon: any = { current_disponible: 252 };
let storeDay: (id: number) => any = STORE_DAY;
beforeEach(() => {
  corregirBody = null; aprobarBody = null; declHistory = DECL_248; recon = { current_disponible: 252 }; storeDay = STORE_DAY;
  mockUseAuth.mockReturnValue(auth("COORDINADOR"));
  mockAuthFetch.mockImplementation(((path: string, init?: any) => {
    if (path.startsWith("/v2/routes/en-vivo/tiendas/")) return json({ ok: true, tienda: storeDay(Number(path.split("/")[5].split("?")[0])) });
    if (path.startsWith("/v2/routes/en-vivo")) return json({ ok: true, routes: ROUTES });
    if (path === "/v2/routes/conciliacion/preview") return json({ ok: true, preview: PREVIEW });
    if (path.endsWith("/declaraciones")) return json({ ok: true, history: declHistory });
    if (path.endsWith("/conciliacion")) return json({ ok: true, reconciliation: recon });
    if (path.endsWith("/conciliacion/aprobar")) { aprobarBody = JSON.parse(init.body); return json({ ok: true, reconciliation: {} }); }
    if (path.endsWith("/declaracion/corregir")) { corregirBody = JSON.parse(init.body); return json({ ok: true, pasos: [{}, {}, {}] }); }
    if (path.endsWith("/recepcion")) return json({ ok: true, reception: null });
    return json({ ok: true });
  }) as any);
});

const renderAt = (url = "/colectas/en-vivo") => { window.history.replaceState({}, "", url); return render(<ColectasEnVivoPage />); };

test("tres solapas sobre la misma carga: Colectas (por defecto), Choferes y Tiendas, con sus cantidades", async () => {
  renderAt();
  expect(await screen.findByText("kalydon prueba")).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /Colectas · 3/ })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("tab", { name: /Choferes · 3/ })).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /Tiendas · 2/ })).toBeInTheDocument();
  expect(mockAuthFetch.mock.calls.filter((c) => String(c[0]).startsWith("/v2/routes/en-vivo?")).length).toBe(1);

  fireEvent.click(screen.getByRole("tab", { name: /Choferes/ }));
  expect(await screen.findByText("Fabián Alemanno")).toBeInTheDocument();
  expect(mockAuthFetch.mock.calls.filter((c) => String(c[0]).startsWith("/v2/routes/en-vivo?")).length).toBe(1);
});

test("totales del día: Current de la tienda una sola vez (252 + 55, no 252 + 110) y remanente por cantidad", async () => {
  renderAt();
  const bar = await screen.findByLabelText("Totales del día");
  await waitFor(() => expect(within(bar).getByText("307")).toBeInTheDocument());
  expect(within(bar).getByLabelText("Remanente (por cantidad)")).toHaveTextContent("Remanente (por cantidad) 9");
});

test("vista Tiendas: Kalydon con remanente 4 y Tienda Doble con Current 55 y dos diferencias que no se compensan", async () => {
  renderAt("/colectas/en-vivo?vista=tiendas");
  const kal = await screen.findByLabelText("Tienda KALYDON");
  expect(within(kal).getByText("252")).toBeInTheDocument();
  expect(within(kal).getByText("remanente 4")).toBeInTheDocument();
  const doble = screen.getByLabelText("Tienda TIENDA DOBLE");
  expect(within(doble).getByText("55")).toBeInTheDocument();
  expect(within(doble).queryByText("110")).toBeNull();
  expect(within(doble).getByText("⚠ 2 con diferencia")).toBeInTheDocument();
});

test("búsqueda y filtro: «kalydon» deja solo esa colecta; «Con diferencias» deja las de Tienda Doble", async () => {
  renderAt();
  await screen.findByText("kalydon prueba");
  fireEvent.change(screen.getByPlaceholderText("Tienda, chofer o colecta"), { target: { value: "kalydon" } });
  await waitFor(() => expect(screen.queryByText("Doble mañana")).toBeNull());
  expect(screen.getByText("kalydon prueba")).toBeInTheDocument();
  fireEvent.change(screen.getByPlaceholderText("Tienda, chofer o colecta"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Con diferencias" }));
  await waitFor(() => expect(screen.queryByText("kalydon prueba")).toBeNull());
  expect(screen.getByText("Doble mañana")).toBeInTheDocument();
  expect(screen.getByText("Doble tarde")).toBeInTheDocument();
});

test("la URL abre directo el detalle de tienda; Tienda Doble muestra una tarjeta por colecta y la corrección del chofer", async () => {
  renderAt("/colectas/en-vivo?vista=tiendas&tienda=500");
  expect(await screen.findByLabelText("Colecta 701")).toBeInTheDocument();
  expect(screen.getByLabelText("Colecta 702")).toBeInTheDocument();
  expect(mockAuthFetch).toHaveBeenCalledWith(expect.stringMatching(/^\/v2\/routes\/en-vivo\/tiendas\/500\?date=/), expect.anything());
  expect(within(screen.getByLabelText("Colecta 701")).getByText("chofer declaró 28")).toBeInTheDocument();
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText(/no fusiona colectas ni compensa diferencias/)).toBeInTheDocument();
  expect(within(dialog).getByText(/55 en Current − 50 conciliados/)).toBeInTheDocument();
});

test("Kalydon: corregir con la conciliación aprobada exige motivo y anular; los pasos viajan explícitos", async () => {
  renderAt("/colectas/en-vivo?vista=tiendas&tienda=114");
  const card = await screen.findByLabelText("Colecta 662");
  fireEvent.click(within(card).getByRole("button", { name: "Corregir declaración" }));
  const confirm = await screen.findByRole("button", { name: "Confirmar corrección" });
  expect(screen.getByLabelText("Declaró el chofer")).toHaveTextContent("248");
  fireEvent.change(screen.getByLabelText("Cantidad correcta"), { target: { value: "250" } });
  fireEvent.change(screen.getByPlaceholderText("Motivo de la corrección (obligatorio)"), { target: { value: "recuento en depósito" } });
  expect(confirm).toBeDisabled(); // falta anular: la conciliación está aprobada
  fireEvent.click(screen.getByLabelText(/Anular la conciliación con este motivo/));
  await waitFor(() => expect(screen.getByLabelText(/Volver a aprobarla/)).not.toBeDisabled());
  fireEvent.click(screen.getByLabelText(/Volver a aprobarla/));
  expect(screen.getByLabelText("Pasos que se van a registrar")).toHaveTextContent("Anular la conciliación aprobada (248)");
  expect(confirm).not.toBeDisabled();
  fireEvent.click(confirm);
  await waitFor(() => expect(corregirBody).not.toBeNull());
  expect(corregirBody).toEqual({ count: 250, expected_count: 248, motivo: "recuento en depósito", anular_conciliacion: true, reabrir_recepcion: false, reaprobar: true });
});

test("sin perfil de coordinación no se ofrece corregir", async () => {
  mockUseAuth.mockReturnValue(auth("PICKER"));
  renderAt("/colectas/en-vivo?vista=tiendas&tienda=114");
  const card = await screen.findByLabelText("Colecta 662");
  expect(within(card).queryByRole("button", { name: "Corregir declaración" })).toBeNull();
});

/* ---------------- Consolidación: ajuste, revalidación y remanente ---------------- */

const RECON_BASE = {
  route_stop_id: 9001, store_id: 500, fecha: "2026-11-16", reconciled_at: null, reconciled_by: null, saldo_previo: 0, history: [],
};

test("antes de aprobar: «quedan 8 para otras colectas» (no es un error) y la aprobación manda lo que vio el coordinador", async () => {
  jest.spyOn(window, "confirm").mockReturnValue(true);
  recon = { ...RECON_BASE, declared_count: 252, reconciliation_status: "PENDIENTE", reconciliation_amount: null, current_total: 260, current_disponible: 260, queda_para_otras: 8 };
  renderAt("/colectas/en-vivo?vista=tiendas&tienda=500");
  const card = await screen.findByLabelText("Colecta 701");
  fireEvent.click(within(card).getByRole("button", { name: "Ver controles" }));
  const aviso = await screen.findByLabelText("Remanente si se aprueba");
  expect(aviso).toHaveTextContent("quedan 8 envío/s de Current disponibles para otras colectas de la tienda. No es un error");
  fireEvent.click(screen.getByRole("button", { name: "Aprobar 252" }));
  await waitFor(() => expect(aprobarBody).toEqual({ expected_declared: 252 }));
  expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("Quedan 8 de Current para otras colectas"));
  (window.confirm as jest.Mock).mockRestore();
});

test("si no alcanza el disponible, se avisa antes de intentar aprobar", async () => {
  recon = { ...RECON_BASE, declared_count: 9, reconciliation_status: "PENDIENTE", reconciliation_amount: null, current_total: 260, current_disponible: 8, queda_para_otras: -1 };
  renderAt("/colectas/en-vivo?vista=tiendas&tienda=500");
  fireEvent.click(within(await screen.findByLabelText("Colecta 701")).getByRole("button", { name: "Ver controles" }));
  expect(await screen.findByLabelText("Remanente si se aprueba")).toHaveTextContent("No alcanza: lo declarado supera el disponible en 1");
});

test("conciliación anulada por ajuste: «A revalidar» y en el historial «Reemplazada por ajuste» (sin tocar lo persistido)", async () => {
  recon = {
    ...RECON_BASE, declared_count: 252, reconciliation_status: "ANULADA", reconciliation_amount: null, current_total: 252, current_disponible: 252, queda_para_otras: 0,
    history: [
      { decision: "ANULADA", causa: "AJUSTE_DECLARACION", cantidad_aprobada: null, observacion: "Corrección de declaración 248 → 252: 4 nuevos", actor: "nahuel", created_at: "2026-11-16T17:10:00Z" },
      { decision: "APROBADA", causa: null, cantidad_aprobada: 248, observacion: null, actor: "coord", created_at: "2026-11-16T15:51:00Z" },
    ],
  };
  declHistory = [
    { declared_count: 252, previous_count: 248, ajuste: 4, source: "WEB", motivo: "4 nuevos", actor: "nahuel", declared_at: "2026-11-16T17:10:00Z", user_name: "Nahuel" },
    ...DECL_248,
  ];
  renderAt("/colectas/en-vivo?vista=tiendas&tienda=500");
  fireEvent.click(within(await screen.findByLabelText("Colecta 701")).getByRole("button", { name: "Ver controles" }));
  expect(await screen.findByText("A revalidar")).toBeInTheDocument();
  expect(screen.getByText("Reemplazada por ajuste")).toBeInTheDocument();
  expect(screen.getByText("Aprobada")).toBeInTheDocument(); // la validación original sigue a la vista
  // Ajuste respecto del valor anterior, con autor y motivo, en el historial de declaraciones.
  expect((await screen.findAllByText("+4")).length).toBeGreaterThan(0);
  expect(screen.getAllByText("sobre 248").length).toBeGreaterThan(0);
});

test("línea de tiempo de la tienda: «Ajuste +4» y «Reemplazada por ajuste»; remanente tomado del backend", async () => {
  storeDay = (id) => ({
    ...STORE_DAY(id), remanente: 7, conciliado_tienda: 245, // valores del backend: la Web no recalcula
    timeline: [
      { control: "CONCILIACION", route_stop_id: 1525, at: "2026-11-16T17:10:00Z", decision: "ANULADA", valor: null, anterior: null, observado: null, ajuste: null, causa: "AJUSTE_DECLARACION", origen: null, observacion: "Corrección de declaración 248 → 252", actor: "nahuel", n: 1 },
      { control: "DECLARACION", route_stop_id: 1525, at: "2026-11-16T17:10:00Z", decision: "CORREGIDA", valor: 252, anterior: 248, observado: null, ajuste: 4, causa: null, origen: "WEB", observacion: "4 nuevos", actor: "Nahuel", n: 1 },
    ],
  });
  renderAt("/colectas/en-vivo?vista=tiendas&tienda=114");
  await screen.findByLabelText("Colecta 662");
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText(/Reemplazada por ajuste/)).toBeInTheDocument();
  expect(within(dialog).getByText(/Ajuste \+4/)).toBeInTheDocument();
  expect(within(dialog).getByText(/245 conciliados/)).toBeInTheDocument();
  expect(within(dialog).getByTitle("Current − conciliado. No identifica cuáles envíos son.")).toHaveTextContent("7");
});

test("modal de corrección: muestra el ajuste respecto del valor vigente mientras se escribe", async () => {
  renderAt("/colectas/en-vivo?vista=tiendas&tienda=114");
  fireEvent.click(within(await screen.findByLabelText("Colecta 662")).getByRole("button", { name: "Corregir declaración" }));
  fireEvent.change(await screen.findByLabelText("Cantidad correcta"), { target: { value: "252" } });
  expect(screen.getByLabelText("Ajuste")).toHaveTextContent("Ajuste +4 sobre 248: la declaración vigente pasa a 252");
});
