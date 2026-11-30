// Ficha del chofer según permisos (auditoría 19-nov-2026, RUT-06): sin el
// permiso de datos de cobro, tarifa, alias, CBU y comisión se ven pero no se
// editan, y «Guardar» no los manda; con el permiso, la tarifa se manda solo
// si cambió.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import DriverAdminDetailModal from "./DriverAdminDetailModal";
import { authFetch } from "../../../lib/authFetch";

let mockPermisos: string[] = [];
jest.mock("../../../context/AuthContext", () => ({ useAuth: () => ({ permissions: mockPermisos }) }));
jest.mock("../../../lib/authFetch", () => ({ authFetch: jest.fn() }));
jest.mock("../../driver/HomeAddressEditor", () => () => null);
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

type Pedido = { path: string; method: string; body: any };
let pedidos: Pedido[];
function serve() {
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    pedidos.push({ path, method, body: init.body ? JSON.parse(init.body) : null });
    let payload: any = { ok: true };
    if (path === "/v2/drivers/5" && method === "GET") payload = { ok: true, driver: { id: 5, tarifa_id: 2, vehiculo: "Moto", alias: "ali.as", cbu: "111", comision: "0.25" } };
    if (path === "/v2/tariffs/driver") payload = { ok: true, tariffs: [{ id: 2, name: "Moto" }, { id: 3, name: "Auto" }] };
    return { ok: true, status: 200, json: async () => payload } as any;
  });
}
const montar = () => render(<DriverAdminDetailModal open token="tok" driverId={5} userId={null as any} username="chofer" onClose={jest.fn()} onUpdated={jest.fn()} />);
const putDriver = () => pedidos.find((p) => p.path === "/v2/drivers/5" && p.method === "PUT");

describe("Ficha del chofer — datos de cobro", () => {
  beforeEach(() => { pedidos = []; mockAuthFetch.mockReset(); serve(); });

  test("sin el permiso: CBU deshabilitado y el guardado no manda datos de cobro ni la tarifa", async () => {
    mockPermisos = ["usuarios.choferes"];
    montar();
    const cbu = await screen.findByDisplayValue("111");
    expect((cbu as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/los cambia quien tiene el permiso de datos de cobro/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Guardar/ }));
    await waitFor(() => expect(putDriver()).toBeTruthy());
    expect(Object.keys(putDriver()!.body.driver).sort()).toEqual(["CUIL", "DNI", "patente", "vehiculo"]);
    expect(pedidos.some((p) => p.path.endsWith("/tariff"))).toBe(false);
  });

  test("con el permiso: se editan, y la tarifa se manda solo si cambió", async () => {
    mockPermisos = ["usuarios.choferes", "usuarios.choferes_cobro"];
    montar();
    const cbu = await screen.findByDisplayValue("111");
    expect((cbu as HTMLInputElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Guardar/ }));
    await waitFor(() => expect(putDriver()).toBeTruthy());
    expect(putDriver()!.body.driver.CBU).toBe("111");
    expect(pedidos.some((p) => p.path.endsWith("/tariff"))).toBe(false);
  });
});
