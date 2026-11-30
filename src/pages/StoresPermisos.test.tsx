// Ficha de la tienda según permisos (auditoría 19-nov-2026, PAN-03): sin el
// permiso de corregir importes, «Guardar datos» guarda la tienda sin error y
// no toca descuento ni forma de pago; los alias y vincular vendedores
// aparecen solo con su permiso.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditStoreModal } from "./Stores";
import { authFetch } from "../lib/authFetch";

let mockPermisos: string[] = [];
jest.mock("../context/AuthContext", () => ({ useAuth: () => ({ permissions: mockPermisos }) }));
jest.mock("../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const TIENDA = {
  id: 3, slug: "3", name: "Tienda Sur", business_name: "—", tarifaID: null, externalToken: "", address: "Calle 1", postalCode: "1000", locality: "Banfield",
  active: true, turboEnabled: false, createdAt: null, updatedAt: null, latitude: null, longitude: null,
  geoConfirmedAt: null, geoConfirmedBy: null, geoConfirmedRole: null, geoProposedLatitude: null, geoProposedLongitude: null,
  geoProposedAt: null, geoProposedBy: null,
};
const JSON_CT = { get: () => "application/json" };

type Pedido = { path: string; method: string; body: any };
let pedidos: Pedido[];
function serve() {
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    pedidos.push({ path, method, body: init.body ? JSON.parse(init.body) : null });
    let payload: any = { ok: true };
    if (path === "/v1/liquidaciones/config/stores") payload = { ok: true, stores: [{ id: 3, descuento: 0.1, forma_pago: "TRANSFERENCIA" }] };
    if (path === "/v1/liquidaciones/config/stores/3/aliases") payload = { ok: true, aliases: [{ id: 1, legacy_nombre_fantasia: "SUR 1" }] };
    return { ok: true, status: 200, headers: JSON_CT, json: async () => payload } as any;
  });
}
const liq = () => pedidos.filter((p) => p.path.startsWith("/v1/liquidaciones"));
const liqPuts = () => liq().filter((p) => p.method === "PUT");

function montar() {
  render(<EditStoreModal token="tok" store={TIENDA as any} allSellers={[]} storeTariffs={[]} onClose={jest.fn()} onChanged={jest.fn()} />);
}
async function guardar() {
  fireEvent.click(screen.getAllByRole("button", { name: "Guardar datos" })[0]);
  await waitFor(() => expect(pedidos.some((p) => p.path === "/v2/stores/3" && p.method === "PUT")).toBe(true));
  await new Promise((r) => setTimeout(r, 0));
}

// 27-nov-2026: la localidad es obligatoria; una tienda vieja sin ella no se
// guarda hasta completarla, y el aviso dice dónde.
test("una tienda sin localidad no se guarda: avisa que falta y no manda nada", async () => {
  pedidos = [];
  mockAuthFetch.mockReset();
  serve();
  mockPermisos = ["tiendas.gestionar"];
  render(<EditStoreModal token="tok" store={{ ...TIENDA, locality: "" } as any} allSellers={[]} storeTariffs={[]} onClose={jest.fn()} onChanged={jest.fn()} />);
  fireEvent.click(screen.getAllByRole("button", { name: "Guardar datos" })[0]);
  expect(await screen.findByText(/Falta la localidad de la tienda/)).toBeInTheDocument();
  expect(pedidos.some((p) => p.path === "/v2/stores/3" && p.method === "PUT")).toBe(false);
});

describe("Tiendas — ficha según permisos", () => {
  beforeEach(() => {
    pedidos = [];
    mockAuthFetch.mockReset();
    serve();
  });

  test("solo tiendas: guarda sin error, no pide nada de Liquidaciones ni muestra esos campos", async () => {
    mockPermisos = ["tiendas.gestionar"];
    montar();
    expect(screen.queryByLabelText(/Descuento/)).toBeNull();
    expect(screen.queryByText("Forma de pago")).toBeNull();
    expect(screen.queryByRole("button", { name: "Legacy" })).toBeNull();
    await guardar();
    expect(liq()).toEqual([]);
    expect(screen.queryByText(/requerido|no se pudo/i)).toBeNull();
  });

  test("con ver Liquidaciones: los ve sin poder cambiarlos, y los alias sin agregar ni quitar", async () => {
    mockPermisos = ["tiendas.gestionar", "liquidaciones.ver"];
    montar();
    await waitFor(() => expect((screen.getByLabelText(/Descuento/) as HTMLInputElement).value).toBe("10"));
    expect((screen.getByLabelText(/Descuento/) as HTMLInputElement).disabled).toBe(true);
    await guardar();
    expect(liqPuts()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Legacy" }));
    await screen.findByText("SUR 1");
    expect(screen.queryByRole("button", { name: "Agregar alias" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Eliminar" })).toBeNull();
  });

  test("con corregir importes: manda solo lo que cambió", async () => {
    mockPermisos = ["tiendas.gestionar", "liquidaciones.ver", "liquidaciones.ajustar"];
    montar();
    await waitFor(() => expect((screen.getByLabelText(/Descuento/) as HTMLInputElement).value).toBe("10"));
    await guardar();
    expect(liqPuts()).toEqual([]);
    fireEvent.change(screen.getByLabelText(/Descuento/), { target: { value: "15" } });
    pedidos = [];
    await guardar();
    expect(liqPuts()).toEqual([{ path: "/v1/liquidaciones/config/stores/3/descuento", method: "PUT", body: { descuento: 0.15 } }]);
  });

  test("vincular vendedores solo con el permiso de vendedores", () => {
    mockPermisos = ["tiendas.gestionar"];
    montar();
    fireEvent.click(screen.getByRole("button", { name: "Cuentas" }));
    expect(screen.queryByRole("button", { name: "Agregar" })).toBeNull();
    expect(screen.getByText(/Vincular vendedores lo hace/)).toBeTruthy();
  });
});
