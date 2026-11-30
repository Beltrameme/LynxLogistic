// Ficha del usuario interno (20-nov-2026): sin casillas ni perfiles viejos;
// queda el depósito asignado (los accesos se dan con roles). Y un interno sin
// ficha lo dice en vez de quedar cargando (auditoría 19-nov, PAN-15).
import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import Users from "./Users";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({
  useAuth: () => ({ token: "tok", userId: 1, adminProfile: "ADMIN_TOTAL", permissions: ["usuarios.administradores", "usuarios.accesos"] }),
}));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const ok = (body: any) => ({ ok: true, status: 200, json: async () => body }) as any;
function serve(admins: any[]) {
  mockAuthFetch.mockImplementation((path: string) => {
    if (path === "/v2/users") return Promise.resolve(ok({ ok: true, usuarios: [{ id: 11, username: "ana", first_name: "Ana", last_name: "B", email: "a@x", phone: "2", rol: "ADMIN", active: true }] }));
    if (path === "/v2/admins") return Promise.resolve(ok({ ok: true, admins }));
    if (path === "/v2/access/roles") return Promise.resolve(ok({ ok: true, roles: [] }));
    if (path === "/v2/access/users/11/roles") return Promise.resolve(ok({ ok: true, role_ids: [] }));
    return Promise.resolve(ok({ ok: true }));
  });
}
async function abrirAna() {
  render(<Users />);
  const fila = (await screen.findByText("ana")).closest("tr") as HTMLElement;
  fireEvent.click(within(fila).getByRole("button", { name: "Editar" }));
}

describe("Ficha del usuario interno", () => {
  beforeEach(() => mockAuthFetch.mockReset());

  test("muestra el depósito asignado y no las casillas ni los perfiles viejos", async () => {
    serve([{ id: 21, user_id: 11, db_access: true, user_access: false, warehouse_access: false, finance_access: false, profile: "COORDINADOR", warehouse_id: null }]);
    await abrirAna();
    expect(await screen.findByLabelText("Depósito asignado")).toBeInTheDocument();
    expect(screen.queryByText(/Casillas/)).not.toBeInTheDocument();
    for (const name of ["Picker", "Coordinador", "Liquidaciones", "Administrador Total"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
  });

  test("un interno sin ficha muestra el aviso", async () => {
    serve([]);
    await abrirAna();
    expect(await screen.findByText(/no tiene ficha de administrador/)).toBeInTheDocument();
  });
});
