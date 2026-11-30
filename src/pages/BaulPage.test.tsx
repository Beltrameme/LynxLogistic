// Baúl del chofer: lista por chofer, rendición de plata con diferencia,
// recepción de un paquete y lo que ve quien no es picker. Mismo patrón de
// mocks que ShelvesPage.test.tsx.
import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import BaulPage, { parseArs } from "./BaulPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({
  useAuth: jest.fn(),
}));
jest.mock("../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

// Lo que hoy da cada perfil, traducido a permisos (puente del servidor).
const PICKER = ["deposito.ver", "deposito.estanterias", "deposito.ubicaciones", "deposito.baul", "deposito.recibir", "deposito.baul_operar", "colectas.recibir"];
const COORD = ["deposito.ver", "deposito.estanterias", "deposito.ubicaciones", "deposito.baul", "deposito.baul_configurar", "colectas.ver", "colectas.recibir", "colectas.conciliar"];

function authValue(overrides: Partial<ReturnType<typeof useAuth>>): ReturnType<typeof useAuth> {
  return {
    token: "tok", user: null, rol: null, username: null, userId: null, firstName: null, lastName: null,
    fullName: null, displayName: null, isAuthenticated: true, capabilities: null, capabilitiesLoading: false, permissions: null,
    adminProfile: null, mustChangePassword: false, login: () => {}, logout: () => {},
    ...overrides,
  };
}

const SUMMARY = {
  ok: true, start_at: "2026-10-22T00:00:00",
  drivers: [{ id: 7, username: "jperez", first_name: "Juan", last_name: "Pérez", cash_count: 2, cash_amount: 15000, transfer_count: 1, transfer_amount: 5000, parcels: 1, items: 0 }],
};
const DETAIL = {
  ok: true, start_at: "2026-10-22T00:00:00",
  driver: { id: 7, username: "jperez", first_name: "Juan", last_name: "Pérez" },
  totals: { cash_count: 2, cash_amount: 15000, transfer_count: 1, transfer_amount: 5000, parcels: 1, items: 0 },
  cash: [
    { rsd_id: 11, delivery_id: 101, route_id: 3, outcome_at: "2026-10-22T13:00:00", tracking: 4100001, lynx_code: null, store: "Tienda A", receiver: "Ana", importe_cobranza: 10000, expected_amount: 10000, declared_method: null },
    { rsd_id: 12, delivery_id: 102, route_id: 3, outcome_at: "2026-10-22T13:10:00", tracking: 4100002, lynx_code: null, store: "Tienda B", receiver: "Beto", importe_cobranza: 5000, expected_amount: 5000, declared_method: null },
    { rsd_id: 13, delivery_id: 103, route_id: 3, outcome_at: "2026-10-22T13:20:00", tracking: 4100003, lynx_code: null, store: "Tienda C", receiver: "Caro", importe_cobranza: 5000, expected_amount: 5000, declared_method: "TRANSFER" },
  ],
  parcels: [{ delivery_id: 201, tracking: 4200001, lynx_code: null, store: "Tienda D", receiver: "Dani", direccion: "Calle 1", route_id: 3, since: "2026-10-22T14:00:00", return_destination: "TIENDA", rsd_id: 21, outcome: "NOT_DELIVERED", declared_closure: "DEVOLUCION", driver_notes: "rechazado" }],
  items: [], movements: [], recent_deliveries: [],
};

type Call = { path: string; method: string; body: any };
function serve(routes: Record<string, any>) {
  const calls: Call[] = [];
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    calls.push({ path, method, body: init.body ? JSON.parse(init.body) : undefined });
    const key = `${method} ${path}`;
    const payload = typeof routes[key] === "function" ? routes[key]() : routes[key];
    return { ok: true, json: async () => payload ?? { ok: true } } as any;
  });
  return calls;
}

describe("BaulPage", () => {
  beforeEach(() => mockAuthFetch.mockReset());

  test("picker: abre al chofer, rinde efectivo con diferencia (con motivo) y una transferencia con lo acreditado", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    const calls = serve({
      "GET /v2/baul": SUMMARY,
      "GET /v2/baul/drivers/7": DETAIL,
      "POST /v2/baul/drivers/7/cash": { ok: true, movements: [], totals: { cash_expected: 10000, cash_received: 9500, difference: -500, transfers: 1, transfer_expected: 5000, transfer_received: 5000, total_difference: -500 } },
    });
    render(<BaulPage />);
    expect(await screen.findByText("Juan Pérez")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Abrir" }));
    await screen.findByRole("heading", { name: "Plata" });

    fireEvent.click(screen.getByLabelText("Rendir 4100001"));
    fireEvent.change(screen.getByLabelText("Recibido 4100001"), { target: { value: "9500" } });
    fireEvent.change(screen.getByLabelText("Motivo 4100001"), { target: { value: "faltan 500" } });
    fireEvent.click(screen.getByLabelText("Rendir 4100003"));
    // la que el chofer declaró como transferencia ya viene así, y sin importe: lo acreditado se escribe
    expect((screen.getByLabelText("Cómo pagó 4100003") as HTMLSelectElement).value).toBe("TRANSFER");
    expect((screen.getByLabelText("Recibido 4100003") as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByLabelText("Recibido 4100003"), { target: { value: "5.000" } });
    expect(screen.getByText(/^diferencia /).textContent).toMatch(/500/);
    expect(screen.getByTestId("baul-cash-sums").textContent).toMatch(/Esperado.*15\.000.*declarado.*recibido.*14\.500/);
    expect(screen.getByText(/no genera deuda/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Registrar rendición (2)" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.path).toBe("/v2/baul/drivers/7/cash");
    expect(post.body.items).toEqual([
      { rsd_id: 11, method: "CASH", received_amount: 9500, notes: "faltan 500" },
      { rsd_id: 13, method: "TRANSFER", received_amount: 5000 },
    ]);
    expect(await screen.findByText(/Rendición registrada: .*1 transferencia acreditada por .*5\.000.*diferencia/)).toBeInTheDocument();
  });

  test("picker: una transferencia sin importe acreditado (vacía o en 0) no se manda; queda pendiente", async () => {
    const calls = await openDriver();
    fireEvent.click(screen.getByLabelText("Rendir 4100003"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar rendición (1)" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Revisá lo recibido en 4100003.*si todavía no entró, no la marques/);
    fireEvent.change(screen.getByLabelText("Recibido 4100003"), { target: { value: "0" } });
    expect(screen.getByText("si no entró, no la marques")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Registrar rendición (1)" }));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    // pasarla a efectivo y volver a transferencia no deja ningún importe puesto
    fireEvent.change(screen.getByLabelText("Cómo pagó 4100003"), { target: { value: "CASH" } });
    fireEvent.change(screen.getByLabelText("Cómo pagó 4100003"), { target: { value: "TRANSFER" } });
    expect((screen.getByLabelText("Recibido 4100003") as HTMLInputElement).value).toBe("");
  });

  test("picker: una diferencia sin motivo no se manda", async () => {
    const calls = await openDriver();
    fireEvent.click(screen.getByLabelText("Rendir 4100001"));
    fireEvent.change(screen.getByLabelText("Recibido 4100001"), { target: { value: "9.500" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar rendición (1)" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Escribí el motivo de la diferencia en 4100001/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    // sin diferencia no hace falta motivo
    fireEvent.change(screen.getByLabelText("Recibido 4100001"), { target: { value: "10.000" } });
    expect(screen.queryByLabelText("Motivo 4100001")).toBeNull();
  });

  test("resumen: debajo de lo esperado, lo declarado y cuántas sin declarar", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    serve({ "GET /v2/baul": { ...SUMMARY, drivers: [{ ...SUMMARY.drivers[0], cash_declared_amount: 9000, cash_undeclared_count: 1, transfer_declared_amount: 5000 }] } });
    render(<BaulPage />);
    const cell = await screen.findByTestId("cash-cell-7");
    expect(cell.textContent).toMatch(/15\.000.*2 envíos.*declaró.*9\.000.*1 sin declarar/);
  });

  test("buscar por etiqueta: dice qué tiene pendiente y abre al chofer con el renglón resaltado", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    const lookup = {
      ok: true, delivery: { id: 101, tracking: 4100001, lynx_code: null, store: "Tienda A", receiver: "Ana", ops_status: "DELIVERED" },
      drivers: [{ id: 7, username: "jperez", first_name: "Juan", last_name: "Pérez" }],
      cash: [{ ...DETAIL.cash[0], driver_id: 7 }], parcels: [], items: [], to_verify: [], other_warehouse: false,
      message: "Pendiente en el Baúl de Juan Pérez: cobranza de $10.000 sin rendir (el chofer no declaró importe).",
    };
    const calls = serve({ "GET /v2/baul": SUMMARY, "GET /v2/baul/drivers/7": DETAIL, "GET /v2/baul/lookup?qr=4100001": lookup });
    render(<BaulPage />);
    await screen.findByText("Juan Pérez");
    const input = document.getElementById("baul-lookup") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "4100001" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText(/cobranza de \$10\.000 sin rendir/)).toBeInTheDocument();
    expect(calls.some((c) => c.path === "/v2/baul/lookup?qr=4100001")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Abrir el Baúl de Juan Pérez" }));
    await screen.findByRole("heading", { name: "Plata" });
    expect(screen.getByTestId("cash-101")).toHaveAttribute("data-focus", "true");
    expect(screen.getByTestId("cash-102")).not.toHaveAttribute("data-focus");
  });

  test("escanear como paquete un entregado con cobranza: avisa y resalta su renglón en Plata", async () => {
    await openDriver(DETAIL, {
      "POST /v2/baul/drivers/7/parcels": { ok: false, error: "Ese envío está entregado: no es un paquete para recibir. Tiene una cobranza para rendir en «Plata».", code: "DELIVERED_NOT_PARCEL", cash: [12], items: [], to_verify: [] },
    });
    const scanInput = document.getElementById("baul-scan") as HTMLInputElement;
    fireEvent.change(scanInput, { target: { value: "4100002" } });
    fireEvent.keyDown(scanInput, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(/4100002: Ese envío está entregado.*Plata/);
    await waitFor(() => expect(screen.getByTestId("cash-102")).toHaveAttribute("data-focus", "true"));
  });

  test("una cobranza que cerró Mercado Libre sin declaración se marca así", async () => {
    const detail = { ...DETAIL, cash: [{ ...DETAIL.cash[0], outcome_by: "mercadolibre", provider_closed: true, declared_amount: null }, DETAIL.cash[1], DETAIL.cash[2]] };
    await openDriver(detail);
    const row = screen.getByTestId("cash-101");
    expect(within(row).getByText("la cerró Mercado Libre")).toBeInTheDocument();
    expect(within(row).getByText("sin declarar (la cerró Mercado Libre)")).toBeInTheDocument();
    expect((screen.getByLabelText("Recibido 4100001") as HTMLInputElement).value).toBe("");
  });

  test("picker: escanea un paquete y ve que va para la tienda", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    const calls = serve({
      "GET /v2/baul": SUMMARY,
      "GET /v2/baul/drivers/7": DETAIL,
      "POST /v2/baul/drivers/7/parcels": { ok: true, delivery: { id: 201, tracking: 4200001, lynx_code: null, store: "Tienda D", receiver: "Dani" }, destination: "TIENDA", shelf: null, alerts: [] },
    });
    render(<BaulPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Abrir" }));
    const row = await screen.findByTestId("parcel-201");
    expect(within(row).getByText("Devolución")).toBeInTheDocument();
    expect(within(row).getByText("«rechazado»")).toBeInTheDocument();

    const scanInput = document.getElementById("baul-scan") as HTMLInputElement;
    fireEvent.change(scanInput, { target: { value: "4200001" } });
    fireEvent.keyDown(scanInput, { key: "Enter" });
    expect(await screen.findByText("PARA LA TIENDA")).toBeInTheDocument();
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toEqual({ qr: "4200001" });
  });

  test("sin perfil picker: consulta, pero no puede registrar", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, db_access: true, profile: "COORDINADOR" }, permissions: COORD }));
    serve({ "GET /v2/baul": SUMMARY, "GET /v2/baul/drivers/7": DETAIL });
    render(<BaulPage />);
    expect(await screen.findByText(/Solo un picker con depósito asignado/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Abrir" }));
    await screen.findByRole("heading", { name: "Plata" });
    expect(screen.getByLabelText("Rendir 4100001")).toBeDisabled();
    expect(screen.getByRole("button", { name: /Registrar rendición/ })).toBeDisabled();
    expect(document.getElementById("baul-scan")).toBeNull();
    // db_access puede cambiar la fecha de inicio
    expect(screen.getByRole("button", { name: "Cambiar" })).toBeInTheDocument();
  });

  test("retornos a verificar: aparte de lo declarado, sin sumar al Baúl; el picker registra que lo trajo", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    const verify = [
      { rsd_id: 31, delivery_id: 301, tracking: 4300001, lynx_code: null, store: "Tienda E", receiver: "Eva", outcome_at: "2026-10-22T15:00:00", reverse_kind: "CAMBIO", reverse_note: "remera talle M", reverse_by: "coord1" },
      { rsd_id: 32, delivery_id: 302, tracking: 4300002, lynx_code: null, store: "Tienda F", receiver: "Fede", outcome_at: "2026-10-22T15:10:00", outcome_by: "mercadolibre", reverse_kind: "OTRO", reverse_note: null, reverse_by: "coord1" },
    ];
    const calls = serve({
      "GET /v2/baul": { ...SUMMARY, drivers: [{ ...SUMMARY.drivers[0], to_verify: 2 }] },
      "GET /v2/baul/drivers/7": { ...DETAIL, to_verify: verify },
      "POST /v2/baul/drivers/7/items": { ok: true, movement: { id: 1 } },
    });
    render(<BaulPage />);
    expect(await screen.findByText("2 a verificar")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Abrir" }));
    expect(await screen.findByText("Retornos a verificar")).toBeInTheDocument();
    expect(screen.getByText(/No cuenta como Baúl/)).toBeInTheDocument();
    expect(screen.getByText("No declaró nada para traer.")).toBeInTheDocument();
    expect(within(screen.getByTestId("verify-302")).getByText(/la cerró Mercado Libre: el chofer no lo declaró/)).toBeInTheDocument();
    expect(within(screen.getByTestId("verify-301")).queryByText(/la cerró/)).toBeNull();
    const buttons = screen.getAllByRole("button", { name: "Lo trajo" });
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(calls.filter((c) => c.method === "POST").length).toBe(1));
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ rsd_id: 31 });
    fireEvent.click(screen.getAllByRole("button", { name: "Lo trajo" })[1]);
    await waitFor(() => expect(calls.filter((c) => c.method === "POST").length).toBe(2));
    expect(calls.filter((c) => c.method === "POST")[1].body).toEqual({ rsd_id: 32, description: "Otro pedido por coordinación" });
  });

  test("sin nada pendiente lo dice", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    serve({ "GET /v2/baul": { ok: true, start_at: null, drivers: [] } });
    render(<BaulPage />);
    expect(await screen.findByText("Ningún chofer tiene nada pendiente en el Baúl.")).toBeInTheDocument();
  });

  test("importes a la argentina: punto de miles, coma decimal; lo ambiguo no se adivina", () => {
    expect(parseArs("1.500")).toBe(1500);
    expect(parseArs("1.234,56")).toBe(1234.56);
    expect(parseArs("1500")).toBe(1500);
    expect(parseArs("1500,5")).toBe(1500.5);
    expect(parseArs(" $ 2.000 ")).toBe(2000);
    expect(parseArs("0")).toBe(0);
    expect(parseArs("")).toBeNull();
    expect(parseArs("   ")).toBeNull();
    expect(parseArs("1500.50")).toBeNaN();
    expect(parseArs("1.5")).toBeNaN();
    expect(parseArs("12,345")).toBeNaN();
    expect(parseArs("-100")).toBeNaN();
    expect(parseArs("abc")).toBeNaN();
  });

  async function openDriver(detail: any = DETAIL, extra: Record<string, any> = {}) {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    const calls = serve({ "GET /v2/baul": SUMMARY, "GET /v2/baul/drivers/7": detail, ...extra });
    render(<BaulPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Abrir" }));
    await screen.findByRole("heading", { name: "Plata" });
    return calls;
  }

  // Auditoría (24-oct): escanear un paquete recarga el detalle y antes eso
  // borraba lo marcado y lo escrito en Plata. Ahora se fusiona por rsd_id.
  test("picker: recibir un paquete recarga el detalle sin borrar lo marcado ni lo escrito en Plata", async () => {
    let gets = 0;
    const after = { ...DETAIL, cash: [DETAIL.cash[0], DETAIL.cash[2], { ...DETAIL.cash[1], rsd_id: 14, delivery_id: 104, tracking: 4100004, expected_amount: 7000, importe_cobranza: 7000 }] };
    await openDriver(DETAIL, {
      "GET /v2/baul/drivers/7": () => (gets++ === 0 ? DETAIL : { ...after, cash: [...after.cash] }),
      "POST /v2/baul/drivers/7/parcels": { ok: true, delivery: { id: 201, tracking: 4200001, lynx_code: null, store: "Tienda D", receiver: "Dani" }, destination: "TIENDA", shelf: null, alerts: [] },
    });
    fireEvent.click(screen.getByLabelText("Rendir 4100001"));
    fireEvent.change(screen.getByLabelText("Recibido 4100001"), { target: { value: "9.500" } });
    fireEvent.click(screen.getByLabelText("Rendir 4100003"));

    const scanInput = document.getElementById("baul-scan") as HTMLInputElement;
    fireEvent.change(scanInput, { target: { value: "4200001" } });
    fireEvent.keyDown(scanInput, { key: "Enter" });
    expect(await screen.findByText("PARA LA TIENDA")).toBeInTheDocument();
    await screen.findByLabelText("Rendir 4100004");

    expect(screen.getByLabelText("Rendir 4100001")).toBeChecked();
    expect((screen.getByLabelText("Recibido 4100001") as HTMLInputElement).value).toBe("9.500");
    expect(screen.getByLabelText("Rendir 4100003")).toBeChecked();
    // la nueva llega sin marcar y vacía (no declaró importe: no se asume la cobranza); la que ya no está, se va
    expect(screen.getByLabelText("Rendir 4100004")).not.toBeChecked();
    expect((screen.getByLabelText("Recibido 4100004") as HTMLInputElement).value).toBe("");
    expect(screen.queryByLabelText("Rendir 4100002")).toBeNull();
  });

  test("picker: lo recibido se manda bien escrito a la argentina", async () => {
    const calls = await openDriver(DETAIL, {
      "POST /v2/baul/drivers/7/cash": { ok: true, movements: [], totals: { cash_expected: 15000, cash_received: 2734.56, difference: -12265.44, transfers: 0 } },
    });
    fireEvent.click(screen.getByLabelText("Rendir 4100001"));
    fireEvent.change(screen.getByLabelText("Recibido 4100001"), { target: { value: "1.500" } });
    fireEvent.change(screen.getByLabelText("Motivo 4100001"), { target: { value: "pagó una parte" } });
    fireEvent.click(screen.getByLabelText("Rendir 4100002"));
    fireEvent.change(screen.getByLabelText("Recibido 4100002"), { target: { value: "1.234,56" } });
    fireEvent.change(screen.getByLabelText("Motivo 4100002"), { target: { value: "  pagó una parte  " } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar rendición (2)" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(calls.find((c) => c.method === "POST")!.body.items).toEqual([
      { rsd_id: 11, method: "CASH", received_amount: 1500, notes: "pagó una parte" },
      { rsd_id: 12, method: "CASH", received_amount: 1234.56, notes: "pagó una parte" },
    ]);
  });

  test("picker: un importe vacío o que no se entiende bloquea la rendición con un mensaje", async () => {
    const calls = await openDriver();
    fireEvent.click(screen.getByLabelText("Rendir 4100001"));
    fireEvent.change(screen.getByLabelText("Recibido 4100001"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar rendición (1)" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Revisá lo recibido en 4100001/);
    fireEvent.change(screen.getByLabelText("Recibido 4100001"), { target: { value: "1500.50" } });
    expect(screen.getByLabelText("Recibido 4100001")).toHaveAttribute("aria-invalid", "true");
    fireEvent.click(screen.getByRole("button", { name: "Registrar rendición (1)" }));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  test("lo que declaró el chofer se ve aparte del esperado, con la diferencia (también si declaró 0)", async () => {
    const detail = {
      ...DETAIL,
      cash: [
        { ...DETAIL.cash[0], declared_amount: 0, declared_difference: -10000 },
        { ...DETAIL.cash[1], declared_amount: 4000, declared_difference: -1000 },
        DETAIL.cash[2],
      ],
    };
    await openDriver(detail);
    expect(screen.getByTestId("declared-101").textContent).toMatch(/declaró\s*\$\s*0.*dif\..*10\.000/);
    expect(screen.getByTestId("declared-102").textContent).toMatch(/declaró\s*\$\s*4\.000.*dif\..*1\.000/);
    // lo recibido arranca con lo declarado, no con el esperado
    expect((screen.getByLabelText("Recibido 4100002") as HTMLInputElement).value).toBe("4000");
    expect(screen.queryByTestId("declared-103")).toBeNull();
  });

  test("picker: dos Enter seguidos del escáner mandan un solo paquete", async () => {
    let release: (v: any) => void = () => {};
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    const posts: any[] = [];
    mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST") {
        posts.push(JSON.parse(init.body));
        await new Promise((r) => { release = r; });
        return { ok: true, json: async () => ({ ok: true, delivery: { id: 201, tracking: 4200001, lynx_code: null, store: "Tienda D", receiver: "Dani" }, destination: "TIENDA", shelf: null, alerts: [] }) } as any;
      }
      return { ok: true, json: async () => (path === "/v2/baul" ? SUMMARY : DETAIL) } as any;
    });
    render(<BaulPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Abrir" }));
    await screen.findByTestId("parcel-201");
    const scanInput = document.getElementById("baul-scan") as HTMLInputElement;
    fireEvent.change(scanInput, { target: { value: "4200001" } });
    // dentro del mismo act no hay render entre un evento y otro: el estado
    // `busy` todavía no cambió, como con un escáner que manda dos Enter juntos
    const recibir = screen.getByRole("button", { name: "Recibir sin escanear" });
    act(() => {
      fireEvent.keyDown(scanInput, { key: "Enter" });
      fireEvent.keyDown(scanInput, { key: "Enter" });
      fireEvent.click(recibir);
    });
    expect(posts).toHaveLength(1);
    release(null);
    expect(await screen.findByText("PARA LA TIENDA")).toBeInTheDocument();
    expect(posts).toHaveLength(1);
  });

  // Antes el segundo Enter se ignoraba mientras el primero estaba en vuelo y
  // el código nuevo quedaba pegado al anterior en el campo.
  test("picker: el paquete que llega con el anterior en vuelo no se pierde; cada uno lleva su destino y el detalle se recarga una vez", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: PICKER }));
    const posts: { body: any; release: (v: any) => void }[] = [];
    let detailGets = 0;
    mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST") {
        const body = JSON.parse(init.body);
        await new Promise((r) => { posts.push({ body, release: r }); });
        const tienda = body.destination === "DEVOLUCION";
        return { ok: true, json: async () => ({ ok: true, delivery: { id: Number(body.qr), tracking: Number(body.qr), lynx_code: null, store: "Tienda D", receiver: "Dani" }, destination: tienda ? "TIENDA" : "REPARTO", shelf: tienda ? null : { code: "C3", name: "Estantería C3" }, alerts: [] }) } as any;
      }
      if (path === "/v2/baul/drivers/7") detailGets += 1;
      return { ok: true, json: async () => (path === "/v2/baul" ? SUMMARY : DETAIL) } as any;
    });
    render(<BaulPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Abrir" }));
    await screen.findByTestId("parcel-201");
    const getsAntes = detailGets;
    const scanInput = document.getElementById("baul-scan") as HTMLInputElement;
    const destino = screen.getByLabelText("Destino");

    fireEvent.change(destino, { target: { value: "DEVOLUCION" } });
    fireEvent.change(scanInput, { target: { value: "4200001" } });
    fireEvent.keyDown(scanInput, { key: "Enter" });
    expect(scanInput.value).toBe("");
    // cambiar el destino no toca lo que ya está en la cola
    fireEvent.change(destino, { target: { value: "REENTREGA" } });
    fireEvent.change(scanInput, { target: { value: "4200002" } });
    fireEvent.keyDown(scanInput, { key: "Enter" });
    expect(scanInput.value).toBe("");
    expect(screen.getByText(/En cola: 2/)).toBeInTheDocument();
    expect(posts.map((p) => p.body)).toEqual([{ qr: "4200001", destination: "DEVOLUCION" }]);

    await act(async () => { posts[0].release(null); });
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1].body).toEqual({ qr: "4200002", destination: "REENTREGA" });
    expect(detailGets).toBe(getsAntes);
    await act(async () => { posts[1].release(null); });

    await waitFor(() => expect(screen.getAllByTestId("baul-scan-row")).toHaveLength(2));
    const rows = screen.getAllByTestId("baul-scan-row");
    expect(rows[0]).toHaveTextContent("4200002");
    expect(rows[0]).toHaveTextContent("C3");
    expect(rows[1]).toHaveTextContent("4200001");
    expect(rows[1]).toHaveTextContent("Para la tienda");
    expect(screen.queryByText(/En cola/)).toBeNull();
    await waitFor(() => expect(detailGets).toBe(getsAntes + 1));
  });

  test("db_access: «Anular» no se manda dos veces y «Quitar marca» pide motivo", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, db_access: true, profile: "COORDINADOR" }, permissions: COORD }));
    const detail = {
      ...DETAIL,
      movements: [{ id: 55, kind: "CASH", delivery_id: 101, tracking: 4100001, lynx_code: null, expected_amount: 10000, received_amount: 9500, difference: -500, closure: null, notes: null, warehouse_name: "Depósito", created_by: "picker", created_at: "2026-10-22T15:00:00", voided_at: null, voided_by: null, void_reason: null }],
    };
    let release: (v: any) => void = () => {};
    const posts: string[] = [];
    mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST") {
        posts.push(path);
        await new Promise((r) => { release = r; });
        return { ok: true, json: async () => ({ ok: true }) } as any;
      }
      if (path === "/v2/baul/to-return") {
        return { ok: true, json: async () => ({ ok: true, deliveries: [{ delivery_id: 301, tracking: 4300001, lynx_code: null, store: "Tienda E", receiver: "Eva", ops_status: "ARRIVED_WAREHOUSE", ops_status_at: "2026-10-22T16:00:00", closure: "DEVOLUCION", received_by: "picker", warehouse_name: "Depósito" }] }) } as any;
      }
      return { ok: true, json: async () => (path === "/v2/baul" ? SUMMARY : detail) } as any;
    });
    const prompt = jest.spyOn(window, "prompt").mockReturnValue("contó mal");
    render(<BaulPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Abrir" }));
    const anular = await screen.findByRole("button", { name: "Anular" });
    act(() => { fireEvent.click(anular); fireEvent.click(anular); });
    expect(posts).toEqual(["/v2/baul/movements/55/void"]);
    release(null);
    await waitFor(() => expect(screen.getByText(/Movimiento anulado/)).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Para devolver a la tienda" }));
    fireEvent.click(await screen.findByRole("button", { name: "Quitar marca" }));
    expect(posts).toEqual(["/v2/baul/movements/55/void", "/v2/baul/to-return/301/clear"]);
    release(null);
    expect(await screen.findByText(/Se quitó la marca de 4300001/)).toBeInTheDocument();
    prompt.mockRestore();
  });

  test("db_access: mover la fecha de inicio avisa lo que queda afuera antes de guardar", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, db_access: true, profile: "COORDINADOR" }, permissions: COORD }));
    const calls = serve({
      "GET /v2/baul": SUMMARY,
      "GET /v2/baul/config/preview?start_at=2026-10-25": { ok: true, left_out: { cash: 2, cash_amount: 15000, parcels: 1, items: 0 } },
    });
    const confirm = jest.spyOn(window, "confirm").mockReturnValue(false);
    render(<BaulPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Cambiar" }));
    fireEvent.change(screen.getByLabelText("Fecha de inicio del Baúl"), { target: { value: "2026-10-25" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).toMatch(/2 cobranzas .*1 paquete sin entregar/);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    confirm.mockRestore();
  });

  // La API en UTC manda el DATE como medianoche UTC: leído con new Date() en
  // Buenos Aires era el día anterior. `start_at_day` viene tal cual.
  test("fecha de inicio: con start_at_day se muestra y se precarga ese día, sin pasar por la zona horaria", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, db_access: true, profile: "COORDINADOR" }, permissions: COORD }));
    // Un instante que en cualquier zona entre -11 y +11 cae el 19.
    serve({ "GET /v2/baul": { ...SUMMARY, start_at: "2026-10-19T12:00:00.000Z", start_at_day: "2026-10-20" } });
    render(<BaulPage />);
    expect(await screen.findByText("20/10/2026")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cambiar" }));
    expect(screen.getByLabelText("Fecha de inicio del Baúl")).toHaveValue("2026-10-20");
  });

  test("fecha de inicio: sin start_at_day (servidor anterior) se lee start_at como antes, y se toma la del guardado", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, db_access: true, profile: "COORDINADOR" }, permissions: COORD }));
    // Después de guardar, el resumen que se vuelve a pedir no llega: lo que
    // se ve es lo que devolvió el guardado.
    let pedidos = 0;
    serve({
      "GET /v2/baul": () => (++pedidos === 1 ? SUMMARY : new Promise(() => {})),
      "GET /v2/baul/config/preview?start_at=2026-10-25": { ok: true, left_out: { cash: 0, cash_amount: 0, parcels: 0, items: 0 } },
      "PUT /v2/baul/config": { ok: true, config: { start_at: "2026-10-24T12:00:00.000Z", start_at_day: "2026-10-25" } },
    });
    render(<BaulPage />);
    expect(await screen.findByText(new Date("2026-10-22T00:00:00").toLocaleDateString("es-AR"))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cambiar" }));
    expect(screen.getByLabelText("Fecha de inicio del Baúl")).toHaveValue("2026-10-22");
    fireEvent.change(screen.getByLabelText("Fecha de inicio del Baúl"), { target: { value: "2026-10-25" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("25/10/2026")).toBeInTheDocument();
  });
});
