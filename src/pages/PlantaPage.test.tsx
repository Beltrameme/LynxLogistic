// Planta: el escaneo con el lector de mano. Mismo patrón de mocks que
// BaulPage.test.tsx.
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import PlantaPage from "./PlantaPage";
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
    token: "tok", user: null, rol: null, username: null, userId: null, firstName: null, lastName: null,
    fullName: null, displayName: null, isAuthenticated: true, capabilities: null, capabilitiesLoading: false, permissions: null,
    adminProfile: null, mustChangePassword: false, login: () => {}, logout: () => {},
    ...overrides,
  };
}

const receipt = (id: number, tracking: number, shelf: string) => ({
  ok: true,
  delivery: { id, tracking, store: "Tienda A", receiver: "Ana", direccion: "Calle 1", postal_code: "1406", tipo_envio: "flex", is_turbo: false },
  shelf: { id: 1, code: shelf, name: `Estantería ${shelf}`, unclassified: false, suggested: null },
  ops: { from: "COLLECTED", to: "SHELVED", transitions: [], already_here: false },
  geo: { status: "OK", retried: false },
  flex: { checked: true, status_ml: "shipped", expected: "shipped", ok: true },
  alerts: [],
});

// Cada POST queda pendiente hasta que la prueba lo suelta, como un servidor lento.
function slowServer() {
  const posts: { body: any; answer: (status: number, json: any) => void }[] = [];
  mockAuthFetch.mockImplementation((path: string, init: any = {}) => new Promise((resolve) => {
    posts.push({ body: JSON.parse(init.body), answer: (status, json) => resolve({ ok: status < 400, status, json: async () => json } as any) });
  }));
  return posts;
}

const scanInput = () => document.getElementById("planta-scan") as HTMLInputElement;
function scan(code: string) {
  fireEvent.change(scanInput(), { target: { value: code } });
  fireEvent.keyDown(scanInput(), { key: "Enter" });
}

describe("PlantaPage — Recepción", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({ capabilities: { warehouse_access: true, profile: "PICKER" }, permissions: ["deposito.ver", "deposito.estanterias", "deposito.ubicaciones", "deposito.baul", "deposito.recibir", "deposito.baul_operar", "colectas.recibir"] }));
  });

  test("el bulto que llega con el anterior en vuelo no se pierde ni se pega al anterior", async () => {
    const posts = slowServer();
    render(<PlantaPage />);
    scan("43127654321");
    // el campo se vacía en el acto
    expect(scanInput().value).toBe("");
    scan("4100002");
    expect(scanInput().value).toBe("");
    expect(screen.getByText(/En cola: 2/)).toBeInTheDocument();
    // de a uno, en orden
    expect(posts.map((p) => p.body)).toEqual([{ qr: "43127654321" }]);

    await act(async () => { posts[0].answer(200, receipt(1, 43127654321, "A1")); });
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1].body).toEqual({ tracking: "4100002" });
    await act(async () => { posts[1].answer(200, receipt(2, 4100002, "B2")); });

    await waitFor(() => expect(screen.getAllByTestId("planta-session-row")).toHaveLength(2));
    expect(screen.queryByText(/En cola/)).toBeNull();
    expect(screen.getByText(/Escaneados en esta sesión · 2/)).toBeInTheDocument();
    // la estantería en grande es la del último
    expect(screen.getAllByText("B2").length).toBeGreaterThan(0);
  });

  test("un escaneo que falla queda en la lista con su código, y el siguiente entra igual", async () => {
    const posts = slowServer();
    render(<PlantaPage />);
    scan("LP999");
    scan("4100002");
    await act(async () => { posts[0].answer(404, { ok: false, error: "No existe el envío" }); });
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1].body).toEqual({ tracking: "4100002" });
    await act(async () => { posts[1].answer(200, receipt(2, 4100002, "B2")); });

    const rows = await screen.findAllByTestId("planta-session-row");
    expect(rows).toHaveLength(2);
    expect(rows[1]).toHaveTextContent("LP999");
    expect(rows[1]).toHaveTextContent("No existe el envío");
    expect(rows[0]).toHaveTextContent("4100002");
  });
});

describe("PlantaPage — por permisos", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockAuthFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, deliveries: [] }) } as any);
  });

  test("solo «ver depósito»: no se ofrece Recepción ni las bandejas de ubicación, y abre en una bandeja de consulta", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["deposito.ver"] }));
    render(<PlantaPage />);
    expect(screen.queryByRole("button", { name: "Recepción" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pendientes de geolocalización" })).toBeNull();
    expect(screen.queryByRole("button", { name: "CP no catalogados" })).toBeNull();
    expect(screen.getByRole("button", { name: "Fuera de lugar" })).toBeInTheDocument();
    expect(scanInput()).toBeNull();
    // Nunca intenta recibir.
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalled());
    expect(mockAuthFetch.mock.calls.some(([path]) => String(path).includes("/receive"))).toBe(false);
  });

  test("«Mover a …» de Fuera de lugar solo con «recibir»; «Reconsultar» de Flex solo con «corregir ubicaciones»", async () => {
    mockAuthFetch.mockImplementation(async (path: any) => ({
      ok: true, status: 200,
      json: async () => (String(path).includes("/misplaced")
        ? { ok: true, deliveries: [{ id: 7, tracking: "T7", shelf_code: "A1", expected_shelf_code: "B2" }] }
        : String(path).includes("/flex/not-shipped")
          ? { ok: true, deliveries: [{ id: 8, tracking: "T8", status_ml: "ready_to_ship", ops_status: "IN_WAREHOUSE" }] }
          : { ok: true, deliveries: [] }),
    }) as any);
    const abrir = async (permissions: string[]) => {
      mockUseAuth.mockReturnValue(authValue({ permissions }));
      const vista = render(<PlantaPage />);
      fireEvent.click(screen.getByRole("button", { name: "Fuera de lugar" }));
      await screen.findByText("B2");
      const mover = screen.queryByRole("button", { name: "Mover a B2" });
      fireEvent.click(screen.getByRole("button", { name: /Flex/ }));
      await screen.findByText(/T8/);
      const reconsultar = screen.queryByRole("button", { name: "Reconsultar" });
      vista.unmount();
      return { mover, reconsultar };
    };
    const soloVer = await abrir(["deposito.ver"]);
    expect(soloVer.mover).toBeNull();
    expect(soloVer.reconsultar).toBeNull();
    const conTodo = await abrir(["deposito.ver", "deposito.recibir", "deposito.ubicaciones"]);
    expect(conTodo.mover).not.toBeNull();
    expect(conTodo.reconsultar).not.toBeNull();
  });

  test("«recibir» sin «corregir ubicaciones»: Recepción sí, bandejas de ubicación no", () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["deposito.ver", "deposito.recibir"] }));
    render(<PlantaPage />);
    expect(screen.getByRole("button", { name: "Recepción" })).toBeInTheDocument();
    expect(scanInput()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "CP no catalogados" })).toBeNull();
  });
});
