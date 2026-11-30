// Catálogo reutilizable de tarifas Dropoff (ver informe "LYNX —
// Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste post-PR6:
// "Catálogo de tarifas"): el panel administra SOLO el catálogo (crear,
// editar, borrar tarifas nombradas) -- ningún listado de Warehouses acá,
// esa asignación vive en el modal de edición de cada Warehouse. Mismo
// patrón de mocks que ReportesOperativos.test.tsx / ShelvesPage.test.tsx.
import React from "react";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import DropoffTariffPanel from "./DropoffTariffPanel";
import { useAuth } from "../../context/AuthContext";
import { authFetch } from "../../lib/authFetch";

jest.mock("../../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function authValue(overrides: Partial<ReturnType<typeof useAuth>>): ReturnType<typeof useAuth> {
  return {
    token: "tok", user: null, rol: null, username: null, userId: null,
    firstName: null, lastName: null, fullName: null, displayName: null,
    isAuthenticated: true, capabilities: null, capabilitiesLoading: false, permissions: null,
    adminProfile: null, mustChangePassword: false,
    login: () => {}, logout: () => {},
    ...overrides,
  };
}

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: async () => body } as any;
}

describe("DropoffTariffPanel — catálogo (ajuste post-PR6)", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({ permissions: ["liquidaciones.ver", "liquidaciones.ajustar"] }));
  });

  test("muestra el catálogo existente, sin ningún listado de Warehouses", async () => {
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path === "/v2/dropoff-tariff/catalog") {
        return jsonResponse({
          ok: true,
          catalog: [
            { id: 1, name: "General", amount: "300.00", updated_by: "admin", updated_at: "2026-10-01", warehouses_count: 2 },
            { id: 2, name: "Premium Centro", amount: "500.00", updated_by: "admin", updated_at: "2026-10-01", warehouses_count: 0 },
          ],
        });
      }
      return jsonResponse({ ok: true });
    });

    render(<DropoffTariffPanel />);
    await waitFor(() => expect(screen.getByDisplayValue("General")).toBeInTheDocument());
    expect(screen.getByDisplayValue("Premium Centro")).toBeInTheDocument();
    expect(screen.getByDisplayValue("300.00")).toBeInTheDocument();
    expect(screen.getByText("2 Warehouse(s)")).toBeInTheDocument();
    expect(screen.getByText("sin usar")).toBeInTheDocument();

    // Nunca aparece nada de Warehouses acá (ni la palabra, fuera del
    // encabezado "En uso" / "Warehouse(s)" que solo cuenta cuántos usan
    // cada tarifa, sin listarlos por nombre).
    expect(screen.queryByRole("table")).toBeInTheDocument();
    expect(screen.queryByText(/Excepciones por Warehouse/)).not.toBeInTheDocument();
  });

  test("crear una tarifa nueva llama a POST /v2/dropoff-tariff/catalog con nombre e importe", async () => {
    let posted: any = null;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path === "/v2/dropoff-tariff/catalog" && (!opts || opts.method === undefined)) {
        return jsonResponse({ ok: true, catalog: [] });
      }
      if (path === "/v2/dropoff-tariff/catalog" && opts?.method === "POST") {
        posted = JSON.parse(opts.body);
        return jsonResponse({ ok: true, id: 9, catalog: [{ id: 9, name: posted.name, amount: String(posted.amount.toFixed(2)), updated_by: "admin", updated_at: "x", warehouses_count: 0 }] });
      }
      return jsonResponse({ ok: true });
    });

    render(<DropoffTariffPanel />);
    await waitFor(() => expect(screen.getByText(/Todavía no hay ninguna tarifa/)).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText("General"), { target: { value: "Premium Centro" } });
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear tarifa" }));

    await waitFor(() => expect(posted).toEqual({ name: "Premium Centro", amount: 500 }));
    await waitFor(() => expect(screen.getByText(/«Premium Centro» creada/)).toBeInTheDocument());
  });

  test("editar una tarifa existente llama a PUT /v2/dropoff-tariff/catalog/:id con nombre e importe actualizados", async () => {
    let putCall: any = null;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path === "/v2/dropoff-tariff/catalog" && opts?.method === "GET") {
        return jsonResponse({ ok: true, catalog: [{ id: 1, name: "General", amount: "300.00", updated_by: "admin", updated_at: "x", warehouses_count: 1 }] });
      }
      if (path === "/v2/dropoff-tariff/catalog/1" && opts?.method === "PUT") {
        putCall = JSON.parse(opts.body);
        return jsonResponse({ ok: true, catalog: [{ id: 1, name: putCall.name, amount: String(putCall.amount.toFixed(2)), updated_by: "admin", updated_at: "x", warehouses_count: 1 }] });
      }
      return jsonResponse({ ok: true });
    });

    render(<DropoffTariffPanel />);
    await waitFor(() => expect(screen.getByDisplayValue("General")).toBeInTheDocument());

    const row = screen.getByDisplayValue("General").closest("tr")!;
    fireEvent.change(within(row).getByDisplayValue("300.00"), { target: { value: "350" } });
    fireEvent.click(within(row).getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(putCall).toEqual({ name: "General", amount: 350 }));
  });

  test("eliminar una tarifa sin uso llama a DELETE; una tarifa en uso muestra el error del backend sin romper la lista", async () => {
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path === "/v2/dropoff-tariff/catalog" && opts?.method === "GET") {
        return jsonResponse({
          ok: true,
          catalog: [
            { id: 1, name: "Sin uso", amount: "10.00", updated_by: "admin", updated_at: "x", warehouses_count: 0 },
            { id: 2, name: "En uso", amount: "20.00", updated_by: "admin", updated_at: "x", warehouses_count: 1 },
          ],
        });
      }
      if (path === "/v2/dropoff-tariff/catalog/1" && opts?.method === "DELETE") {
        return jsonResponse({ ok: true, catalog: [{ id: 2, name: "En uso", amount: "20.00", updated_by: "admin", updated_at: "x", warehouses_count: 1 }] });
      }
      if (path === "/v2/dropoff-tariff/catalog/2" && opts?.method === "DELETE") {
        return jsonResponse({ ok: false, error: "No se puede eliminar: 1 Warehouse(s) todavía la tienen asignada (Dropoff Araoz). Asignales otra tarifa primero." }, false);
      }
      return jsonResponse({ ok: true });
    });
    jest.spyOn(window, "confirm").mockReturnValue(true);

    render(<DropoffTariffPanel />);
    await waitFor(() => expect(screen.getByDisplayValue("Sin uso")).toBeInTheDocument());

    const sinUsoRow = screen.getByDisplayValue("Sin uso").closest("tr")!;
    fireEvent.click(within(sinUsoRow).getByRole("button", { name: "Eliminar" }));
    await waitFor(() => expect(screen.getByText(/«Sin uso» eliminada/)).toBeInTheDocument());

    const enUsoRow = screen.getByDisplayValue("En uso").closest("tr")!;
    fireEvent.click(within(enUsoRow).getByRole("button", { name: "Eliminar" }));
    await waitFor(() => expect(screen.getByText(/No se puede eliminar/)).toBeInTheDocument());
    // La fila sigue ahí -- el borrado rechazado no la hizo desaparecer.
    expect(screen.getByDisplayValue("En uso")).toBeInTheDocument();
  });

  // Auditoría de permisos 19-nov-2026, PAN-15: con solo ver, es de consulta.
  test("con solo ver Liquidaciones: sin crear, guardar ni eliminar", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["liquidaciones.ver"] }));
    mockAuthFetch.mockResolvedValue({ ok: true, json: async () => ({ ok: true, catalog: [{ id: 1, name: "General", amount: "10.00", updated_by: "admin", updated_at: "x", warehouses_count: 0 }] }) } as any);
    render(<DropoffTariffPanel />);
    expect(await screen.findByText(/Solo consulta/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Crear tarifa" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Guardar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Eliminar" })).not.toBeInTheDocument();
  });
});
