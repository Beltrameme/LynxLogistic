// Chofer por zona en Recorridos: apagado no cambia nada; con «sugerir», el
// detalle de un reparto sin chofer preselecciona el sugerido (se guarda con
// «Guardar chofer»); con «borradores», aparece el botón y pide confirmación
// antes de armar. Mismo patrón de mocks que RoutesPage.test.tsx.
import React from "react";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import RoutesPage from "./RoutesPage";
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

const respond = (body: unknown) => ({ ok: true, json: async () => body }) as any;

const DRIVERS = [
  { id: 3, username: "ana", first_name: "Ana", last_name: "Paz", vehiculo: null },
  { id: 4, username: "beto", first_name: "Beto", last_name: null, vehiculo: null },
];
const ROUTE_ROW = { id: 77, type: "DELIVERY", status: "PLANNED", scheduled_date: "2026-10-14", driver_id: null, driver_username: null, capacity: null, load_expected_count: null, load_confirmed_count: null, stops_count: 1, deliveries_count: 3, started_at: null, completed_at: null };
const ROUTE = { ...ROUTE_ROW, qr_token: "q", notes: null, warehouse_id: null, driver: null, stops: [] };
const SUGGESTION = { mode: "suggest", link: "zone", total: 3, without_driver: 1, drivers: [{ driver_id: 3, name: "Ana Paz", count: 2, via: ["zona Oeste"] }] };

function mockApi(mode: string, calls: { path: string; init: any }[]) {
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    calls.push({ path, init });
    if (path.startsWith("/v2/routes?")) return respond({ ok: true, routes: [ROUTE_ROW] });
    if (path === "/v2/routes/stores") return respond({ ok: true, stores: [] });
    if (path === "/v2/routes/drivers") return respond({ ok: true, drivers: DRIVERS });
    if (path === "/v2/warehouses") return respond({ ok: true, warehouses: [] });
    if (path === "/v2/zones/settings") return respond({ ok: true, settings: { driver_mode: mode } });
    if (path === "/v2/routes/77") return respond({ ok: true, route: ROUTE });
    if (path === "/v2/route-suggestions/routes/77") return respond({ ok: true, ...SUGGESTION });
    if (path === "/v2/route-suggestions/drafts") return respond({ ok: true, created: [{ route_id: 80, driver: "Ana Paz", deliveries: 2 }], without_driver: 1, total: 3 });
    return respond({ ok: true });
  });
}

beforeEach(() => {
  mockAuthFetch.mockReset();
  mockNavigate.mockReset();
  mockUseAuth.mockReturnValue({ token: "t", permissions: ["recorridos.ver", "recorridos.gestionar", "colectas.ver", "colectas.gestionar", "colectas.fijas", "turbo.ver", "turbo.despachar"] } as any);
});

test("apagado: ni botón de borradores ni pedido de sugerencia", async () => {
  const calls: { path: string; init: any }[] = [];
  mockApi("off", calls);
  render(<RoutesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Ver" }));
  await screen.findByText(/Recorrido #77/);
  expect(screen.queryByRole("button", { name: "Armar borradores por zona" })).not.toBeInTheDocument();
  expect(calls.some((c) => c.path.startsWith("/v2/route-suggestions"))).toBe(false);
});

test("sugerir: preselecciona al sugerido en un reparto sin chofer, sin asignarlo solo", async () => {
  const calls: { path: string; init: any }[] = [];
  mockApi("suggest", calls);
  render(<RoutesPage />);
  await waitFor(() => expect(calls.some((c) => c.path === "/v2/zones/settings")).toBe(true));
  fireEvent.click(await screen.findByRole("button", { name: "Ver" }));
  const box = await screen.findByTestId("driver-suggestion");
  expect(box).toHaveTextContent("Ana Paz (2 de 3, zona Oeste)");
  expect(box).toHaveTextContent("1 envío(s) sin chofer habitual.");
  expect(box).toHaveTextContent("Preseleccionado: falta «Guardar chofer».");
  const select = screen.getAllByRole("combobox").find((el) => (el as HTMLSelectElement).querySelector("option[value='3']")) as HTMLSelectElement;
  expect(select.value).toBe("3");
  expect(calls.some((c) => c.path === "/v2/routes/77/driver")).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "Guardar chofer" }));
  await waitFor(() => expect(calls.find((c) => c.path === "/v2/routes/77/driver")).toBeTruthy());
  expect(JSON.parse(calls.find((c) => c.path === "/v2/routes/77/driver")!.init.body)).toEqual({ driver_id: 3 });
});

test("borradores: el botón pide confirmar y después arma para la fecha elegida", async () => {
  const calls: { path: string; init: any }[] = [];
  mockApi("drafts", calls);
  render(<RoutesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Armar borradores por zona" }));
  expect(calls.some((c) => c.path === "/v2/route-suggestions/drafts")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Armar" }));
  expect(await screen.findByText(/Se armaron 1 borrador\(es\): #80 Ana Paz \(2\)\. 1 envío\(s\) sin chofer sugerido quedaron afuera\./)).toBeInTheDocument();
  const post = calls.find((c) => c.path === "/v2/route-suggestions/drafts")!;
  expect(post.init.method).toBe("POST");
  expect(JSON.parse(post.init.body).scheduled_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

// Auditoría (24-oct): ?recorrido=ID (el enlace de Choferes en vivo) quedaba
// en la dirección: cerrar el detalle y recargar, o volver atrás, lo abría de nuevo.
test("?recorrido=ID abre ese recorrido y al cerrarlo se saca de la dirección, sin sumar un paso al historial", async () => {
  window.history.pushState({}, "", "/admin/recorridos?date=2026-10-14&recorrido=77");
  try {
    mockApi("off", []);
    render(<RoutesPage />);
    await screen.findByText(/Recorrido #77/);
    // El primer «Cerrar» es el del encabezado del detalle.
    fireEvent.click(screen.getAllByRole("button", { name: "Cerrar" })[0]);
    expect(screen.queryByText(/Recorrido #77/)).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenCalledWith({ search: "?date=2026-10-14", hash: "" }, { replace: true });

    // Abierto desde la lista (sin ?recorrido), cerrar no toca la dirección.
    mockNavigate.mockReset();
    window.history.replaceState({}, "", "/admin/recorridos?date=2026-10-14");
    fireEvent.click(screen.getByRole("button", { name: "Ver" }));
    await screen.findByText(/Recorrido #77/);
    fireEvent.click(screen.getAllByRole("button", { name: "Cerrar" })[0]);
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally {
    window.history.pushState({}, "", "/");
  }
});
