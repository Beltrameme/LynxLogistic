// Configuración → Roles: lista, alta con permisos por módulo, edición,
// eliminación y quitarle el rol a un usuario. Mismo patrón de mocks que
// WarehousesPage.test.tsx.
import React from "react";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import RolesPage from "./RolesPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const CATALOG = [
  { key: "turbo.ver", module: "Turbo", description: "Ver los Turbo de hoy en vivo" },
  { key: "turbo.despachar", module: "Turbo", description: "Ver y gestionar los despachos Turbo" },
  { key: "usuarios.accesos", module: "Usuarios", description: "Dar accesos" },
];
const ROLE = { id: 7, name: "Coordinador Turbo", description: "Sigue los Turbo", is_system: false, permissions: ["turbo.ver"], users_count: 1 };

const jsonResponse = (body: unknown, ok = true) => ({ ok, json: async () => body } as any);
const calls = () => mockAuthFetch.mock.calls.map(([path, init]: any) => ({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined }));

function setup(roles: unknown[] = [ROLE], extra: (path: string, init: any) => any = () => undefined) {
  mockAuthFetch.mockImplementation(async (path: string, init: any) => {
    const custom = extra(path, init);
    if (custom) return custom;
    if (path === "/v2/access/roles" && (init?.method ?? "GET") === "GET") return jsonResponse({ ok: true, roles });
    if (path === "/v2/access/catalog") return jsonResponse({ ok: true, permissions: CATALOG });
    return jsonResponse({ ok: true });
  });
  render(<RolesPage />);
}

describe("RolesPage", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue({ token: "tok", permissions: CATALOG.map((p) => p.key) } as any);
    jest.spyOn(window, "confirm").mockReturnValue(true);
  });
  afterEach(() => jest.restoreAllMocks());

  // Auditoría de permisos 19-nov-2026, PAN-11: los del perfil Picker los da
  // cualquiera que da accesos, aunque no los tenga.
  test("un permiso libre (del Picker) se puede tildar aunque no se tenga; otro que no se tiene, no", async () => {
    mockUseAuth.mockReturnValue({ token: "tok", permissions: ["usuarios.accesos"] } as any);
    setup([], (path) => (path === "/v2/access/catalog" ? jsonResponse({ ok: true, permissions: CATALOG, free: ["turbo.ver"] }) : undefined));
    await screen.findByText(/Todavía no hay roles/);
    fireEvent.click(screen.getByRole("button", { name: "Nuevo rol" }));
    const libre = (await screen.findByText(/Ver los Turbo de hoy en vivo/)).closest("label")!.querySelector("input") as HTMLInputElement;
    const ajeno = screen.getByText(/Ver y gestionar los despachos Turbo/).closest("label")!.querySelector("input") as HTMLInputElement;
    expect(libre.disabled).toBe(false);
    expect(ajeno.disabled).toBe(true);
  });

  test("lista los roles con el resumen de permisos y la cantidad de usuarios", async () => {
    setup();
    const row = (await screen.findByText("Coordinador Turbo")).closest("tr")!;
    expect(row.textContent).toMatch(/1 permiso · Turbo/);
    expect(row.textContent).toMatch(/Sigue los Turbo/);
  });

  test("sin roles muestra el aviso para crear el primero", async () => {
    setup([]);
    expect(await screen.findByText(/Todavía no hay roles/)).toBeInTheDocument();
  });

  test("crear: exige nombre y manda los permisos tildados, incluido el módulo entero", async () => {
    setup([]);
    await screen.findByText(/Todavía no hay roles/);
    fireEvent.click(screen.getByRole("button", { name: "Nuevo rol" }));
    const dialog = screen.getByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("El rol necesita un nombre.")).toBeInTheDocument();
    expect(calls().some((c) => c.method === "POST")).toBe(false);

    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "  Turbo completo " } });
    fireEvent.click(within(dialog).getByLabelText("Todos los de Turbo"));
    fireEvent.click(within(dialog).getByLabelText("Dar accesos"));
    fireEvent.click(within(dialog).getByLabelText("Dar accesos"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(calls().some((c) => c.method === "POST")).toBe(true));
    const post = calls().find((c) => c.method === "POST")!;
    expect(post.path).toBe("/v2/access/roles");
    expect(post.body).toEqual({ name: "Turbo completo", description: null, permissions: ["turbo.ver", "turbo.despachar"] });
    expect(await screen.findByText("Rol «Turbo completo» creado")).toBeInTheDocument();
  });

  test("editar: abre con lo que el rol ya tiene y guarda por PUT", async () => {
    setup();
    await screen.findByText("Coordinador Turbo");
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    const dialog = screen.getByRole("dialog");
    expect((within(dialog).getByLabelText("Nombre") as HTMLInputElement).value).toBe("Coordinador Turbo");
    expect((within(dialog).getByLabelText("Ver los Turbo de hoy en vivo") as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText("Ver y gestionar los despachos Turbo") as HTMLInputElement).checked).toBe(false);

    fireEvent.click(within(dialog).getByLabelText("Ver y gestionar los despachos Turbo"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(calls().some((c) => c.method === "PUT")).toBe(true));
    const put = calls().find((c) => c.method === "PUT")!;
    expect(put.path).toBe("/v2/access/roles/7");
    expect(put.body.permissions).toEqual(["turbo.ver", "turbo.despachar"]);
  });

  test("si el servidor rechaza el guardado, el error se ve y el formulario queda abierto", async () => {
    setup([], (path, init) => (init?.method === "POST" ? jsonResponse({ ok: false, error: "Ya existe un rol con ese nombre" }, false) : undefined));
    await screen.findByText(/Todavía no hay roles/);
    fireEvent.click(screen.getByRole("button", { name: "Nuevo rol" }));
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Repetido" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Ya existe un rol con ese nombre")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("un rol bloqueado muestra el motivo y no ofrece Editar ni Eliminar", async () => {
    setup([{ ...ROLE, locked: "Lo tiene alguien con más accesos que vos." }]);
    await screen.findByText("Coordinador Turbo");
    expect(screen.getByText(/No lo podés modificar: Lo tiene alguien con más accesos/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Editar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Eliminar" })).toBeNull();
    expect(screen.getByRole("button", { name: "Usuarios" })).toBeInTheDocument();
  });

  test("rol del sistema: se guarda el nombre sin mandar permisos", async () => {
    setup([{ ...ROLE, is_system: true }]);
    await screen.findByText("Coordinador Turbo");
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    const dialog = screen.getByRole("dialog");
    expect((within(dialog).getByLabelText("Ver los Turbo de hoy en vivo") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(calls().some((c) => c.method === "PUT")).toBe(true));
    expect(calls().find((c) => c.method === "PUT")!.body.permissions).toBeUndefined();
  });

  test("eliminar pide confirmación y muestra el motivo si el servidor lo bloquea", async () => {
    setup([ROLE], (path, init) => (init?.method === "DELETE" ? jsonResponse({ ok: false, error: "El rol está asignado a 1 usuario. Quitáselo antes de eliminarlo." }, false) : undefined));
    await screen.findByText("Coordinador Turbo");
    (window.confirm as jest.Mock).mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));
    expect(calls().some((c) => c.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));
    expect(await screen.findByText(/asignado a 1 usuario/)).toBeInTheDocument();
  });

  // Auditoría de permisos 19-nov-2026, PAN-14: el rol también se da desde acá.
  test("usuarios del rol: darle el rol a otra persona guarda su lista con este", async () => {
    setup([ROLE], (path, init) => {
      if (path === "/v2/access/roles/7/users") return jsonResponse({ ok: true, users: [{ user_id: 42, username: "ana", first_name: "Ana", last_name: "Paz", active: true }] });
      if (path === "/v2/access/internal-users") return jsonResponse({ ok: true, users: [
        { user_id: 42, username: "ana", first_name: "Ana", last_name: "Paz", active: true },
        { user_id: 50, username: "beto", first_name: "Beto", last_name: "Sol", active: true },
      ] });
      if (path === "/v2/access/users/50/roles" && (init?.method ?? "GET") === "GET") return jsonResponse({ ok: true, role_ids: [3] });
      return undefined;
    });
    await screen.findByText("Coordinador Turbo");
    fireEvent.click(screen.getByRole("button", { name: "Usuarios" }));
    const select = (await screen.findByLabelText("Persona a la que darle el rol")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Elegir persona…", "Beto Sol · beto"]);
    fireEvent.change(select, { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Darle el rol" }));
    await waitFor(() => expect(calls().some((c) => c.method === "PUT")).toBe(true));
    const put = calls().find((c) => c.method === "PUT")!;
    expect(put.path).toBe("/v2/access/users/50/roles");
    expect(put.body).toEqual({ role_ids: [3, 7] });
  });

  test("usuarios del rol: quitar guarda la lista de esa persona sin este rol", async () => {
    setup([ROLE], (path, init) => {
      if (path === "/v2/access/roles/7/users") return jsonResponse({ ok: true, users: [{ user_id: 42, username: "ana", first_name: "Ana", last_name: "Paz", active: true }] });
      if (path === "/v2/access/users/42/roles" && (init?.method ?? "GET") === "GET") return jsonResponse({ ok: true, role_ids: [7, 9] });
      return undefined;
    });
    await screen.findByText("Coordinador Turbo");
    fireEvent.click(screen.getByRole("button", { name: "Usuarios" }));
    expect(await screen.findByText("Ana Paz")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Quitar" }));
    await waitFor(() => expect(calls().some((c) => c.method === "PUT")).toBe(true));
    const put = calls().find((c) => c.method === "PUT")!;
    expect(put.path).toBe("/v2/access/users/42/roles");
    expect(put.body).toEqual({ role_ids: [9] });
    await waitFor(() => expect(screen.queryByText("Ana Paz")).not.toBeInTheDocument());
  });
});
