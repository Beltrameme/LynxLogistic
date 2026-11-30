// Turbo · Despachos: la asignación a mano y volver a ofrecer.
import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import TurboDispatchesPage from "./TurboDispatchesPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;
// react-router-dom v7 no resuelve bajo el jest de este repo (ver
// AdminSidebar.test.tsx): mock virtual, la pantalla solo usa useNavigate.
jest.mock("react-router-dom", () => ({ useNavigate: () => jest.fn() }), { virtual: true });

const DESPACHO = {
  route_id: 40, delivery_id: 7, store_id: 1, purchase_at: "2026-10-31T14:00:00Z", deadline_at: "2026-10-31T17:00:00Z", distance_km: "2.5",
  status: "ESCALATED", ring: 2, warnings: ["RINGS_EXHAUSTED"], escalated_at: "2026-10-31T14:10:00Z", created_at: "2026-10-31T14:00:00Z",
  route_status: "PLANNED", driver_id: null, scheduled_date: "2026-10-31", driver_username: null, driver_first_name: null, driver_last_name: null,
  store_name: "Tienda Sur", tracking: "T7", nombre_destinatario: "Juan Comprador", direccion: "Corrientes 1234",
  offers_count: 4, declined_count: 1, waiting_seconds: 600, seconds_to_deadline: 3600,
};
const CHOFERES = { ok: true, drivers: [{ id: 3, username: "ana", first_name: "Ana", last_name: "Gómez" }] };

type Pedido = { path: string; method: string; body: any };
let pedidos: Pedido[];
function responder({ manual = { status: 201, body: { ok: true, created: false } } as { status: number; body: any }, activo = true, despacho = DESPACHO as typeof DESPACHO } = {}) {
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    pedidos.push({ path, method, body: init.body ? JSON.parse(init.body) : null });
    const [status, body] = path === "/v2/turbo/dispatches/manual" ? [manual.status, manual.body]
      : path.startsWith("/v2/turbo/dispatches") && method === "GET" ? [200, { ok: true, dispatches: [despacho] }]
      : path === "/v2/routes/drivers" ? [200, CHOFERES]
      : path === "/v2/turbo/config" ? [200, { ok: true, config: { active: activo } }]
      : [200, { ok: true, offers: [{}, {}] }];
    return { ok: status < 400, status, json: async () => body } as any;
  });
}
const gets = () => pedidos.filter((p) => p.method === "GET" && p.path.startsWith("/v2/turbo/dispatches")).length;

beforeEach(() => {
  pedidos = [];
  mockAuthFetch.mockReset();
  (useAuth as jest.Mock).mockReturnValue({ token: "tok" });
});

// Devuelve cuántas veces se había pedido la lista antes de asignar.
async function asignarA(nombre: RegExp) {
  render(<TurboDispatchesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Asignar a mano" }));
  const select = await screen.findByRole("combobox");
  await waitFor(() => expect(within(select).getByRole("option", { name: nombre })).toBeInTheDocument());
  fireEvent.change(select, { target: { value: "3" } });
  const listas = gets();
  fireEvent.click(screen.getByRole("button", { name: "Asignar" }));
  return listas;
}

// A2: iba por PUT /v2/routes/:id/driver, que no cerraba las ofertas ni miraba
// quién tenía el Turbo.
test("asignar a mano va por la asignación del Turbo, con el chofer que se ve en la fila", async () => {
  responder();
  await asignarA(/Ana Gómez/);
  expect(await screen.findByText(/#40 asignado a mano; las ofertas abiertas se cerraron/)).toBeInTheDocument();
  const posts = pedidos.filter((p) => p.method !== "GET");
  expect(posts).toEqual([{ path: "/v2/turbo/dispatches/manual", method: "POST", body: { delivery_id: 7, driver_id: 3, expected_driver_id: null } }]);
});

test("si mientras elegía lo aceptó otro (409), se ve el porqué, se cierra y se recarga", async () => {
  responder({ manual: { status: 409, body: { ok: false, code: "DRIVER_CHANGED", error: "mientras elegías, lo tomó Beto Ruiz" } } });
  const listas = await asignarA(/Ana Gómez/);
  expect(await screen.findByText("mientras elegías, lo tomó Beto Ruiz")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Asignar" })).toBeNull();
  expect(gets()).toBeGreaterThan(listas);
  expect(pedidos.map((p) => p.path)).not.toContain("/v2/routes/40/driver");
});

// M4: reofertar con el despacho automático apagado ofrece igual a los choferes.
test("reofertar con el despacho automático apagado pregunta antes", async () => {
  responder({ activo: false });
  const confirmar = jest.spyOn(window, "confirm").mockReturnValue(false);
  try {
    render(<TurboDispatchesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reofertar" }));
    await waitFor(() => expect(confirmar).toHaveBeenCalledWith("El despacho automático de Turbo está apagado. ¿Volver a ofrecer el #40 a los choferes igual?"));
    expect(pedidos.filter((p) => p.method === "POST")).toHaveLength(0);
    confirmar.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Reofertar" }));
    expect(await screen.findByText("#40 ofrecido a 2 choferes")).toBeInTheDocument();
    expect(pedidos.filter((p) => p.method === "POST").map((p) => p.path)).toEqual(["/v2/turbo/dispatches/40/reoffer"]);
  } finally { confirmar.mockRestore(); }
});

// N-tur-2: los avisos se mostraban con el código crudo salvo 5 (el barrido,
// la asignación a mano y el «ya no estaba para retirar» son nuevos).
test("los avisos del despacho se leen en palabras, sin códigos crudos", async () => {
  const codigos = ["NO_MORE_CANDIDATES", "DELIVERY_DELIVERED", "DELIVERY_CANCELLED", "UNASSIGNED", "NOT_DISPATCHABLE", "MANUAL",
    "OUT_OF_RADIUS", "OUT_OF_WINDOW", "GEO_INVALID", "OLD_PURCHASE", "FORCED", "DISABLED"];
  responder({ despacho: { ...DESPACHO, status: "CANCELLED", route_status: "CANCELLED", warnings: codigos } });
  render(<TurboDispatchesPage />);
  const avisos = await screen.findByText(/se agotaron los choferes · el envío figura entregado/);
  expect(avisos.textContent).toBe("se agotaron los choferes · el envío figura entregado · el envío figura cancelado · le sacaron el chofer · "
    + "se dejó de ofrecer: ya no estaba para retirar · asignado a mano · fuera del radio · fuera de franja · "
    + "coordenadas del comprador imposibles · compra de un día anterior · forzado por el coordinador · con el módulo Turbo apagado");
  expect(avisos.textContent).not.toMatch(/[A-Z]{2,}_[A-Z_]+/);
});

// Promesa de ML: un programado se ve «Programado» y adelantarlo pregunta antes.
test("un programado: «Programado», y «Ofrecer ahora» pregunta antes de ofrecerlo antes de su día", async () => {
  responder({ despacho: { ...DESPACHO, status: "SCHEDULED", scheduled_date: "2026-11-04", warnings: [], waiting_seconds: null } as typeof DESPACHO });
  const confirmar = jest.spyOn(window, "confirm").mockReturnValue(false);
  try {
    render(<TurboDispatchesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Ofrecer ahora" }));
    expect(screen.getAllByText("Programado").length).toBeGreaterThan(0);
    expect(confirmar).toHaveBeenCalledWith("El #40 es para el 04/11. ¿Ofrecerlo ahora igual?");
    expect(pedidos.filter((p) => p.method === "POST")).toHaveLength(0);
    confirmar.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Ofrecer ahora" }));
    await waitFor(() => expect(pedidos.filter((p) => p.method === "POST").map((p) => p.path)).toEqual(["/v2/turbo/dispatches/40/reoffer"]));
  } finally { confirmar.mockRestore(); }
});
