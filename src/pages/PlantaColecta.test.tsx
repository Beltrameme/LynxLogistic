// Planta · recibir una colecta (Colectas en vivo, Control 3): con una colecta
// abierta cada bulto viaja con colecta_route_id y el resultado muestra el
// contador de la parada; abrirla por QR usa el qr_token del recorrido.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import PlantaPage from "./PlantaPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const auth = {
  token: "tok", user: null, rol: null, username: null, userId: null, firstName: null, lastName: null,
  fullName: null, displayName: null, isAuthenticated: true, capabilities: { warehouse_access: true, profile: "PICKER" }, capabilitiesLoading: false, permissions: ["deposito.ver", "deposito.estanterias", "deposito.ubicaciones", "deposito.baul", "deposito.recibir", "deposito.baul_operar", "colectas.recibir"],
  adminProfile: "PICKER", mustChangePassword: false, login: () => {}, logout: () => {},
} as unknown as ReturnType<typeof useAuth>;

const COLECTAS = {
  ok: true, date: "2026-11-16",
  colectas: [{
    route_id: 587, status: "IN_PROGRESS", qr_token: "0f1e2d3c-4b5a-4968-8776-655443322110", name: "colecta reunion",
    stops: [{ route_stop_id: 1404, store_id: 13, store_name: "DRESS MY CELL", declarado: 11, recibido: 6, reception_status: "PENDIENTE" }],
  }],
};
const receipt = (colecta: any) => ({
  ok: true,
  delivery: { id: 1, tracking: 4100002, store: "DRESS MY CELL", receiver: "Ana", direccion: "Calle 1", postal_code: "1406", tipo_envio: "flex", is_turbo: false },
  shelf: { id: 1, code: "A1", name: "Estantería A1", unclassified: false, suggested: null },
  ops: { from: "COLLECTED", to: "SHELVED", transitions: [], already_here: false },
  geo: { status: "OK", retried: false },
  flex: { checked: true, status_ml: "shipped", expected: "shipped", ok: true },
  alerts: [], colecta,
});
const json = (body: any, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body } as any);

function server(colectaResult: any) {
  const posts: any[] = [];
  mockAuthFetch.mockImplementation((path: string, init: any = {}) => {
    if (String(path).startsWith("/v2/warehouse/colectas")) return json(COLECTAS);
    if (path === "/v2/warehouse/receive") { posts.push(JSON.parse(init.body)); return json(receipt(colectaResult)); }
    return json({ ok: true });
  });
  return posts;
}
const scan = (code: string) => {
  const input = screen.getByPlaceholderText(/QR de ML o de LightData/);
  fireEvent.change(input, { target: { value: code } });
  fireEvent.keyDown(input, { key: "Enter" });
};

describe("PlantaPage — recibir una colecta", () => {
  beforeEach(() => { mockAuthFetch.mockReset(); mockUseAuth.mockReturnValue(auth); });

  test("sin colecta abierta, la recepción manda lo de siempre", async () => {
    const posts = server(null);
    render(<PlantaPage />);
    expect(await screen.findByRole("option", { name: /colecta reunion/ })).toBeInTheDocument();
    scan("4100002");
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ tracking: "4100002" });
  });

  test("abierta por QR: cada bulto viaja con colecta_route_id y el resultado muestra el contador de la parada", async () => {
    const posts = server({ status: "ATRIBUIDO", evidence: "ESCANEO_COLECTA", route_id: 587, route_stop_id: 1404, store_name: "DRESS MY CELL", declarado: 11, recibido: 7 });
    render(<PlantaPage />);
    expect(await screen.findByRole("option", { name: /colecta reunion/ })).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("QR del recorrido"), { target: { value: "0F1E2D3C-4B5A-4968-8776-655443322110" } });
    fireEvent.click(screen.getByRole("button", { name: "Abrir" }));
    expect(screen.getByText(/DRESS MY CELL: 6 de 11/)).toBeInTheDocument();

    scan("4100002");
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ tracking: "4100002", colecta_route_id: "587" });
    expect(await screen.findByText(/Sumado a DRESS MY CELL · 7 de 11/)).toBeInTheDocument();
    expect(await screen.findByText(/DRESS MY CELL: 7 de 11/)).toBeInTheDocument();
  });

  test("un bulto que no se pudo atribuir se recibe igual y explica por qué", async () => {
    server({ status: "RECHAZADO", reason: "OTRA_TIENDA", text: "no es de ninguna tienda de esta colecta", route_id: 587 });
    render(<PlantaPage />);
    expect(await screen.findByRole("option", { name: /colecta reunion/ })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "587" } });
    scan("4100002");
    expect(await screen.findByText(/No se sumó a la colecta: no es de ninguna tienda de esta colecta/)).toBeInTheDocument();
    expect(screen.getAllByText("A1").length).toBeGreaterThan(0);
  });
});
