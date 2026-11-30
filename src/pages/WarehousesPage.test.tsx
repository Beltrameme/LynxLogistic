// Geolocalización de Warehouses (ver informe "LYNX — Multi-Warehouse,
// Dropoffs, Pickers y Estanterías", PR 6): el listado distingue
// geolocalizado/sin coordenadas, y el flujo buscar -> elegir pin -> confirmar
// guarda vía PUT /v2/warehouses/:id con latitude/longitude. Mismo patrón de
// mocks que ShelvesPage.test.tsx / DropoffTariffPanel.test.tsx.
import React from "react";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import WarehousesPage from "./WarehousesPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));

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

describe("WarehousesPage — geolocalización (PR 6)", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({}));
  });

  test("la lista distingue geolocalizado (con lat/lng) de sin coordenadas", async () => {
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path === "/v2/warehouses") {
        return jsonResponse({
          ok: true,
          warehouses: [
            { id: 1, name: "Dropoff Con Geo", type: "DROPOFF", address: "Araoz 123", postal_code: "1414", latitude: -34.58, longitude: -58.43, active: true, shelves_count: 0 },
            { id: 2, name: "Dropoff Sin Geo", type: "DROPOFF", address: "Sin dirección aún", postal_code: null, latitude: null, longitude: null, active: true, shelves_count: 0 },
          ],
        });
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Dropoff Con Geo")).toBeInTheDocument());

    const rows = screen.getAllByRole("row").filter((r) => r.textContent?.includes("Dropoff"));
    const conGeo = rows.find((r) => r.textContent?.includes("Dropoff Con Geo"))!;
    const sinGeo = rows.find((r) => r.textContent?.includes("Dropoff Sin Geo"))!;
    expect(conGeo.textContent).toMatch(/geolocalizado/);
    expect(sinGeo.textContent).toMatch(/sin coordenadas/);
  });

  test("Geolocalizar: buscar, elegir el candidato y confirmar guarda latitude/longitude vía PUT", async () => {
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path === "/v2/warehouses") {
        return jsonResponse({
          ok: true,
          warehouses: [{ id: 7, name: "Dropoff Araoz", type: "DROPOFF", address: "Araoz 123", postal_code: "1414", latitude: null, longitude: null, active: true, shelves_count: 0 }],
        });
      }
      if (path === "/v2/warehouses/7/pickers") return jsonResponse({ ok: true, pickers: [] });
      if (path.startsWith("/v2/warehouse/shelves")) return jsonResponse({ ok: true, shelves: [], warehouse_id: 7 });
      if (path.startsWith("/v2/deliveries/geo/search")) {
        return jsonResponse({
          ok: true,
          candidates: [{ latitude: -34.5875, longitude: -58.4371, displayName: "Araoz 123, CABA", address: "Araoz 123", postalCode: "1414", locality: "CABA", province: "Buenos Aires", providerMetadata: null, confidence: { level: "high", reasons: [] } }],
        });
      }
      if (path === "/v2/warehouses/7" && opts?.method === "PUT") {
        const body = JSON.parse(opts.body);
        expect(body).toEqual({ latitude: -34.5875, longitude: -58.4371 });
        return jsonResponse({ ok: true, warehouse: { id: 7, name: "Dropoff Araoz", type: "DROPOFF", address: "Araoz 123", postal_code: "1414", latitude: -34.5875, longitude: -58.4371, active: true, shelves_count: 0 } });
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Dropoff Araoz")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Ver detalle" }));
    await waitFor(() => expect(screen.getByText(/sin coordenadas/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Geolocalizar" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Geolocalizar Warehouse" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /Buscar/ }));
    await waitFor(() => expect(screen.getByText(/Pin: -34.58750, -58.43710/)).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Confirmar ubicación" }));
    // El modal se cierra y el detalle refleja las coordenadas recién
    // guardadas -- la vista de detalle no muestra el aviso flash (no lo
    // mostraba antes de PR 6 tampoco), así que se confirma por acá.
    await waitFor(() => expect(screen.getByText(/📍 -34.58750, -58.43710/)).toBeInTheDocument());
    expect(screen.queryByRole("heading", { name: "Geolocalizar Warehouse" })).not.toBeInTheDocument();

    const putCall = mockAuthFetch.mock.calls.find(([p, o]: any) => p === "/v2/warehouses/7" && o?.method === "PUT");
    expect(putCall).toBeTruthy();
    expect(JSON.parse((putCall as any)[1].body)).toEqual({ latitude: -34.5875, longitude: -58.4371 });
  });
});

// Eliminación de Warehouses (ver informe "LYNX — Multi-Warehouse, Dropoffs,
// Pickers y Estanterías", cierre de navegación + eliminación): el backend
// decide qué se puede borrar (actividad/dependencias reales); acá solo se
// prueba que la Web confirme la intención, llame a DELETE, y muestre los
// blockers del backend igual que ya hace Desactivar. Larrazabal (id=1)
// nunca muestra el botón -- doble protección, el backend también lo frena.
describe("WarehousesPage — eliminar Warehouse", () => {
  let confirmSpy: jest.SpyInstance;
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({}));
  });
  afterEach(() => confirmSpy?.mockRestore());

  test("Eliminar sin dependencias: confirma, llama DELETE y refresca la lista", async () => {
    confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
    let deleted = false;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path === "/v2/warehouses") {
        return jsonResponse({
          ok: true,
          warehouses: deleted ? [] : [{ id: 9, name: "Dropoff Vacío", type: "DROPOFF", address: null, postal_code: null, latitude: null, longitude: null, active: true, shelves_count: 0 }],
        });
      }
      if (path === "/v2/warehouses/9" && opts?.method === "DELETE") {
        deleted = true;
        return jsonResponse({ ok: true, deleted: "Dropoff Vacío" });
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Dropoff Vacío")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));
    expect(confirmSpy).toHaveBeenCalled();

    await waitFor(() => expect(screen.getByText(/Dropoff Vacío eliminado/)).toBeInTheDocument());
    const deleteCall = mockAuthFetch.mock.calls.find(([p, o]: any) => p === "/v2/warehouses/9" && o?.method === "DELETE");
    expect(deleteCall).toBeTruthy();
  });

  test("cancelar la confirmación no llama a DELETE", async () => {
    confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(false);
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path === "/v2/warehouses") {
        return jsonResponse({ ok: true, warehouses: [{ id: 9, name: "Dropoff Vacío", type: "DROPOFF", address: null, postal_code: null, latitude: null, longitude: null, active: true, shelves_count: 0 }] });
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Dropoff Vacío")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));

    expect(mockAuthFetch.mock.calls.some(([p, o]: any) => p === "/v2/warehouses/9" && o?.method === "DELETE")).toBe(false);
  });

  test("Eliminar bloqueado por el backend: muestra los blockers, no la lista vacía", async () => {
    confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path === "/v2/warehouses") {
        return jsonResponse({ ok: true, warehouses: [{ id: 9, name: "Dropoff Con Historia", type: "DROPOFF", address: null, postal_code: null, latitude: null, longitude: null, active: true, shelves_count: 2 }] });
      }
      if (path === "/v2/warehouses/9" && opts?.method === "DELETE") {
        return {
          ok: false,
          json: async () => ({
            ok: false,
            error: "No se puede eliminar: tiene actividad o dependencias que hay que conservar. Usá Desactivar en su lugar.",
            blockers: ["2 estantería(s) todavía cargada(s) -- hay que borrarlas primero", "14 evento(s) de recepción histórica"],
          }),
        } as any;
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Dropoff Con Historia")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));

    await waitFor(() => expect(screen.getByText(/No se puede eliminar/)).toBeInTheDocument());
    expect(screen.getByText(/estantería\(s\) todavía cargada\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/evento\(s\) de recepción histórica/)).toBeInTheDocument();
    expect(screen.getByText("Dropoff Con Historia")).toBeInTheDocument();
  });

  test("Larrazabal (id=1) no muestra el botón Eliminar", async () => {
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path === "/v2/warehouses") {
        return jsonResponse({ ok: true, warehouses: [{ id: 1, name: "Depósito principal", type: "CROSSDOCK", address: null, postal_code: null, latitude: null, longitude: null, active: true, shelves_count: 3 }] });
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Depósito principal")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Eliminar" })).not.toBeInTheDocument();
    // Las otras acciones siguen disponibles -- solo Eliminar está protegido.
    expect(screen.getByRole("button", { name: "Desactivar" })).toBeInTheDocument();
  });
});

// Asignación de tarifa desde el modal de edición (ver informe "LYNX —
// Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste post-PR6:
// "Catálogo de tarifas"): el selector solo aparece para un Warehouse
// DROPOFF y un usuario con liquidaciones.ajustar -- un Crossdock nunca lo muestra,
// y sin ese permiso tampoco (coherente con que el backend igual lo
// rechazaría con 403).
describe("WarehousesPage — asignación de tarifa Dropoff desde el modal de edición", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
  });

  test("Dropoff + liquidaciones.ajustar: el selector aparece, carga el catálogo, y guardar manda dropoff_tariff_id", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["liquidaciones.ver", "liquidaciones.ajustar"] }));
    let putBody: any = null;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path === "/v2/warehouses" && (!opts || opts.method === "GET")) {
        return jsonResponse({
          ok: true,
          warehouses: [{ id: 1953, name: "Drop Off Araoz", type: "DROPOFF", address: "Araoz 123", postal_code: "1414", latitude: -34.58, longitude: -58.43, active: true, shelves_count: 0, dropoff_tariff_id: null }],
        });
      }
      if (path === "/v2/dropoff-tariff/catalog") {
        return jsonResponse({ ok: true, catalog: [{ id: 407, name: "General", amount: "300.00", updated_by: "admin", updated_at: "x", warehouses_count: 1 }] });
      }
      if (path === "/v2/warehouses/1953" && opts?.method === "PUT") {
        putBody = JSON.parse(opts.body);
        return jsonResponse({ ok: true, warehouse: { id: 1953, name: "Drop Off Araoz", type: "DROPOFF", address: "Araoz 123", postal_code: "1414", latitude: -34.58, longitude: -58.43, active: true, shelves_count: 0, dropoff_tariff_id: 407 } });
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Drop Off Araoz")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    await waitFor(() => expect(screen.getByText("Tarifa de recepción")).toBeInTheDocument());

    await waitFor(() => expect(screen.getByText(/General — \$300.00/)).toBeInTheDocument());
    fireEvent.change(screen.getByDisplayValue("Sin tarifa asignada"), { target: { value: "407" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(putBody).toMatchObject({ dropoff_tariff_id: 407 }));
  });

  test("Dropoff SIN liquidaciones.ajustar: el selector de tarifa no aparece", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["depositos.gestionar"] }));
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path === "/v2/warehouses") {
        return jsonResponse({ ok: true, warehouses: [{ id: 1953, name: "Drop Off Araoz", type: "DROPOFF", address: "Araoz 123", postal_code: "1414", latitude: -34.58, longitude: -58.43, active: true, shelves_count: 0, dropoff_tariff_id: null }] });
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Drop Off Araoz")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: /Editar/ })).toBeInTheDocument());
    expect(screen.queryByText("Tarifa de recepción")).not.toBeInTheDocument();
    expect(mockAuthFetch.mock.calls.some(([p]: any) => p === "/v2/dropoff-tariff/catalog")).toBe(false);
  });

  test("Crossdock, aunque pueda asignar tarifas: nunca muestra el selector de tarifa", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["liquidaciones.ver", "liquidaciones.ajustar"] }));
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path === "/v2/warehouses") {
        return jsonResponse({ ok: true, warehouses: [{ id: 1, name: "Depósito principal", type: "CROSSDOCK", address: null, postal_code: null, latitude: null, longitude: null, active: true, shelves_count: 3, dropoff_tariff_id: null }] });
      }
      return jsonResponse({ ok: true });
    });

    render(<WarehousesPage />);
    await waitFor(() => expect(screen.getByText("Depósito principal")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: /Editar/ })).toBeInTheDocument());
    expect(screen.queryByText("Tarifa de recepción")).not.toBeInTheDocument();
  });
});
