// Choferes en vivo: menú de capas, panel «Ver:» con búsqueda y filtros, mapa
// y lista sincronizados (ficha de lo elegido), y el foco en el recorrido de
// un chofer; vistas armadas y puntos agrupados al alejar el zoom. Leaflet
// falso (el real viene de un CDN).
import React from "react";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import MapaChoferesPage from "./MapaChoferesPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;
// react-router-dom v7 no resuelve bajo el jest de este repo (ver
// AdminSidebar.test.tsx): mock virtual, la pantalla solo usa useNavigate.
const mockNavigate = jest.fn();
jest.mock("react-router-dom", () => ({ useNavigate: () => mockNavigate }), { virtual: true });

type Shape = { kind: string; tooltip: string; latlng: any; opts: any; handlers: Record<string, () => void> };
type Group = { shapes: Shape[]; onMap: boolean };
let groups: Group[];
let map: any;
let zoomActual: number;
let alMapa: Record<string, () => void>;
// Todo lo que se creó (aunque después se haya borrado): para contar redibujos.
let creados: Shape[];

function installFakeLeaflet() {
  groups = [];
  zoomActual = 10;
  alMapa = {};
  creados = [];
  const shape = (kind: string) => (latlng: any, opts: any = {}) => {
    const s: any = { kind, latlng, opts, tooltip: "", handlers: {},
      bindTooltip(t: any) { s.tooltip = t?.textContent ?? String(t); return s; },
      on(ev: string, fn: () => void) { s.handlers[ev] = fn; return s; }, bringToFront() {},
      addTo(g: Group) { g.shapes.push(s); return s; } };
    creados.push(s);
    return s;
  };
  map = {
    setView: jest.fn(() => map), fitBounds: jest.fn(), getZoom: () => zoomActual,
    on: (ev: string, fn: () => void) => { alMapa[ev] = fn; },
    off: jest.fn(() => { alMapa = {}; }), remove: jest.fn(),
    // Proyección de juguete: a zoom 10, 0,0001° son 10 px (una celda del
    // agrupado son 44): solo se agrupan los puntos casi en el mismo lugar.
    project: (ll: [number, number], z: number) => ({ x: ll[1] * 1e5 * 2 ** (z - 10), y: -ll[0] * 1e5 * 2 ** (z - 10) }),
    hasLayer: (g: Group) => g.onMap, removeLayer: (g: Group) => { g.onMap = false; },
  };
  (window as any).L = {
    map: () => map,
    tileLayer: () => ({ addTo: () => {} }),
    layerGroup: () => {
      const g: any = { shapes: [], onMap: false, addTo() { g.onMap = true; return g; }, clearLayers() { g.shapes = []; }, eachLayer(fn: any) { g.shapes.forEach(fn); } };
      groups.push(g);
      return g;
    },
    circleMarker: shape("circle"),
    marker: shape("marker"),
    polygon: shape("polygon"),
    polyline: shape("polyline"),
    divIcon: (o: any) => o,
  };
}

// Lo que se ve en el mapa: tooltips de las capas que están puestas.
const visibles = () => groups.filter((g) => g.onMap).flatMap((g) => g.shapes);
const hay = (texto: string) => visibles().some((s) => s.tooltip.includes(texto));
const tocar = (texto: string) => act(() => { visibles().find((s) => s.tooltip.includes(texto))!.handlers.click(); });

const STOP = { route_type: "DELIVERY", route_status: "IN_PROGRESS", driver_id: 7, driver_name: "Ana Gómez", driver_username: "agomez", address: null, packages: 1, problems: 0, latitude: -34.6, longitude: -58.4, store_id: null };
const CAPAS = {
  ok: true, date: "2026-10-23",
  stores: [{ id: 1, name: "Tienda Sur", address: "Sur 1", latitude: -34.7, longitude: -58.4 }, { id: 2, name: "Tienda Este", address: null, latitude: -34.7, longitude: -58.3 }],
  warehouses: [{ id: 2, name: "Depósito Central", type: "CROSSDOCK", address: null, latitude: -34.62, longitude: -58.5 }],
  zones: [{ id: 3, name: "Oeste", rings: [[[-34.6, -58.6], [-34.7, -58.6], [-34.7, -58.7]]] }],
  stops: [
    { ...STOP, id: 10, route_id: 40, sequence: 1, type: "PICKUP", status: "PENDING", state: "PENDING", label: "Colecta Norte", store_id: 1, latitude: -34.55, longitude: -58.45 },
    { ...STOP, id: 11, route_id: 40, sequence: 2, type: "DELIVERY", status: "DONE", state: "DONE", label: "Juan Entregado" },
    { ...STOP, id: 12, route_id: 41, sequence: 1, type: "DELIVERY", status: "DONE", state: "PROBLEM", problems: 1, label: "Pedro Problema", driver_id: 8, driver_name: "Beto Ruiz" },
  ],
};
const HOMES = { ok: true, homes: [{ driver_id: 7, address: "Mitre 100, Morón", latitude: -34.65, longitude: -58.62, username: "agomez", first_name: "Ana", last_name: "Gómez", vehiculo: "Moto" }] };
const CHOFERES = { ok: true, drivers: [{ driver_id: 7, username: "agomez", first_name: "Ana", last_name: "Gómez", vehiculo: "Moto", latitude: -34.58, longitude: -58.42, recorded_at: new Date().toISOString(), received_at: new Date().toISOString(), source: "background", phone: "11 5555-0000" }] };

const FRANJA = { ok: true, config: { activo: true, desde: "07:00", hasta: "22:00", updated_by: null, updated_at: null } };

function respond({ homes = HOMES as any, shape = { ok: true, shapes: ["_p~iF~ps|U_ulLnnqC"], km: 12.5, seconds: 900 } as any } = {}) {
  mockAuthFetch.mockImplementation(async (path: string) => {
    const body = path.startsWith("/v2/ops/map-layers") ? CAPAS : path.startsWith("/v2/driver-home") ? homes
      : path.startsWith("/v2/routes/street/shape") ? shape : path === "/v2/driver-locations/config" ? FRANJA : CHOFERES;
    const status = body?.__status ?? 200;
    return { ok: status < 400, status, json: async () => body } as any;
  });
}

beforeEach(() => {
  localStorage.clear();
  // Dos repartos de prueba comparten el punto: sin esto irían agrupados (el
  // agrupado tiene su propia prueba al final).
  localStorage.setItem("lynx.mapaChoferes.capas", JSON.stringify({ cluster: false }));
  installFakeLeaflet();
  (useAuth as jest.Mock).mockReturnValue({ token: "tok", permissions: ["choferes.ver_mapa", "choferes.configurar_gps", "recorridos.ver", "turbo.ver"] });
  mockAuthFetch.mockReset();
  mockNavigate.mockReset();
});
afterEach(() => { delete (window as any).L; });

const abrirCapas = () => fireEvent.click(screen.getByRole("button", { name: /Capas ▾/ }));

test("de entrada: colectas, repartos, depósitos y choferes; el panel lista choferes", async () => {
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta · Colecta Norte")).toBe(true));
  expect(hay("Entrega · Juan Entregado")).toBe(true);
  expect(hay("Depósito · Depósito Central")).toBe(true);
  expect(hay("Tienda · Tienda Sur")).toBe(false);
  expect(hay("Zona Oeste")).toBe(false);
  expect(hay("Domicilio de Ana Gómez")).toBe(false);
  expect((screen.getByLabelText("Ver") as HTMLSelectElement).value).toBe("drivers");
  expect(await screen.findByText("agomez · Moto")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Capas ▾/ })).toHaveTextContent("5 de 8");
});

test("menú de capas: prender, filtrar estados, y queda guardado", async () => {
  respond();
  const { unmount } = render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  abrirCapas();
  const menu = screen.getByRole("group", { name: "Capas del mapa" });
  fireEvent.click(within(menu).getByRole("checkbox", { name: /Tiendas/ }));
  fireEvent.click(within(menu).getByRole("checkbox", { name: /Domicilios de choferes/ }));
  fireEvent.click(within(menu).getByRole("checkbox", { name: /Hechas/ }));
  await waitFor(() => expect(hay("Domicilio de Ana Gómez (Moto) · Mitre 100, Morón")).toBe(true));
  expect(hay("Tienda · Tienda Sur")).toBe(true);
  expect(hay("Juan Entregado")).toBe(false);
  expect(hay("Pedro Problema")).toBe(true);
  // Se cierra al tocar afuera.
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("group", { name: "Capas del mapa" })).toBeNull();

  unmount();
  installFakeLeaflet();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Tienda · Tienda Sur")).toBe(true));
  expect(hay("Juan Entregado")).toBe(false);
});

test("«Ver: Tiendas» lista las tiendas, prende la capa y filtra por colecta de hoy y por búsqueda", async () => {
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  fireEvent.change(screen.getByLabelText("Ver"), { target: { value: "stores" } });
  expect(await screen.findByText("Tienda Este")).toBeInTheDocument();
  expect(screen.getByText("Sur 1 · colecta hoy (1)")).toBeInTheDocument();
  await waitFor(() => expect(hay("Tienda · Tienda Sur")).toBe(true));

  fireEvent.change(screen.getByLabelText("Colecta hoy"), { target: { value: "WITHOUT" } });
  expect(screen.queryByText("Tienda Sur")).toBeNull();
  expect(screen.getByText("Tienda Este")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Colecta hoy"), { target: { value: "ALL" } });
  fireEvent.change(screen.getByLabelText("Buscar en la lista"), { target: { value: "sur" } });
  expect(screen.queryByText("Tienda Este")).toBeNull();
});

test("tocar una fila centra el mapa y abre la ficha; tocar un punto del mapa cambia la lista a su tipo", async () => {
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Pedro Problema")).toBe(true));
  fireEvent.change(screen.getByLabelText("Ver"), { target: { value: "deliveries" } });
  fireEvent.change(screen.getByLabelText("Estado"), { target: { value: "PROBLEM" } });
  expect(screen.queryByText("Juan Entregado")).toBeNull();
  fireEvent.click(screen.getByText("Pedro Problema"));
  expect(map.setView).toHaveBeenLastCalledWith([-34.6, -58.4], 14);
  const ficha = screen.getByRole("region", { name: "Elegido" });
  expect(ficha).toHaveTextContent("Entrega · Pedro Problema");
  expect(ficha).toHaveTextContent("Recorrido #41, parada 1 · Beto Ruiz");
  expect(within(ficha).getByRole("link", { name: "Abrir el recorrido" })).toHaveAttribute("href", "/admin/recorridos?date=2026-10-23&recorrido=41");

  // Desde el mapa: la colecta lleva el panel a «Colectas del día».
  tocar("Colecta Norte");
  expect((screen.getByLabelText("Ver") as HTMLSelectElement).value).toBe("pickups");
  expect(screen.getByRole("region", { name: "Elegido" })).toHaveTextContent("Colecta · Colecta Norte");
  expect(within(screen.getByRole("region", { name: "Elegido" })).getByRole("link", { name: "Llamar al chofer" })).toHaveAttribute("href", "tel:1155550000");
  fireEvent.click(screen.getByRole("button", { name: "Cerrar ficha" }));
  expect(screen.queryByRole("region", { name: "Elegido" })).toBeNull();
});

test("ver el recorrido de un chofer: solo lo suyo, en orden, con trazado por calles; salir vuelve todo", async () => {
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  tocar("Juan Entregado");
  fireEvent.click(within(screen.getByRole("region", { name: "Elegido" })).getByRole("button", { name: "Ver el recorrido del chofer" }));

  expect(await screen.findByText(/Viendo el recorrido de Ana Gómez/)).toBeInTheDocument();
  await waitFor(() => expect(visibles().some((s) => s.kind === "polyline" && !s.opts.dashArray)).toBe(true));
  expect(hay("Pedro Problema")).toBe(false);          // de otro chofer
  expect(hay("Depósito Central")).toBe(false);        // las capas se apagan
  expect(hay("Domicilio de Ana Gómez")).toBe(true);   // su casa sí
  expect(visibles().filter((s) => s.kind === "marker" && /Colecta Norte|Juan Entregado/.test(s.tooltip))).toHaveLength(2);
  expect(map.fitBounds).toHaveBeenCalled();
  const pedido = mockAuthFetch.mock.calls.find((c) => c[0] === "/v2/routes/street/shape") as any;
  expect(JSON.parse(pedido[1].body).points).toEqual([{ lat: -34.55, lng: -58.45 }, { lat: -34.6, lng: -58.4 }]);
  // El panel lista sus paradas en orden.
  expect((screen.getByLabelText("Ver") as HTMLSelectElement).value).toBe("foco");
  expect(screen.getByText(/2 paradas · 1 hecha · 12,5 km por calles/)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Salir del recorrido" }));
  await waitFor(() => expect(hay("Pedro Problema")).toBe(true));
  expect(hay("Depósito Central")).toBe(true);
});

test("si el trazado por calles falla, queda la línea recta punteada", async () => {
  respond({ shape: { __status: 403, ok: false, error: "Acceso denegado" } });
  render(<MapaChoferesPage />);
  await screen.findByText("agomez · Moto");
  fireEvent.click(screen.getByRole("button", { name: "ver su recorrido" }));
  await waitFor(() => expect(visibles().some((s) => s.kind === "polyline" && s.opts.dashArray === "6 6")).toBe(true));
});

test("sin permiso para los domicilios, la capa no se ofrece", async () => {
  respond({ homes: { __status: 403, ok: false, error: "Acceso denegado" } });
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  await waitFor(() => expect(mockAuthFetch.mock.calls.some((c) => String(c[0]).startsWith("/v2/driver-home"))).toBe(true));
  abrirCapas();
  expect(screen.queryByRole("checkbox", { name: /Domicilios de choferes/ })).toBeNull();
  expect(Array.from((screen.getByLabelText("Ver") as HTMLSelectElement).options).map((o) => o.value)).not.toContain("homes");
});

test("al alejar el zoom, los puntos juntos se agrupan; tocar el grupo acerca y al acercar se separan", async () => {
  localStorage.clear();
  respond();
  render(<MapaChoferesPage />);
  // «Juan Entregado» y «Pedro Problema» caen en el mismo punto.
  await waitFor(() => expect(hay("2 repartos · 1 con problema · tocá para acercar")).toBe(true));
  expect(hay("Juan Entregado")).toBe(false);
  expect(hay("Colecta · Colecta Norte")).toBe(true); // sola en su lugar: va suelta
  tocar("2 repartos");
  expect(map.setView).toHaveBeenLastCalledWith([-34.6, -58.4], 15);

  zoomActual = 15;
  act(() => alMapa.zoomend());
  await waitFor(() => expect(hay("Entrega · Juan Entregado")).toBe(true));
  expect(hay("Pedro Problema")).toBe(true);
  expect(hay("2 repartos")).toBe(false);

  // Y se puede apagar desde «Capas».
  zoomActual = 10;
  act(() => alMapa.zoomend());
  await waitFor(() => expect(hay("2 repartos")).toBe(true));
  abrirCapas();
  fireEvent.click(screen.getByRole("checkbox", { name: /Agrupar puntos cercanos/ }));
  await waitFor(() => expect(hay("Entrega · Juan Entregado")).toBe(true));
});

test("vistas armadas: prenden las capas y eligen la lista de una vez", async () => {
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  const vistas = screen.getByRole("group", { name: "Vistas" });
  expect(within(vistas).getByRole("button", { name: "Colectas de hoy" })).toHaveAttribute("aria-pressed", "false");

  fireEvent.click(within(vistas).getByRole("button", { name: "Colectas de hoy" }));
  expect((screen.getByLabelText("Ver") as HTMLSelectElement).value).toBe("pickups");
  expect(within(vistas).getByRole("button", { name: "Colectas de hoy" })).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(hay("Tienda · Tienda Sur")).toBe(true));
  expect(hay("Juan Entregado")).toBe(false);

  fireEvent.click(within(vistas).getByRole("button", { name: "Repartos de hoy" }));
  expect((screen.getByLabelText("Ver") as HTMLSelectElement).value).toBe("deliveries");
  await waitFor(() => expect(hay("Zona Oeste")).toBe(true));
  expect(hay("Colecta Norte")).toBe(false);

  // Tocar una capa a mano deja de coincidir con la vista.
  abrirCapas();
  fireEvent.click(within(screen.getByRole("group", { name: "Capas del mapa" })).getByRole("checkbox", { name: /Tiendas/ }));
  expect(within(vistas).getByRole("button", { name: "Repartos de hoy" })).toHaveAttribute("aria-pressed", "false");
});

// Auditoría (24-oct): el mapa no se destruía al salir de la pantalla (cada
// visita dejaba un L.map vivo, con su zoomend llamando a un componente ya
// desmontado y miles de puntos).
test("al salir de la pantalla, el mapa se destruye", async () => {
  respond();
  const { unmount } = render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  unmount();
  expect(map.off).toHaveBeenCalled();
  expect(map.remove).toHaveBeenCalledTimes(1);
  expect(alMapa.zoomend).toBeUndefined();
});

// Auditoría (24-oct): cada zoom y cada toque borraban y volvían a crear todos
// los puntos de las paradas, aunque el agrupado no estuviera en juego.
const tocarChofer = (nombre: string) => act(() => { visibles().find((x) => x.tooltip.startsWith(`${nombre} · `))!.handlers.click(); });
const puntosDeParadas = () => creados.filter((x) => x.kind === "circle" && /^(Colecta|Entrega|Tienda) · /.test(x.tooltip)).length;
test("sin agrupado, el zoom y tocar un chofer no vuelven a dibujar las paradas", async () => {
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  await waitFor(() => expect(hay("Ana Gómez")).toBe(true));
  const antes = puntosDeParadas();
  zoomActual = 11.25;
  act(() => alMapa.zoomend());
  zoomActual = 12;
  act(() => alMapa.zoomend());
  tocarChofer("Ana Gómez");
  expect(screen.getByRole("region", { name: "Elegido" })).toBeInTheDocument();
  expect(puntosDeParadas()).toBe(antes);
});

test("con agrupado: tocar un chofer o hacer zoom de cerca no redibuja; elegir una parada o zoom de lejos sí", async () => {
  localStorage.clear();
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("2 repartos")).toBe(true));
  await waitFor(() => expect(hay("Ana Gómez")).toBe(true));
  let antes = puntosDeParadas();
  tocarChofer("Ana Gómez");
  expect(puntosDeParadas()).toBe(antes);

  // De cerca no se agrupa: el zoom no cambia nada.
  zoomActual = 15;
  act(() => alMapa.zoomend());
  await waitFor(() => expect(hay("Entrega · Juan Entregado")).toBe(true));
  antes = puntosDeParadas();
  zoomActual = 16.5;
  act(() => alMapa.zoomend());
  expect(puntosDeParadas()).toBe(antes);

  // De lejos sí: el agrupado depende del zoom; y lo elegido va suelto.
  zoomActual = 10;
  act(() => alMapa.zoomend());
  await waitFor(() => expect(hay("2 repartos")).toBe(true));
  antes = puntosDeParadas();
  tocar("Colecta Norte");
  expect(puntosDeParadas()).toBeGreaterThan(antes);
});

// Auditoría (24-oct): «Abrir el recorrido» era un <a href> que recargaba toda
// la aplicación; ahora navega adentro del panel (el href queda para abrirlo
// en otra pestaña).
test("«Abrir el recorrido» navega adentro del panel, sin recargar", async () => {
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  tocar("Colecta Norte");
  const enlace = within(screen.getByRole("region", { name: "Elegido" })).getByRole("link", { name: "Abrir el recorrido" });
  // Lo último en ver el clic: anota si la pantalla lo frenó y lo frena (jsdom
  // no sabe navegar).
  let frenado: boolean | null = null;
  const espia = (e: Event) => { frenado = e.defaultPrevented; e.preventDefault(); };
  window.addEventListener("click", espia);
  try {
    fireEvent.click(enlace, { button: 0 });
    expect(frenado).toBe(true);
    expect(mockNavigate).toHaveBeenCalledWith("/admin/recorridos?date=2026-10-23&recorrido=40");
    // Con Ctrl, el navegador hace lo suyo (otra pestaña).
    mockNavigate.mockReset();
    fireEvent.click(enlace, { button: 0, ctrlKey: true });
    expect(frenado).toBe(false);
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally { window.removeEventListener("click", espia); }
});

// Auditoría (24-oct): una falla pasajera de Valhalla quedaba guardada y el
// recorrido se veía en línea recta hasta recargar la pantalla.
test("si el trazado falló, al volver a ver el recorrido se pide de nuevo", async () => {
  let fallar = true;
  mockAuthFetch.mockImplementation(async (path: string) => {
    if (path.startsWith("/v2/routes/street/shape") && fallar) return { ok: false, status: 502, json: async () => ({ ok: false, error: "Valhalla no responde" }) } as any;
    const body = path.startsWith("/v2/ops/map-layers") ? CAPAS : path.startsWith("/v2/driver-home") ? HOMES
      : path.startsWith("/v2/routes/street/shape") ? { ok: true, shapes: ["_p~iF~ps|U_ulLnnqC"], km: 12.5 } : CHOFERES;
    return { ok: true, status: 200, json: async () => body } as any;
  });
  render(<MapaChoferesPage />);
  await screen.findByText("agomez · Moto");
  fireEvent.click(screen.getByRole("button", { name: "ver su recorrido" }));
  await waitFor(() => expect(visibles().some((s) => s.kind === "polyline" && s.opts.dashArray === "6 6")).toBe(true));
  fireEvent.click(screen.getByRole("button", { name: "Salir del recorrido" }));
  fallar = false;
  fireEvent.click(await screen.findByRole("button", { name: "ver su recorrido" }));
  await waitFor(() => expect(visibles().some((s) => s.kind === "polyline" && !s.opts.dashArray)).toBe(true));
});

// Auditoría (24-oct): las filas eran div con onClick, sin forma de llegar con
// el teclado. El título de cada fila es un botón.
test("las filas de la lista se pueden elegir con el teclado (el título es un botón)", async () => {
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Pedro Problema")).toBe(true));
  const chofer = await screen.findByRole("button", { name: /^Ana Gómez agomez · Moto/ });
  fireEvent.click(chofer);
  expect(chofer).toHaveAttribute("aria-current", "true");
  expect(screen.getByRole("region", { name: "Elegido" })).toHaveTextContent("Ana Gómez");

  fireEvent.change(screen.getByLabelText("Ver"), { target: { value: "deliveries" } });
  fireEvent.click(screen.getByRole("button", { name: "Pedro Problema" }));
  expect(screen.getByRole("region", { name: "Elegido" })).toHaveTextContent("Entrega · Pedro Problema");
});

// La respuesta vieja (sin filtro) que llega después de prender «solo los que
// reportan» no vuelve a mostrar a todos (ver hooks/usePolledJson).
test("«Mostrar solo los que reportan»: la lista vieja que llega tarde no pisa la filtrada", async () => {
  const pendientes: Record<string, (body: any) => void> = {};
  mockAuthFetch.mockImplementation((path: string) => {
    if (path.startsWith("/v2/driver-locations/last")) return new Promise((r) => { pendientes[path] = (body) => r({ ok: true, status: 200, json: async () => body } as any); });
    const body = path.startsWith("/v2/ops/map-layers") ? CAPAS : HOMES;
    return Promise.resolve({ ok: true, status: 200, json: async () => body } as any);
  });
  render(<MapaChoferesPage />);
  await waitFor(() => expect(pendientes["/v2/driver-locations/last"]).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "Mostrar solo los que reportan" }));
  await waitFor(() => expect(pendientes["/v2/driver-locations/last?active_minutes=5"]).toBeDefined());
  const viejo = { ...CHOFERES.drivers[0], driver_id: 9, username: "viejo", first_name: "Sin", last_name: "Señal", recorded_at: "2026-01-01T00:00:00Z", received_at: "2026-01-01T00:00:00Z" };
  await act(async () => { pendientes["/v2/driver-locations/last?active_minutes=5"](CHOFERES); });
  expect(await screen.findByText("agomez · Moto")).toBeInTheDocument();
  await act(async () => { pendientes["/v2/driver-locations/last"]({ ok: true, drivers: [...CHOFERES.drivers, viejo] }); });
  expect(screen.queryByText("viejo · Moto")).toBeNull();
});

/* ===== Filtro de choferes y capa de Turbos (M9, B13, B14) ===== */

const pidioTurbos = () => mockAuthFetch.mock.calls.some((c) => c[0] === "/v2/turbo/today");

// M9: el filtro se aplicaba siempre al mapa (y quedaba guardado), pero solo se
// veía con «Ver: Choferes»: con la lista en otra cosa, «faltaban» choferes.
// B14: «Elegidos» contaba la lista guardada entera, con repetidos y con los
// que no están en el mapa.
test("con un filtro de choferes activo, un aviso arriba del mapa lo dice con los números reales y deja ver todos", async () => {
  localStorage.setItem("lynx.mapaChoferes.capas", JSON.stringify({ cluster: false, view: "pickups", driverFilter: "CHOSEN", chosen: [7, 99, 7] }));
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  const aviso = await screen.findByRole("status", { name: "Filtro de choferes en el mapa" });
  await waitFor(() => expect(aviso).toHaveTextContent("Choferes: Elegidos (1 de 2 en el mapa)"));
  const ver = screen.getByLabelText("Ver") as HTMLSelectElement;
  expect(within(ver).getByRole("option", { name: /Choferes en vivo/ })).toHaveTextContent("Choferes en vivo (1/1)");
  fireEvent.click(within(aviso).getByRole("button", { name: "ver todos" }));
  expect(screen.queryByRole("status", { name: "Filtro de choferes en el mapa" })).toBeNull();
  expect(JSON.parse(localStorage.getItem("lynx.mapaChoferes.capas")!).driverFilter).toBe("ALL");
  // Y en «Ver: Choferes», el botón «Elegidos» cuenta al que está en el mapa.
  fireEvent.change(ver, { target: { value: "drivers" } });
  expect(within(screen.getByRole("group", { name: "Filtro de choferes" })).getByRole("button", { name: /Elegidos/ })).toHaveTextContent("Elegidos 1");
});

// B13: /v2/turbo/today pide turbo.ver o choferes.ver_mapa; se pedía siempre, cada 15 s.
test("sin permiso, la capa de Turbos no se ofrece ni se pide", async () => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok", permissions: [] });
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  abrirCapas();
  expect(screen.queryByRole("checkbox", { name: /Turbos de hoy/ })).toBeNull();
  expect(within(screen.getByRole("group", { name: "Vistas" })).queryByRole("button", { name: "Turbo de hoy" })).toBeNull();
  expect(Array.from((screen.getByLabelText("Ver") as HTMLSelectElement).options).map((o) => o.value)).not.toContain("turbo");
  expect(pidioTurbos()).toBe(false);
});

test("con la capa de Turbos apagada y la lista en otra cosa, no se piden; al prenderla, sí", async () => {
  localStorage.setItem("lynx.mapaChoferes.capas", JSON.stringify({ cluster: false, visible: { turbo: false } }));
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  expect(pidioTurbos()).toBe(false);
  abrirCapas();
  fireEvent.click(within(screen.getByRole("group", { name: "Capas del mapa" })).getByRole("checkbox", { name: /Turbos de hoy/ }));
  await waitFor(() => expect(pidioTurbos()).toBe(true));
});

test("si los Turbos no se pueden cargar, se dice y no se muestra un 0", async () => {
  mockAuthFetch.mockImplementation(async (path: string) => {
    if (path === "/v2/turbo/today") return { ok: false, status: 500, json: async () => ({ ok: false, error: "Error interno" }) } as any;
    const body = path.startsWith("/v2/ops/map-layers") ? CAPAS : path.startsWith("/v2/driver-home") ? HOMES : CHOFERES;
    return { ok: true, status: 200, json: async () => body } as any;
  });
  render(<MapaChoferesPage />);
  expect(await screen.findByText("No se pudieron cargar los Turbos: Error interno")).toBeInTheDocument();
  abrirCapas();
  expect(within(screen.getByRole("group", { name: "Capas del mapa" })).getByRole("checkbox", { name: /^Turbos de hoy\s*…$/ })).toBeInTheDocument();
});

test("abajo está el horario del GPS, con la franja guardada", async () => {
  respond();
  render(<MapaChoferesPage />);
  expect(await screen.findByRole("heading", { name: "Horario del GPS" })).toBeInTheDocument();
  await waitFor(() => expect((screen.getByLabelText("Desde") as HTMLInputElement).value).toBe("07:00"));
  expect((screen.getByLabelText("Hasta") as HTMLInputElement).value).toBe("22:00");
});

test("sin choferes.configurar_gps no se muestra el horario del GPS", async () => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok", permissions: ["choferes.ver_mapa"] });
  respond();
  render(<MapaChoferesPage />);
  await waitFor(() => expect(hay("Colecta Norte")).toBe(true));
  expect(screen.queryByRole("heading", { name: "Horario del GPS" })).toBeNull();
  expect(mockAuthFetch.mock.calls.some(([path]) => String(path).includes("/v2/driver-locations/config"))).toBe(false);
});
