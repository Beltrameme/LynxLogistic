// Usuarios — abrir a una persona y enseguida a otra (auditoría 19-nov-2026,
// PAN-04): una respuesta que llega tarde de la primera se descarta, y
// mientras faltan los accesos de la que está abierta no se guarda.
import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import Users from "./Users";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({
  useAuth: () => ({ token: "tok", userId: 1, permissions: ["usuarios.administradores", "usuarios.accesos"] }),
}));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const USERS = [
  { id: 10, username: "juan", first_name: "Juan", last_name: "A", email: "j@x", phone: "1", rol: "ADMIN", active: true },
  { id: 11, username: "ana", first_name: "Ana", last_name: "B", email: "a@x", phone: "2", rol: "ADMIN", active: true },
];
const ADMINS = [
  { id: 20, user_id: 10, db_access: true, user_access: false, warehouse_access: false, finance_access: false, profile: null, warehouse_id: null },
  { id: 21, user_id: 11, db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: null, warehouse_id: null },
];
const ROLES = [{ id: 1, name: "Rol de Juan", permissions: [] }, { id: 2, name: "Rol de Ana", permissions: [] }];

const ok = (body: any) => ({ ok: true, status: 200, json: async () => body }) as any;
type Pedido = { path: string; method: string; body: any };
let pedidos: Pedido[];
let soltarJuan: () => void;
let trabarAna = false;
let soltarAna: () => void;

function serve() {
  let juanTrabado = true;
  const esperaJuan: Array<() => void> = [];
  const esperaAna: Array<() => void> = [];
  soltarJuan = () => { juanTrabado = false; esperaJuan.splice(0).forEach((f) => f()); };
  soltarAna = () => { trabarAna = false; esperaAna.splice(0).forEach((f) => f()); };
  let adminsLlamadas = 0;
  mockAuthFetch.mockImplementation((path: string, init: any = {}): Promise<any> => {
    const method = init.method ?? "GET";
    pedidos.push({ path, method, body: init.body ? JSON.parse(init.body) : null });
    const respuesta = (body: any, quien: "juan" | "ana" | null) => {
      if (quien === "juan" && juanTrabado) return new Promise((r) => esperaJuan.push(() => r(ok(body))));
      if (quien === "ana" && trabarAna) return new Promise((r) => esperaAna.push(() => r(ok(body))));
      return Promise.resolve(ok(body));
    };
    if (path === "/v2/users" && method === "GET") return Promise.resolve(ok({ ok: true, usuarios: USERS }));
    if (path === "/v2/admins" && method === "GET") {
      adminsLlamadas += 1;
      return respuesta({ ok: true, admins: ADMINS }, adminsLlamadas === 1 ? "juan" : "ana");
    }
    if (path === "/v2/access/roles") return respuesta({ ok: true, roles: ROLES }, null);
    if (path === "/v2/access/users/10/roles") return respuesta({ ok: true, role_ids: [1] }, "juan");
    if (path === "/v2/access/users/11/roles") return respuesta({ ok: true, role_ids: [2] }, "ana");
    return Promise.resolve(ok({ ok: true }));
  });
}

async function abrir(username: string) {
  const fila = (await screen.findByText(username)).closest("tr") as HTMLElement;
  fireEvent.click(within(fila).getByRole("button", { name: "Editar" }));
}
const flush = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });

describe("Usuarios — abrir uno y enseguida otro", () => {
  beforeEach(() => { pedidos = []; trabarAna = false; mockAuthFetch.mockReset(); serve(); });

  test("lo que llega tarde de Juan no se mezcla en la ficha de Ana", async () => {
    render(<Users />);
    await abrir("juan");
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    await abrir("ana");
    await waitFor(() => expect((screen.getByLabelText(/Rol de Ana/) as HTMLInputElement).checked).toBe(true));
    soltarJuan();
    await flush();
    expect((screen.getByLabelText(/Rol de Ana/) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Rol de Juan/) as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Guardar cambios" }));
    await waitFor(() => expect(pedidos.some((p) => p.method === "PUT" && p.path.startsWith("/v2/admins/"))).toBe(true));
    const fichas = pedidos.filter((p) => p.method === "PUT" && p.path.startsWith("/v2/admins/")).map((p) => p.path);
    expect(fichas).toEqual(["/v2/admins/21"]);
  });

  test("mientras faltan los accesos, no se puede guardar", async () => {
    trabarAna = true;
    render(<Users />);
    soltarJuan();
    await abrir("ana");
    const boton = await screen.findByRole("button", { name: "Cargando accesos…" });
    expect((boton as HTMLButtonElement).disabled).toBe(true);
    soltarAna();
    await waitFor(() => expect(screen.getByRole("button", { name: "Guardar cambios" })).toBeTruthy());
  });
});
