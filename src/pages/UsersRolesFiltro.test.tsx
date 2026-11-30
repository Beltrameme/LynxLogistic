// Usuarios (21-nov-2026): el filtro de tipo dice «Tipo» (Interno, Vendedor,
// Chofer) y, para quien da accesos, hay un filtro y una columna de roles.
import React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import Users from "./Users";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({
  useAuth: () => ({ token: "tok", userId: 1, permissions: ["usuarios.administradores", "usuarios.choferes", "usuarios.accesos"] }),
}));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;
const ok = (body: any) => ({ ok: true, status: 200, json: async () => body }) as any;

beforeEach(() => {
  mockAuthFetch.mockReset();
  mockAuthFetch.mockImplementation((path: string) => {
    if (path === "/v2/users") return Promise.resolve(ok({ ok: true, usuarios: [
      { id: 11, username: "ana", first_name: "Ana", last_name: "B", email: "a@x", phone: "2", rol: "ADMIN", active: true },
      { id: 12, username: "beto", first_name: "Beto", last_name: "C", email: "b@x", phone: "3", rol: "ADMIN", active: true },
      { id: 13, username: "carla", first_name: "Carla", last_name: "D", email: "c@x", phone: "4", rol: "DRIVER", active: true },
    ] }));
    if (path === "/v2/access/internal-users") return Promise.resolve(ok({ ok: true, users: [
      { user_id: 11, username: "ana", roles: [{ id: 3, name: "Coordinador de operación" }] },
      { user_id: 12, username: "beto", roles: [] },
    ] }));
    return Promise.resolve(ok({ ok: true }));
  });
});

test("filtro «Tipo» con Interno, y filtro y columna de roles", async () => {
  render(<Users />);
  const fila = (await screen.findByText("ana")).closest("tr") as HTMLElement;
  expect(await within(fila).findByText("Coordinador de operación")).toBeInTheDocument();
  expect(within(fila).getByText("Interno")).toBeInTheDocument();
  expect(within(screen.getByText("beto").closest("tr") as HTMLElement).getByText("Sin rol")).toBeInTheDocument();

  const tipo = screen.getByLabelText("Tipo") as HTMLSelectElement;
  expect([...tipo.options].map((o) => o.textContent)).toEqual(["Todos", "Interno", "Chofer"]);

  fireEvent.change(screen.getByLabelText("Rol"), { target: { value: "none" } });
  expect(screen.queryByText("ana")).not.toBeInTheDocument();
  expect(screen.getByText("beto")).toBeInTheDocument();
  expect(screen.queryByText("carla")).not.toBeInTheDocument();
});
