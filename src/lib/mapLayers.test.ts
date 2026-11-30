// Capas del mapa de Choferes en vivo: preferencias guardadas, conteos y
// filtros por estado de las paradas, textos de los tooltips, vistas armadas
// y agrupado de puntos.
import { DEFAULT_PREFS, MapStop, applyView, contarElegidos, currentView, gridClusters, loadPrefs, savePrefs, stopCounts, stopTooltip, visibleStops } from "./mapLayers";

const stop = (over: Partial<MapStop>): MapStop => ({
  id: 1, route_id: 40, route_type: "DELIVERY", route_status: "IN_PROGRESS", sequence: 3, type: "DELIVERY", status: "PENDING", state: "PENDING",
  driver_id: 7, driver_name: "Ana Gómez", driver_username: "agomez", label: "Juan Pérez", address: "Corrientes 1234",
  latitude: -34.6, longitude: -58.4, packages: 1, problems: 0, ...over,
});

beforeEach(() => localStorage.clear());

test("preferencias: por defecto, guardadas y completadas si vienen viejas o rotas", () => {
  expect(loadPrefs()).toEqual(DEFAULT_PREFS);
  savePrefs({ ...DEFAULT_PREFS, visible: { ...DEFAULT_PREFS.visible, zones: true, drivers: false } });
  expect(loadPrefs().visible.zones).toBe(true);
  expect(loadPrefs().visible.drivers).toBe(false);
  localStorage.setItem("lynx.mapaChoferes.capas", JSON.stringify({ visible: { stores: true, inventada: true } }));
  const p = loadPrefs();
  expect(p.visible.stores).toBe(true);
  expect(p.visible.drivers).toBe(true);
  expect((p.visible as any).inventada).toBeUndefined();
  expect(p.states).toEqual(DEFAULT_PREFS.states);
  localStorage.setItem("lynx.mapaChoferes.capas", "{roto");
  expect(loadPrefs()).toEqual(DEFAULT_PREFS);
});

test("paradas: se filtran por tipo y estado, y las sin ubicación se cuentan aparte", () => {
  const stops = [
    stop({ id: 1, type: "PICKUP", state: "PENDING" }),
    stop({ id: 2, type: "DELIVERY", state: "DONE" }),
    stop({ id: 3, type: "DELIVERY", state: "PROBLEM", problems: 1 }),
    stop({ id: 4, type: "DELIVERY", state: "PENDING", latitude: null, longitude: null }),
  ];
  expect(stopCounts(stops, "DELIVERY")).toEqual({ total: 3, PENDING: 1, DONE: 1, PROBLEM: 1, unlocated: 1 });
  expect(visibleStops(stops, "DELIVERY", { PENDING: true, DONE: false, PROBLEM: true }).map((s) => s.id)).toEqual([3]);
  expect(visibleStops(stops, "PICKUP", DEFAULT_PREFS.states).map((s) => s.id)).toEqual([1]);
});

test("tooltip de una parada", () => {
  expect(stopTooltip(stop({ state: "PROBLEM", status: "DONE", problems: 1, packages: 2 })))
    .toBe("Entrega · Juan Pérez (Corrientes 1234) · recorrido #40, parada 3 · Ana Gómez · con problema · 2 paquetes · 1 con problema");
  expect(stopTooltip(stop({ type: "PICKUP", label: "Tienda Sur", address: null, driver_id: null, state: "PENDING", packages: 0 })))
    .toBe("Colecta · Tienda Sur · recorrido #40, parada 3 · sin chofer · pendiente");
});

describe("panel lateral", () => {
  const { rowsFor, DEFAULT_FILTERS, driverStops, stopDrivers, normalize } = require("./mapLayers");
  const data = {
    date: "2026-10-23",
    stores: [{ id: 1, name: "Tienda Sur", address: "Sur 1", latitude: -34.7, longitude: -58.4 }, { id: 2, name: "Ñandú Óptica", address: null, latitude: -34.7, longitude: -58.3 }],
    warehouses: [{ id: 5, name: "Central", type: "DROPOFF", address: "Av 1", latitude: -34.6, longitude: -58.5 }],
    zones: [{ id: 3, name: "Oeste", rings: [[[-34, -58], [-36, -58], [-35, -60]]] }],
    stops: [
      stop({ id: 1, type: "PICKUP", store_id: 1, route_id: 9, sequence: 2 }),
      stop({ id: 2, route_id: 9, sequence: 1, state: "DONE" }),
      stop({ id: 3, route_id: 4, sequence: 1, driver_id: 8, driver_name: "Beto" }),
    ],
  };

  test("búsqueda sin acentos ni mayúsculas", () => {
    expect(normalize("Ñandú ÓPTICA")).toBe("nandu optica");
    expect(rowsFor("stores", data, [], { ...DEFAULT_FILTERS, q: "optica" }).map((r: any) => r.id)).toEqual([2]);
  });
  test("tiendas con y sin colecta hoy", () => {
    expect(rowsFor("stores", data, [], { ...DEFAULT_FILTERS, storeToday: "WITH" }).map((r: any) => r.id)).toEqual([1]);
    expect(rowsFor("stores", data, [], { ...DEFAULT_FILTERS, storeToday: "WITHOUT" }).map((r: any) => r.id)).toEqual([2]);
  });
  test("paradas por estado y chofer; zonas con su centro; depósitos con su tipo", () => {
    expect(rowsFor("deliveries", data, [], { ...DEFAULT_FILTERS, state: "PENDING" }).map((r: any) => r.id)).toEqual([3]);
    expect(rowsFor("deliveries", data, [], { ...DEFAULT_FILTERS, driverId: 7 }).map((r: any) => r.id)).toEqual([2]);
    const z = rowsFor("zones", data, [], DEFAULT_FILTERS)[0];
    expect([z.lat, z.lng]).toEqual([-35, -58.666666666666664]);
    expect(rowsFor("warehouses", data, [], DEFAULT_FILTERS)[0].subtitle).toBe("Dropoff · Av 1");
  });
  test("paradas de un chofer en orden, y los choferes con paradas", () => {
    expect(driverStops(data.stops, 7).map((s: any) => s.id)).toEqual([2, 1]);
    expect(stopDrivers(data.stops)).toEqual([{ id: 7, name: "Ana Gómez" }, { id: 8, name: "Beto" }]);
  });
});

test("preferencias viejas sin «agrupar»: queda prendido; y se guarda si se apaga", () => {
  localStorage.setItem("lynx.mapaChoferes.capas", JSON.stringify({ visible: { stores: true } }));
  expect(loadPrefs().cluster).toBe(true);
  savePrefs({ ...DEFAULT_PREFS, cluster: false });
  expect(loadPrefs().cluster).toBe(false);
});

test("vistas armadas: aplicar una prende sus capas, elige la lista y muestra todos los estados", () => {
  const base = { ...DEFAULT_PREFS, states: { PENDING: true, DONE: false, PROBLEM: true }, cluster: false };
  const p = applyView(base, "pickups");
  expect(p.view).toBe("pickups");
  expect(p.visible).toEqual({ drivers: true, turbo: false, pickups: true, deliveries: false, warehouses: true, stores: true, zones: false, homes: false });
  expect(p.states).toEqual({ PENDING: true, DONE: true, PROBLEM: true });
  expect(p.cluster).toBe(false);
  expect(currentView(p)).toBe("pickups");
  // Un estado apagado o una capa de más ya no es la vista.
  expect(currentView({ ...p, states: { ...p.states, DONE: false } })).toBeNull();
  expect(currentView({ ...p, visible: { ...p.visible, zones: true } })).toBeNull();
  // «Todo» sin permiso para domicilios: esa capa no cuenta.
  const todo = applyView(base, "all");
  expect(currentView({ ...todo, visible: { ...todo.visible, homes: false } }, ["homes"])).toBe("all");
});

test("agrupado: los puntos en la misma celda van juntos, en el orden en que vienen", () => {
  const pts = [
    { item: "a", x: 10, y: 10 }, { item: "b", x: 40, y: 20 }, // misma celda de 44
    { item: "c", x: 50, y: 10 },                              // la de al lado
    { item: "d", x: 12, y: 30 },
  ];
  expect(gridClusters(pts)).toEqual([["a", "b", "d"], ["c"]]);
  expect(gridClusters(pts, 100)).toEqual([["a", "b", "c", "d"]]);
  expect(gridClusters([])).toEqual([]);
});

// B14: «Elegidos» contaba la lista guardada, con repetidos y con los que ya no
// están en el mapa.
test("elegidos: cuentan los que están en el mapa, sin repetidos; lo guardado se limpia", () => {
  const choferes = [{ driver_id: 7 }, { driver_id: 8 }];
  expect(contarElegidos(choferes, [7, 7, 99])).toBe(1);
  expect(contarElegidos(choferes, [])).toBe(0);
  localStorage.setItem("lynx.mapaChoferes.capas", JSON.stringify({ chosen: [7, "7", 8, 7, -1, "x"] }));
  expect(loadPrefs().chosen).toEqual([7, 8]);
});
