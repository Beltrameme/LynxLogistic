// Colectas mixtas Store + Dropoff desde la Web (ver informe "LYNX —
// Multi-Warehouse, Dropoffs, Pickers y Estanterías", PR 6): el armado de un
// recorrido PICKUP permite combinar paradas de ambos orígenes en el mismo
// recorrido, y el Crossdock de destino se elige entre los Warehouses
// activos (nunca hardcodeado). Mismo patrón de mocks que ShelvesPage.test.tsx.
import React from "react";
import { act, render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import RoutesPage from "./RoutesPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
// react-router-dom v7 no resuelve bajo el jest de este repo (ver
// AdminSidebar.test.tsx): mock virtual, la pantalla solo usa useNavigate.
jest.mock("react-router-dom", () => ({ useNavigate: () => jest.fn() }), { virtual: true });

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function authValue(overrides: Partial<ReturnType<typeof useAuth>>): ReturnType<typeof useAuth> {
  return {
    token: "tok", user: null, rol: null, username: null, userId: null,
    firstName: null, lastName: null, fullName: null, displayName: null,
    isAuthenticated: true, capabilities: null, capabilitiesLoading: false, permissions: ["recorridos.ver", "recorridos.gestionar", "colectas.ver", "colectas.gestionar", "colectas.fijas", "turbo.ver", "turbo.despachar"],
    adminProfile: null, mustChangePassword: false,
    login: () => {}, logout: () => {},
    ...overrides,
  };
}

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: async () => body } as any;
}

const CROSSDOCK = { id: 1, name: "Depósito principal", type: "CROSSDOCK", address: null, latitude: null, longitude: null, postal_code: null, active: true, shelves_count: 0 };
const DROPOFF = { id: 9, name: "Dropoff Araoz", type: "DROPOFF", address: "Araoz 123", latitude: -34.5875, longitude: -58.4371, postal_code: "1414", active: true, shelves_count: 0 };
const DROPOFF_SIN_GEO = { id: 10, name: "Dropoff Sin Geolocalizar", type: "DROPOFF", address: null, latitude: null, longitude: null, postal_code: null, active: true, shelves_count: 0 };
const STORE = { id: 5, nombre_fantasia: "Tienda Test", direccion: "Calle Test 1", codigo_postal: "1000" };

describe("RoutesPage — colectas mixtas Store + Dropoff (PR 6)", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({}));
  });

  test("agrega una parada Store y una Dropoff en el mismo recorrido, preselecciona el único Crossdock, y el submit manda ambos orígenes + el destino", async () => {
    let postedBody: any = null;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
      if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [STORE] });
      if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
      if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [CROSSDOCK, DROPOFF] });
      if (path === "/v2/routes" && opts?.method === "POST") {
        postedBody = JSON.parse(opts.body);
        return jsonResponse({ ok: true, route: { id: 42, stops: [] } });
      }
      if (path === "/v2/routes/42") return jsonResponse({ ok: true, route: { id: 42, type: "PICKUP", status: "PLANNED", warehouse_id: 1, qr_token: "x", notes: null, driver: null, stops: [] } });
      return jsonResponse({ ok: true });
    });

    render(<RoutesPage />);
    const nuevoBtn = await screen.findByRole("button", { name: "Nuevo recorrido" });
    fireEvent.click(nuevoBtn);

    await screen.findByRole("heading", { name: "Nuevo recorrido" });

    // Destino: con un solo Crossdock activo, se preselecciona solo -- nunca
    // queda hardcodeado el id 1 en el código, se lee de /v2/warehouses.
    await waitFor(() => {
      const destinoSelect = screen.getByText("Destino (Crossdock)").closest("label")!.querySelector("select") as HTMLSelectElement;
      expect(destinoSelect.value).toBe("1");
    });

    // Parada Store (el panel Store se renderiza antes que el de Dropoff).
    const storeSelect = screen.getAllByRole("combobox").find((el) => within(el).queryByText("Tienda…")) as HTMLSelectElement;
    fireEvent.change(storeSelect, { target: { value: "5" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Agregar" })[0]);

    // Parada Dropoff.
    await waitFor(() => expect(screen.getByText(/Paradas en orden · 1/)).toBeInTheDocument());
    const dropoffSelect = screen.getAllByRole("combobox").find((el) => within(el).queryByText("Dropoff…")) as HTMLSelectElement;
    fireEvent.change(dropoffSelect, { target: { value: "9" } });
    const agregarBtns = screen.getAllByRole("button", { name: "Agregar" });
    fireEvent.click(agregarBtns[agregarBtns.length - 1]);

    await waitFor(() => expect(screen.getByText(/Paradas en orden · 2/)).toBeInTheDocument());
    expect(screen.getByText(/Retiro · Tienda Test/)).toBeInTheDocument();
    expect(screen.getByText(/Retiro · Dropoff Araoz \(Dropoff\)/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Crear recorrido" }));
    await waitFor(() => expect(postedBody).not.toBeNull());

    expect(postedBody.warehouse_id).toBe(1);
    expect(postedBody.stops).toEqual([
      { type: "PICKUP", store_id: 5, window_seq: 1 },
      { type: "PICKUP", warehouse_id: 9 },
    ]);
  });

  // Un Dropoff puede existir sin geolocalizar, pero no se ofrece como
  // origen de colecta (ver informe "LYNX — Multi-Warehouse, Dropoffs,
  // Pickers y Estanterías", cierre de PR 6) -- el backend lo rechazaría
  // igual, pero no tiene sentido ofrecerlo en el selector para que el
  // operador se encuentre con un 400 recién al crear.
  test("un Dropoff sin dirección/coordenadas no aparece en el selector de origen, y se avisa que existe", async () => {
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
      if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [STORE] });
      if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
      if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [CROSSDOCK, DROPOFF, DROPOFF_SIN_GEO] });
      return jsonResponse({ ok: true });
    });

    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo recorrido" }));
    await screen.findByRole("heading", { name: "Nuevo recorrido" });

    await waitFor(() => {
      const dropoffSelect = screen.getAllByRole("combobox").find((el) => within(el).queryByText("Dropoff…")) as HTMLSelectElement;
      expect(within(dropoffSelect).queryByText(/Dropoff Araoz/)).toBeInTheDocument();
      expect(within(dropoffSelect).queryByText(/Dropoff Sin Geolocalizar/)).not.toBeInTheDocument();
    });
    expect(screen.getByText(/1 Dropoff\(s\) sin geolocalizar no se muestran acá/)).toBeInTheDocument();
  });
});

// «Agregar todas» y el ruteo simple (pedido de Nico, 21-oct): todo lo
// filtrado entra de una, y «Ordenar recorrido» lo ordena desde el depósito.
describe("RoutesPage — agregar todas y ordenar el reparto", () => {
  const DEPOSITO = { ...CROSSDOCK, address: "Av. Larrazábal 2136", latitude: -34.6589, longitude: -58.4938 };
  // Sobre una misma latitud, cada vez más lejos del depósito; llegan mezclados.
  const env = (id: number, lng: number) => ({ id, tracking: `T${id}`, nombre_destinatario: `Dest ${id}`, direccion: `Calle ${id}`, codigo_postal: "1440", localidad: "CABA", seller: "S", ops_status: "SHELVED", shelf_code: "C-01", latitude: -34.6589, longitude: lng });
  const ATTACHABLE = [env(3, -58.40), env(1, -58.48), env(4, -58.38), env(2, -58.45), { ...env(5, 0), direccion: "Sin GPS 5", latitude: null, longitude: null }];

  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({}));
  });

  test("agrega todas las filtradas y las ordena desde el depósito; las sin ubicación quedan al final", async () => {
    let postedBody: any = null;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
      if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [STORE] });
      if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
      if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [DEPOSITO] });
      if (path.startsWith("/v2/routes/attachable")) return jsonResponse({ ok: true, deliveries: ATTACHABLE });
      if (path === "/v2/warehouse/shelves") return jsonResponse({ ok: true, shelves: [] });
      if (path === "/v2/routes" && opts?.method === "POST") {
        postedBody = JSON.parse(opts.body);
        return jsonResponse({ ok: true, route: { id: 77, stops: [] } });
      }
      if (path === "/v2/routes/77") return jsonResponse({ ok: true, route: { id: 77, type: "DELIVERY", status: "PLANNED", warehouse_id: 1, qr_token: "x", notes: null, driver: null, stops: [] } });
      return jsonResponse({ ok: true });
    });

    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo recorrido" }));
    await screen.findByRole("heading", { name: "Nuevo recorrido" });
    const tipo = screen.getAllByRole("combobox").find((el) => (el as HTMLSelectElement).value === "PICKUP") as HTMLSelectElement;
    fireEvent.change(tipo, { target: { value: "DELIVERY" } });

    fireEvent.click(await screen.findByRole("button", { name: "Agregar todas (5)" }));
    await waitFor(() => expect(screen.getByText(/Paradas en orden · 5/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Agregar todas (0)" })).toBeDisabled();
    // El mapa se crea recién cuando se pide.
    expect(screen.queryByTestId("route-planner")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Mapa y orden de las paradas" }));
    expect(screen.getByText(/1 sin ubicación/)).toBeInTheDocument();

    // Inicio: el depósito (preseleccionado); fin: donde termine.
    expect((screen.getByLabelText("Inicio") as HTMLSelectElement).value).toBe("wh:1");
    expect((screen.getByLabelText("Fin") as HTMLSelectElement).value).toBe("free");
    fireEvent.click(screen.getByRole("button", { name: "Ordenar recorrido" }));
    await waitFor(() => expect(screen.getByText(/Ordenado: .* km → .* km en línea recta\. 1 parada\(s\) sin ubicación quedaron al final\./)).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Crear recorrido" }));
    await waitFor(() => expect(postedBody).not.toBeNull());
    expect(postedBody.stops).toEqual([1, 2, 3, 4, 5].map((id) => ({ type: "DELIVERY", delivery_ids: [id] })));
  });

  // Auditoría (24-oct): ordenar por calles espera la matriz de Valhalla unos
  // segundos y la lista sigue editable. Si mientras tanto se quita una parada,
  // el orden calculado es de otra lista: no se aplica (antes rompía el modal
  // con un TypeError) y se pide ordenar de nuevo.
  test("si la lista cambia mientras se ordena por calles, no se aplica un orden viejo", async () => {
    let postedBody: any = null;
    let resolveMatrix: (v: any) => void = () => {};
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
      if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [] });
      if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
      if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [DEPOSITO] });
      if (path.startsWith("/v2/routes/attachable")) return jsonResponse({ ok: true, deliveries: ATTACHABLE });
      if (path === "/v2/warehouse/shelves") return jsonResponse({ ok: true, shelves: [] });
      if (path === "/v2/routes/street/matrix") return new Promise((r) => { resolveMatrix = r; });
      if (path === "/v2/routes" && opts?.method === "POST") { postedBody = JSON.parse(opts.body); return jsonResponse({ ok: true, route: { id: 78, stops: [] } }); }
      return jsonResponse({ ok: true });
    });
    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo recorrido" }));
    await screen.findByRole("heading", { name: "Nuevo recorrido" });
    const tipo = screen.getAllByRole("combobox").find((el) => (el as HTMLSelectElement).value === "PICKUP") as HTMLSelectElement;
    fireEvent.change(tipo, { target: { value: "DELIVERY" } });
    fireEvent.click(await screen.findByRole("button", { name: "Agregar todas (5)" }));
    fireEvent.click(await screen.findByRole("button", { name: "Mapa y orden de las paradas" }));
    fireEvent.click(screen.getByRole("button", { name: "Ordenar recorrido" }));
    await screen.findByText("Ordenando por calles…");

    // Mientras llega la matriz, se quita la primera parada de la lista.
    fireEvent.click(screen.getAllByRole("button", { name: "✕" })[0]);
    await waitFor(() => expect(screen.getByText(/Paradas en orden · 4/)).toBeInTheDocument());
    // 4 ubicadas + el depósito: todo a 1 minuto de todo.
    const n = 5;
    const fila = (i: number) => Array.from({ length: n }, (_, j) => (i === j ? 0 : 60));
    await act(async () => { resolveMatrix(jsonResponse({ ok: true, seconds: Array.from({ length: n }, (_, i) => fila(i)), km: Array.from({ length: n }, (_, i) => fila(i)) })); });

    await screen.findByText(/La lista de paradas cambió mientras se ordenaba/);
    expect(screen.getByText(/Paradas en orden · 4/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Crear recorrido" }));
    await waitFor(() => expect(postedBody).not.toBeNull());
    // Las 4 que quedaron, en el orden en que estaban (sin la Calle 3 quitada).
    expect(postedBody.stops).toEqual([1, 4, 2, 5].map((id) => ({ type: "DELIVERY", delivery_ids: [id] })));
  });

  // Auditoría (24-oct): seleccionar texto arrastrando hasta el velo cerraba
  // el modal (y se perdía el recorrido a medio armar).
  test("arrastrar una selección desde un campo hasta el velo no cierra el modal; un toque en el velo sí", async () => {
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
      if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [] });
      if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
      if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [DEPOSITO] });
      return jsonResponse({ ok: true });
    });
    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo recorrido" }));
    const titulo = await screen.findByRole("heading", { name: "Nuevo recorrido" });
    const velo = titulo.closest("[style*=\"position: fixed\"]") as HTMLElement;
    const campo = screen.getAllByRole("combobox")[0];
    fireEvent.mouseDown(campo);
    fireEvent.mouseUp(velo);
    fireEvent.click(velo);
    expect(screen.getByRole("heading", { name: "Nuevo recorrido" })).toBeInTheDocument();
    fireEvent.mouseDown(velo);
    fireEvent.click(velo);
    expect(screen.queryByRole("heading", { name: "Nuevo recorrido" })).toBeNull();
  });

  test("si el depósito del recorrido no tiene coordenadas, no arranca en un Dropoff: queda sin inicio y avisa", async () => {
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
      if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [] });
      if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
      if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [CROSSDOCK, DROPOFF] });
      if (path.startsWith("/v2/routes/attachable")) return jsonResponse({ ok: true, deliveries: ATTACHABLE });
      if (path === "/v2/warehouse/shelves") return jsonResponse({ ok: true, shelves: [] });
      return jsonResponse({ ok: true });
    });
    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo recorrido" }));
    await screen.findByRole("heading", { name: "Nuevo recorrido" });
    const tipo = screen.getAllByRole("combobox").find((el) => (el as HTMLSelectElement).value === "PICKUP") as HTMLSelectElement;
    fireEvent.change(tipo, { target: { value: "DELIVERY" } });
    fireEvent.click(await screen.findByRole("button", { name: "Agregar todas (5)" }));
    fireEvent.click(await screen.findByRole("button", { name: "Mapa y orden de las paradas" }));
    await waitFor(() => expect((screen.getByLabelText("Inicio") as HTMLSelectElement).value).toBe("none"));
    expect(screen.getByText(/«Depósito principal» no tiene coordenadas/)).toBeInTheDocument();
  });

  test("con filtro, «Agregar todas» suma solo lo que se ve", async () => {
    mockAuthFetch.mockImplementation(async (path: string) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
      if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [] });
      if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
      if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [DEPOSITO] });
      if (path.startsWith("/v2/routes/attachable")) return jsonResponse({ ok: true, deliveries: ATTACHABLE });
      if (path === "/v2/warehouse/shelves") return jsonResponse({ ok: true, shelves: [] });
      return jsonResponse({ ok: true });
    });
    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo recorrido" }));
    await screen.findByRole("heading", { name: "Nuevo recorrido" });
    const tipo = screen.getAllByRole("combobox").find((el) => (el as HTMLSelectElement).value === "PICKUP") as HTMLSelectElement;
    fireEvent.change(tipo, { target: { value: "DELIVERY" } });
    await screen.findByRole("button", { name: "Agregar todas (5)" });
    fireEvent.change(screen.getByPlaceholderText(/Filtrar por tracking/), { target: { value: "Dest 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar todas (1)" }));
    await waitFor(() => expect(screen.getByText(/Paradas en orden · 1/)).toBeInTheDocument());
    expect(screen.getByText("Entrega · Calle 1 (1)")).toBeInTheDocument();
  });
  // Auditoría (23-oct): la lista muestra hasta 200 y el botón sumaba todo lo
  // filtrado (hasta 300); ahora suma exactamente lo que se ve y avisa los topes.
  const muchos = (n: number) => Array.from({ length: n }, (_, i) => env(1000 + i, -58.40 - i * 0.0001));
  const mockMuchos = (n: number) => mockAuthFetch.mockImplementation(async (path: string) => {
    if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
    if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [] });
    if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
    if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [DEPOSITO] });
    if (path.startsWith("/v2/routes/attachable")) return jsonResponse({ ok: true, deliveries: muchos(n) });
    if (path === "/v2/warehouse/shelves") return jsonResponse({ ok: true, shelves: [] });
    return jsonResponse({ ok: true });
  });
  const abrirReparto = async () => {
    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo recorrido" }));
    await screen.findByRole("heading", { name: "Nuevo recorrido" });
    const tipo = screen.getAllByRole("combobox").find((el) => (el as HTMLSelectElement).value === "PICKUP") as HTMLSelectElement;
    fireEvent.change(tipo, { target: { value: "DELIVERY" } });
  };

  // Re-auditoría 1-nov (N-ope-8): el alta ofrecía los no entregados y el POST
  // (sin chofer) siempre fallaba con HELD_BY_DRIVER, sin crear nada.
  test("un no entregado no se ofrece en el alta: lo tiene un chofer y entra solo con él, desde «Sumar paquetes»", async () => {
    let postedBody: any = null;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [] });
      if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [] });
      if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
      if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [DEPOSITO] });
      if (path.startsWith("/v2/routes/attachable")) return jsonResponse({ ok: true, deliveries: [...ATTACHABLE, { ...env(6, -58.42), ops_status: "NOT_DELIVERED", shelf_code: null }] });
      if (path === "/v2/warehouse/shelves") return jsonResponse({ ok: true, shelves: [] });
      if (path === "/v2/routes" && opts?.method === "POST") {
        postedBody = JSON.parse(opts.body);
        return jsonResponse({ ok: true, route: { id: 77, stops: [] } });
      }
      if (path === "/v2/routes/77") return jsonResponse({ ok: true, route: { id: 77, type: "DELIVERY", status: "PLANNED", warehouse_id: 1, qr_token: "x", notes: null, driver: null, stops: [] } });
      return jsonResponse({ ok: true });
    });
    await abrirReparto();
    await screen.findByText("T1");
    expect(screen.queryByText("T6")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Agregar todas (5)" }));
    fireEvent.click(screen.getByRole("button", { name: "Crear recorrido" }));
    await waitFor(() => expect(postedBody).not.toBeNull());
    expect(postedBody.stops.flatMap((s: { delivery_ids: number[] }) => s.delivery_ids)).not.toContain(6);
  });

  test("con más de 200 en la lista, «Agregar todas» suma las 200 que se ven y avisa", async () => {
    mockMuchos(250);
    await abrirReparto();
    fireEvent.click(await screen.findByRole("button", { name: "Agregar todas (200)" }));
    await waitFor(() => expect(screen.getByText(/Paradas en orden · 200/)).toBeInTheDocument());
    expect(screen.queryByTestId("attachable-backend-capped")).not.toBeInTheDocument();
    // Quedan 50: ahora entran todas en la lista y desaparece el aviso.
    expect(screen.getByRole("button", { name: "Agregar todas (50)" })).toBeInTheDocument();
    expect(screen.queryByTestId("attachable-list-capped")).not.toBeInTheDocument();
    expect(mockAuthFetch.mock.calls.some(([p]) => String(p).startsWith("/v2/routes/attachable?type=DELIVERY&limit=300"))).toBe(true);
  });

  test("si el backend devolvió el tope, avisa que puede haber más envíos sin listar", async () => {
    mockMuchos(300);
    await abrirReparto();
    await screen.findByRole("button", { name: "Agregar todas (200)" });
    expect(screen.getByTestId("attachable-list-capped")).toHaveTextContent("Se muestran 200 de 300");
    expect(screen.getByTestId("attachable-backend-capped")).toHaveTextContent("primeros 300");
    // Agregadas las 200, el aviso del tope sigue: el backend puede tener más.
    fireEvent.click(screen.getByRole("button", { name: "Agregar todas (200)" }));
    await waitFor(() => expect(screen.getByText(/Paradas en orden · 200/)).toBeInTheDocument());
    expect(screen.getByTestId("attachable-backend-capped")).toBeInTheDocument();
  });
});

// Detalle de un recorrido que se arma, con el mapa (Leaflet falso: el real
// viene de un CDN). Quitar una parada es UNA llamada; reordenar muestra lo
// que devolvió el PUT; en un Turbo no se ofrece la entrega antes del retiro.
describe("RoutesPage — detalle: mapa y orden de las paradas", () => {
  type FakeMarker = { tooltip: any; handlers: Record<string, () => void> };
  let markers: FakeMarker[] = [];
  const installFakeLeaflet = () => {
    markers = [];
    (window as any).L = {
      map: () => { const m: any = { setView: () => m, on: () => m, remove: () => {}, fitBounds: () => {} }; return m; },
      tileLayer: () => ({ addTo: () => {} }),
      layerGroup: () => { const g: any = { addTo: () => g, clearLayers: () => { markers.length = 0; } }; return g; },
      polyline: () => ({ addTo: () => {} }),
      divIcon: (o: any) => o,
      latLngBounds: (x: any) => x,
      marker: () => {
        const mk: any = { tooltip: null, handlers: {}, bindTooltip(t: any) { mk.tooltip = t; return mk; }, on(ev: string, fn: () => void) { mk.handlers[ev] = fn; return mk; }, addTo() { markers.push(mk); return mk; } };
        return mk;
      },
    };
  };
  const tap = (text: string) => act(() => {
    const m = markers.find((x) => (x.tooltip?.textContent ?? "").includes(text));
    if (!m) throw new Error(`no hay marcador con «${text}»`);
    m.handlers.click();
  });

  const ROW = { id: 7, type: "DELIVERY", status: "ASSIGNED", scheduled_date: "2026-10-23", driver_id: 3, driver_username: "chofer", capacity: null, load_expected_count: null, load_confirmed_count: null, stops_count: 2, deliveries_count: 3, started_at: null, completed_at: null };
  const del = (id: number, store_id: number | null = null) => ({ delivery_id: id, store_id, tracking: `T${id}`, nombre_destinatario: `Dest ${id}`, direccion: null, codigo_postal: null, ops_status: "ASSIGNED_TO_ROUTE", outcome: null, outcome_at: null });
  const dropStop = (id: number, seq: number, address: string, lng: number, dels: any[]) => ({ id, sequence: seq, type: "DELIVERY", status: "PENDING", arrived_at: null, completed_at: null, notes: null, address, postal_code: "1000", receiver_name: "R", latitude: -34.6, longitude: lng, deliveries: dels });
  const detail = (over: any = {}) => ({ ...ROW, qr_token: "q", notes: null, warehouse_id: null, driver: { username: "chofer", first_name: null, last_name: null }, stops: [dropStop(101, 1, "Calle 1", -58.40, [del(11), del(12)]), dropStop(102, 2, "Calle 2", -58.41, [del(13)])], ...over });

  const base = (path: string) => {
    if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [ROW] });
    if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [STORE] });
    if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
    if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [] });
    if (path === "/v2/routes/7/offers") return jsonResponse({ ok: true, dispatch: null, offers: [] });
    return null;
  };
  const abrirMapa = async () => {
    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Ver" }));
    fireEvent.click(await screen.findByRole("button", { name: "Mapa y orden de las paradas" }));
    await screen.findByTestId("route-planner");
  };

  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({}));
    installFakeLeaflet();
    jest.spyOn(window, "confirm").mockReturnValue(true);
  });
  afterEach(() => { delete (window as any).L; jest.restoreAllMocks(); });

  test("quitar una parada desde el mapa es UNA llamada (DELETE de la parada) y después recarga", async () => {
    let gets = 0;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      const b = base(path); if (b) return b;
      if (path === "/v2/routes/7" && (opts?.method ?? "GET") === "GET") { gets++; return jsonResponse({ ok: true, route: gets === 1 ? detail() : detail({ stops: [detail().stops[1]] }) }); }
      if (path === "/v2/routes/7/stops/101" && opts?.method === "DELETE") return jsonResponse({ ok: true, route: detail({ stops: [detail().stops[1]] }) });
      return jsonResponse({ ok: true });
    });
    await abrirMapa();
    tap("Entrega · Calle 1");
    fireEvent.click(screen.getByRole("button", { name: "Quitar" }));
    await waitFor(() => expect(gets).toBe(2));
    const deletes = mockAuthFetch.mock.calls.filter(([, o]: any) => o?.method === "DELETE").map(([p]) => p);
    expect(deletes).toEqual(["/v2/routes/7/stops/101"]);
    await waitFor(() => expect(screen.queryByText("T11")).not.toBeInTheDocument());
  });

  test("si el DELETE falla, igual recarga y el error se ve en el mapa", async () => {
    let gets = 0;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      const b = base(path); if (b) return b;
      if (path === "/v2/routes/7" && (opts?.method ?? "GET") === "GET") { gets++; return jsonResponse({ ok: true, route: detail() }); }
      if (path === "/v2/routes/7/stops/101" && opts?.method === "DELETE") return { ok: false, json: async () => ({ ok: false, error: "el recorrido está LOADED: ya no se puede armar" }) } as any;
      return jsonResponse({ ok: true });
    });
    await abrirMapa();
    tap("Entrega · Calle 1");
    fireEvent.click(screen.getByRole("button", { name: "Quitar" }));
    await screen.findByText("el recorrido está LOADED: ya no se puede armar");
    expect(gets).toBe(2);
  });

  // Re-auditoría 1-nov (N-ope-7): el servidor decía dónde quedó cada envío y el
  // panel lo descartaba.
  test("cancelar: muestra dónde quedó lo que salió del recorrido", async () => {
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      const b = base(path); if (b) return b;
      if (path === "/v2/routes/7/status" && opts?.method === "PUT") {
        return jsonResponse({ ok: true, route: detail({ status: "CANCELLED", warnings: [{ code: "LEFT_ROUTE", message: "1 al Baúl de Juan Pérez · 2 a la estantería C-01" }] }) });
      }
      if (path === "/v2/routes/7") return jsonResponse({ ok: true, route: detail() });
      return jsonResponse({ ok: true });
    });
    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Ver" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar recorrido" }));
    expect(await screen.findByTestId("route-left-notice")).toHaveTextContent("Quedó: 1 al Baúl de Juan Pérez · 2 a la estantería C-01");
  });

  test("quitar una parada desde el mapa: muestra dónde quedaron sus envíos", async () => {
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      const b = base(path); if (b) return b;
      if (path === "/v2/routes/7/stops/101" && opts?.method === "DELETE") {
        return jsonResponse({ ok: true, route: detail({ stops: [detail().stops[1]], warnings: [{ code: "LEFT_ROUTE", message: "2 a la estantería C-01" }] }) });
      }
      if (path === "/v2/routes/7") return jsonResponse({ ok: true, route: detail() });
      return jsonResponse({ ok: true });
    });
    await abrirMapa();
    tap("Entrega · Calle 1");
    fireEvent.click(screen.getByRole("button", { name: "Quitar" }));
    expect(await screen.findByTestId("route-left-notice")).toHaveTextContent("Quedó: 2 a la estantería C-01");
  });

  test("reordenar: se muestra el recorrido que devolvió el PUT; un GET que falla después no es un error de guardado", async () => {
    let gets = 0;
    let putBody: any = null;
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      const b = base(path); if (b) return b;
      if (path === "/v2/routes/7" && (opts?.method ?? "GET") === "GET") { gets++; return gets === 1 ? jsonResponse({ ok: true, route: detail() }) : ({ ok: false, json: async () => ({ ok: false, error: "Error 500" }) } as any); }
      if (path === "/v2/routes/7/stops/order" && opts?.method === "PUT") {
        putBody = JSON.parse(opts.body);
        const [s1, s2] = detail().stops;
        return jsonResponse({ ok: true, route: detail({ stops: [{ ...s2, sequence: 1 }, { ...s1, sequence: 2 }] }) });
      }
      return jsonResponse({ ok: true });
    });
    await abrirMapa();
    tap("Entrega · Calle 1");
    fireEvent.click(screen.getByRole("button", { name: "↓" }));
    await waitFor(() => expect(putBody).toEqual({ stop_ids: [102, 101] }));
    await waitFor(() => expect(screen.getByLabelText("Mover a la posición")).toHaveValue(2));
    expect(screen.queryByText("Error 500")).not.toBeInTheDocument();
    expect(markers.some((m) => m.tooltip?.textContent === "1. Entrega · Calle 2 (1)")).toBe(true);
  });

  test("Turbo: la entrega no se sube antes del retiro en su tienda (ni se manda al servidor)", async () => {
    const pick = { id: 201, sequence: 1, type: "PICKUP", status: "PENDING", arrived_at: null, completed_at: null, notes: null, store_id: 5, store_name: "Tienda Test", store_address: "Calle Test 1", cutoff_snapshot: null, window_snapshot: 1, collected_count: 0, store_ready_at: null, latitude_snapshot: -34.6, longitude_snapshot: -58.40, deliveries: [] };
    const turbo = detail({ type: "TURBO", stops: [pick, dropStop(202, 2, "Calle 9", -58.41, [del(21, 5)])] });
    mockAuthFetch.mockImplementation(async (path: string, opts: any) => {
      if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [{ ...ROW, type: "TURBO" }] });
      const b = base(path); if (b) return b;
      if (path === "/v2/routes/7" && (opts?.method ?? "GET") === "GET") return jsonResponse({ ok: true, route: turbo });
      return jsonResponse({ ok: true });
    });
    await abrirMapa();
    tap("Entrega · Calle 9");
    fireEvent.click(screen.getByRole("button", { name: "↑" }));
    await screen.findByText(/En un Turbo el retiro en Tienda Test va antes que su entrega \(parada 1\)/);
    expect(mockAuthFetch.mock.calls.some(([p, o]: any) => p === "/v2/routes/7/stops/order" && o?.method === "PUT")).toBe(false);
  });
});

// Recorridos por permisos: cada tipo de recorrido es de un módulo.
describe("RoutesPage — permisos por tipo de recorrido", () => {
  const REPARTO = { id: 31, type: "DELIVERY", status: "PLANNED", scheduled_date: "2026-11-17", driver_id: null, driver_username: null, stops_count: 0, stops_done: 0 };
  const mockLista = () => mockAuthFetch.mockImplementation(async (path: string) => {
    if (path.startsWith("/v2/routes?")) return jsonResponse({ ok: true, routes: [REPARTO] });
    if (path === "/v2/routes/stores") return jsonResponse({ ok: true, stores: [] });
    if (path === "/v2/routes/drivers") return jsonResponse({ ok: true, drivers: [] });
    if (path === "/v2/warehouses") return jsonResponse({ ok: true, warehouses: [] });
    return jsonResponse({ ok: true });
  });
  const tiposDelFiltro = () => Array.from((screen.getAllByRole("combobox")[0] as HTMLSelectElement).options).map((o) => o.value);

  beforeEach(() => { mockAuthFetch.mockReset(); });

  test("con solo recorridos.ver no se ofrece crear y el filtro trae solo Reparto", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["recorridos.ver"] }));
    mockLista();
    render(<RoutesPage />);
    await screen.findByRole("button", { name: "Ver" });
    expect(screen.queryByRole("button", { name: "Nuevo recorrido" })).toBeNull();
    expect(tiposDelFiltro()).toEqual(["", "DELIVERY"]);
  });

  test("con recorridos.gestionar se crea solo Reparto", async () => {
    mockUseAuth.mockReturnValue(authValue({ permissions: ["recorridos.ver", "recorridos.gestionar"] }));
    mockLista();
    render(<RoutesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo recorrido" }));
    await screen.findByRole("heading", { name: "Nuevo recorrido" });
    const tipo = screen.getAllByRole("combobox").find((el) => (el as HTMLSelectElement).value === "DELIVERY" && (el as HTMLSelectElement).options.length === 1);
    expect(tipo).toBeTruthy();
  });
});
