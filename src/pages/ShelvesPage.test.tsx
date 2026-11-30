// Nombre real del Warehouse en el detalle de estanterías (ver informe
// "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", PR 2, ajuste
// 2): con warehouseName, reemplaza el texto genérico "Depósito {id}";
// sin él (pantalla legacy /admin/deposito/estanterias), el texto viejo
// sigue exactamente igual. Mismo patrón de mocks que ReportesOperativos.test.tsx.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ShelvesPage from "./ShelvesPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({
  useAuth: jest.fn(),
}));
jest.mock("../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function authValue(overrides: Partial<ReturnType<typeof useAuth>>): ReturnType<typeof useAuth> {
  return {
    token: null,
    user: null,
    rol: null,
    username: null,
    userId: null,
    firstName: null,
    lastName: null,
    fullName: null,
    displayName: null,
    isAuthenticated: false,
    capabilities: null,
    capabilitiesLoading: false, permissions: null,
    adminProfile: null,
    mustChangePassword: false,
    login: () => {},
    logout: () => {},
    ...overrides,
  };
}

function mockShelvesResponse(warehouseId: number) {
  mockAuthFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ ok: true, shelves: [], warehouse_id: warehouseId }),
  } as any);
}

describe("ShelvesPage — identificación del Warehouse (PR 2, ajuste 2)", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({ token: "tok" }));
  });

  test("con warehouseId + warehouseName (detalle de Sistema → Warehouses): muestra el nombre real, no 'Depósito {id}'", async () => {
    mockShelvesResponse(58);
    render(<ShelvesPage warehouseId={58} warehouseName="Dropoff Araoz" />);
    await waitFor(() => expect(screen.getByText(/Dropoff Araoz/)).toBeInTheDocument());
    expect(screen.queryByText(/Depósito 58/)).not.toBeInTheDocument();

    // ?warehouse_id= explícito en la request -- no depende de defaultWarehouseId()
    const [path] = mockAuthFetch.mock.calls[0];
    expect(path).toBe("/v2/warehouse/shelves?warehouse_id=58");
  });

  test("sin warehouseName (pantalla legacy /admin/deposito/estanterias): mantiene el texto 'Depósito {id}' de siempre", async () => {
    mockShelvesResponse(1);
    render(<ShelvesPage />);
    await waitFor(() => expect(screen.getByText(/Depósito 1 ·/)).toBeInTheDocument());

    // sin warehouseId fijo, la request legacy sigue sin query (depende del
    // default del backend, comportamiento intacto)
    const [path] = mockAuthFetch.mock.calls[0];
    expect(path).toBe("/v2/warehouse/shelves");
  });
});

describe("ShelvesPage — por permisos", () => {
  const shelf = { id: 1, code: "A1", name: "Estantería A1", active: true, unclassified: false, deliveries_count: 0, zones: [], postal_codes_count: 0 };
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockAuthFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, warehouse_id: 1, shelves: [shelf] }) } as any);
  });

  test("solo «ver depósito»: consulta, sin crear, desactivar ni borrar", async () => {
    mockUseAuth.mockReturnValue(authValue({ token: "tok", permissions: ["deposito.ver"] }));
    render(<ShelvesPage />);
    expect(await screen.findByText("A1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Nueva estantería" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Desactivar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Borrar" })).toBeNull();
    expect(screen.getByRole("button", { name: "Etiqueta" })).toBeInTheDocument();
  });

  test("«administrar estanterías» (o administrar depósitos, desde Sistema → Depósitos): puede crear y borrar", async () => {
    for (const who of [{ permissions: ["deposito.ver", "deposito.estanterias"] }, { permissions: ["depositos.gestionar"] }]) {
      mockUseAuth.mockReturnValue(authValue({ token: "tok", ...(who as any) }));
      const view = render(<ShelvesPage />);
      expect(await screen.findByRole("button", { name: "Borrar" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Nueva estantería" })).toBeInTheDocument();
      view.unmount();
    }
  });
});

// Auditoría de permisos 19-nov-2026, PAN-09: «Repartir» pide armar repartos,
// y sin permiso de estanterías los códigos postales se ven pero no se cambian.
describe("ShelvesPage — acciones según permiso", () => {
  const ESTANTERIA = { id: 3, warehouse_id: 1, code: "A1", name: "Norte", sort_order: 1, active: true, unclassified: false, qr_token: "q", postal_codes_count: 2, deliveries_count: 5 };
  const pedidos: Array<{ path: string; method: string }> = [];
  beforeEach(() => {
    pedidos.length = 0;
    mockAuthFetch.mockReset();
    mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
      pedidos.push({ path, method: init.method ?? "GET" });
      const body = path.endsWith("/postal-codes") ? { ok: true, manual: ["1704", "1706"], zones: [], from_zones: [] } : { ok: true, shelves: [ESTANTERIA], warehouse_id: 1 };
      return { ok: true, status: 200, json: async () => body } as any;
    });
  });

  test("solo ver el depósito: sin Repartir, y «ver» muestra los códigos sin poder guardarlos", async () => {
    mockUseAuth.mockReturnValue(authValue({ token: "tok", permissions: ["deposito.ver"] }));
    render(<ShelvesPage />);
    await waitFor(() => expect(screen.getByText("A1")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Repartir" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "ver" }));
    const lista = (await screen.findByLabelText("Códigos postales cargados a mano")) as HTMLTextAreaElement;
    await waitFor(() => expect(lista.value).toBe("1704\n1706"));
    expect(lista.readOnly).toBe(true);
    expect(screen.queryByRole("button", { name: "Guardar CP a mano" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Vincular" })).not.toBeInTheDocument();
    expect(pedidos.some((p) => p.path === "/v2/routes/drivers")).toBe(false);
  });

  test("con estanterías y repartos: Repartir y «editar»", async () => {
    mockUseAuth.mockReturnValue(authValue({ token: "tok", permissions: ["deposito.ver", "deposito.estanterias", "recorridos.gestionar"] }));
    render(<ShelvesPage />);
    await waitFor(() => expect(screen.getByText("A1")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Repartir" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "editar" }));
    expect(await screen.findByRole("button", { name: "Guardar CP a mano" })).toBeInTheDocument();
  });
});

