// Mapa de RoutePlanner con un Leaflet falso (el real viene de un CDN): los
// tooltips van como texto, mover la selección solo si se guardó, «Tocar en
// orden» por clave de parada y el orden inválido (Turbo) que ni se manda.
import React from "react";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import RoutePlanner, { orderByKeys, PlannerItem, STALE_ORDER_MSG } from "./RoutePlanner";
import { decodePolyline, StreetRouting } from "../../lib/streetRouting";

type FakeMarker = { latlng: [number, number]; tooltip: any; handlers: Record<string, () => void> };
type FakeLine = { latlngs: [number, number][]; opts: any };
let lines: FakeLine[] = [];

function installFakeLeaflet() {
  const markers: FakeMarker[] = [];
  const L: any = {
    map: () => { const m: any = { setView: () => m, on: () => m, remove: () => {}, fitBounds: () => {} }; return m; },
    tileLayer: () => ({ addTo: () => {} }),
    layerGroup: () => { const g: any = { addTo: () => g, clearLayers: () => { markers.length = 0; lines = []; } }; return g; },
    polyline: (latlngs: [number, number][], opts: any) => ({ addTo: () => { lines.push({ latlngs, opts }); } }),
    divIcon: (o: any) => o,
    latLngBounds: (x: any) => x,
    marker: (latlng: [number, number]) => {
      const mk: any = {
        latlng, tooltip: null, handlers: {},
        bindTooltip(t: any) { mk.tooltip = t; return mk; },
        on(ev: string, fn: () => void) { mk.handlers[ev] = fn; return mk; },
        addTo() { markers.push(mk); return mk; },
      };
      return mk;
    },
  };
  (window as any).L = L;
  return markers;
}

const tooltipText = (m: FakeMarker) => (typeof m.tooltip === "string" ? m.tooltip : m.tooltip?.textContent);
const markerFor = (markers: FakeMarker[], text: string) => {
  const m = markers.find((x) => (tooltipText(x) ?? "").includes(text));
  if (!m) throw new Error(`no hay marcador con «${text}»`);
  return m;
};
const tap = (markers: FakeMarker[], text: string) => act(() => { markerFor(markers, text).handlers.click(); });

const item = (key: string, label: string, lng: number): PlannerItem => ({ key, label, lat: -34.6, lng, kind: "DELIVERY" });
const WH = [{ id: 1, name: `Depósito <b onmouseover="x()">1</b>`, type: "CROSSDOCK", latitude: -34.65, longitude: -58.5 }];

let markers: FakeMarker[];
beforeEach(() => { markers = installFakeLeaflet(); });
afterEach(() => { delete (window as any).L; });

test("los tooltips del mapa son texto: una dirección con HTML no se interpreta", () => {
  const evil = `Entrega · <img src=x onerror="alert(1)"> (1)`;
  render(<RoutePlanner items={[item("a", evil, -58.40), item("b", "Entrega · Calle 2 (1)", -58.41)]} warehouses={WH} defaultWarehouseId={1} editable onOrder={() => {}} />);
  expect(markers.length).toBe(3); // inicio + 2 paradas
  for (const m of markers) {
    expect(m.tooltip).toBeInstanceOf(HTMLElement);
    expect((m.tooltip as HTMLElement).children.length).toBe(0);
  }
  expect(tooltipText(markerFor(markers, "img"))).toBe(`1. ${evil}`);
  expect(tooltipText(markerFor(markers, "Inicio"))).toBe(`Inicio · Depósito <b onmouseover="x()">1</b>`);
});

test("mover la parada elegida: si el guardado falla, la selección se queda donde estaba", async () => {
  const onOrder = jest.fn().mockRejectedValueOnce(new Error("No se pudo guardar")).mockResolvedValue(undefined);
  render(<RoutePlanner items={[item("a", "Parada A", -58.40), item("b", "Parada B", -58.41), item("c", "Parada C", -58.42)]} warehouses={[]} editable onOrder={onOrder} />);
  tap(markers, "Parada A");
  expect(screen.getByLabelText("Mover a la posición")).toHaveValue(1);

  fireEvent.click(screen.getByRole("button", { name: "↓" }));
  await screen.findByText("No se pudo guardar");
  expect(onOrder).toHaveBeenLastCalledWith(["b", "a", "c"]);
  expect(screen.getByLabelText("Mover a la posición")).toHaveValue(1);

  fireEvent.click(screen.getByRole("button", { name: "↓" }));
  await waitFor(() => expect(screen.getByLabelText("Mover a la posición")).toHaveValue(2));
});

test("«Tocar en orden» recuerda las paradas por clave: si la lista se recarga en otro orden, no se cruzan", async () => {
  const onOrder = jest.fn();
  const A = item("a", "Parada A", -58.40), B = item("b", "Parada B", -58.41), C = item("c", "Parada C", -58.42);
  const { rerender } = render(<RoutePlanner items={[A, B, C]} warehouses={[]} editable onOrder={onOrder} />);
  fireEvent.click(screen.getByRole("button", { name: "Tocar en orden" }));
  tap(markers, "Parada A");
  // La lista llega recargada en otro orden mientras se tocan: el índice 0
  // ahora es B, pero lo tocado sigue siendo A.
  rerender(<RoutePlanner items={[B, A, C]} warehouses={[]} editable onOrder={onOrder} />);
  tap(markers, "Parada C");
  tap(markers, "Parada B");
  await waitFor(() => expect(onOrder).toHaveBeenCalledTimes(1));
  expect(onOrder).toHaveBeenCalledWith(["a", "c", "b"]);
});

test("validateOrder: un orden inválido no se manda y se explica", async () => {
  const onOrder = jest.fn();
  const validateOrder = jest.fn((keys: string[]) => (keys[0] === "d" ? "En un Turbo el retiro va antes que su entrega." : null));
  render(<RoutePlanner items={[{ ...item("p", "Retiro · Tienda", -58.40), kind: "PICKUP" }, item("d", "Entrega · Calle 1 (1)", -58.41)]} warehouses={[]} editable canOptimize={false}
    onOrder={onOrder} validateOrder={validateOrder} />);
  tap(markers, "Entrega · Calle 1");
  fireEvent.click(screen.getByRole("button", { name: "↑" }));
  await screen.findByText("En un Turbo el retiro va antes que su entrega.");
  expect(validateOrder).toHaveBeenCalledWith(["d", "p"]);
  expect(onOrder).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Mover a la posición")).toHaveValue(2);
});

// Ruteo por calles con un Valhalla simulado (el real está detrás del servidor).
// Paradas A, B, C de este a oeste: en línea recta el orden es A, B, C; por
// calle, ir de A a B es carísimo (mano única) y conviene A, C, B.
const ABC = () => [item("a", "Parada A", -58.40), item("b", "Parada B", -58.41), item("c", "Parada C", -58.42)];
const fakeStreet = (over: Partial<StreetRouting> = {}): StreetRouting & { matrix: jest.Mock; shape: jest.Mock } => ({
  matrix: jest.fn(async () => ({
    seconds: [[0, 9000, 600], [600, 0, 9000], [9000, 300, 0]],
    km: [[0, 30, 2], [2, 0, 30], [30, 1, 0]],
  })),
  shape: jest.fn(async (points: { lat: number; lng: number }[]) => ({ shapes: points.slice(1).map(() => "_p~iF~ps|U"), km: 3, seconds: 900 })),
  ...over,
}) as any;

test("«Ordenar recorrido» con ruteo por calles ordena por tiempo de manejo y lo informa", async () => {
  const onOrder = jest.fn();
  const street = fakeStreet();
  render(<RoutePlanner items={ABC()} warehouses={[]} editable onOrder={onOrder} streetRouting={street} />);
  fireEvent.click(screen.getByRole("button", { name: "Ordenar recorrido" }));
  await waitFor(() => expect(onOrder).toHaveBeenCalledWith(["a", "c", "b"]));
  expect(street.matrix).toHaveBeenCalledWith([{ lat: -34.6, lng: -58.40 }, { lat: -34.6, lng: -58.41 }, { lat: -34.6, lng: -58.42 }]);
  // Antes A→B→C = 9000 + 9000 s y 60 km; después A→C→B = 600 + 300 s y 3 km.
  await screen.findByText(/Ordenado por calles: 3,0 km · 15 min de manejo \(antes 60,0 km · 5 h 00 min\)/);
});

// Un tramo sin camino (null en la matriz) no se suma como 0: el «antes» se
// veía más corto de lo que era. Se cuenta aparte y se avisa.
test("con tramos sin camino, el antes y el después lo dicen en vez de sumarlos como 0", async () => {
  const onOrder = jest.fn();
  const street = fakeStreet({ matrix: jest.fn(async () => ({
    seconds: [[0, null, 600], [600, 0, 9000], [9000, 300, 0]],
    km: [[0, null, 2], [2, 0, 30], [30, 1, 0]],
  })) as any });
  render(<RoutePlanner items={ABC()} warehouses={[]} editable onOrder={onOrder} streetRouting={street} />);
  fireEvent.click(screen.getByRole("button", { name: "Ordenar recorrido" }));
  await waitFor(() => expect(onOrder).toHaveBeenCalledWith(["a", "c", "b"]));
  // Antes A→B (sin camino) → C = solo B→C: 9000 s y 30 km, más el tramo sin camino.
  await screen.findByText("Ordenado por calles: 3,0 km · 15 min de manejo (antes 30,0 km · 2 h 30 min, sin contar 1 tramo sin camino).");
});

// La matriz tarda y la lista sigue editable: si llega con otras paradas, ese
// orden no se manda (ni con las paradas nuevas perdidas, ni sobre otra lista).
test("si se agrega una parada mientras llega la matriz, el orden viejo no se manda y se pide ordenar de nuevo", async () => {
  const onOrder = jest.fn();
  let resolveMatrix: (v: any) => void = () => {};
  const street = fakeStreet({ matrix: jest.fn(() => new Promise((r) => { resolveMatrix = r; })) as any });
  const { rerender } = render(<RoutePlanner items={ABC()} warehouses={[]} editable onOrder={onOrder} streetRouting={street} />);
  fireEvent.click(screen.getByRole("button", { name: "Ordenar recorrido" }));
  await screen.findByText("Ordenando por calles…");
  rerender(<RoutePlanner items={[...ABC(), item("d", "Parada D", -58.43)]} warehouses={[]} editable onOrder={onOrder} streetRouting={street} />);
  await act(async () => { resolveMatrix({ seconds: [[0, 9000, 600], [600, 0, 9000], [9000, 300, 0]], km: [[0, 30, 2], [2, 0, 30], [30, 1, 0]] }); });
  await screen.findByText(STALE_ORDER_MSG);
  expect(onOrder).not.toHaveBeenCalled();
});

test("orderByKeys reordena por clave y no aplica un orden de otra lista", () => {
  const list = [{ id: "a" }, { id: "b" }, { id: "c" }];
  expect(orderByKeys(list, ["c", "a", "b"], (x) => x.id)).toEqual([{ id: "c" }, { id: "a" }, { id: "b" }]);
  expect(orderByKeys(list, ["c", "a"], (x) => x.id)).toBeNull();
  expect(orderByKeys(list, ["c", "a", "z"], (x) => x.id)).toBeNull();
  expect(orderByKeys(list, ["c", "a", "a"], (x) => x.id)).toBeNull();
});

test("si el ruteo por calles falla, ordena en línea recta y avisa por qué", async () => {
  const onOrder = jest.fn();
  const street = fakeStreet({ matrix: jest.fn(async () => { throw new Error("Valhalla no responde"); }) });
  render(<RoutePlanner items={ABC()} warehouses={[]} editable onOrder={onOrder} streetRouting={street} />);
  fireEvent.click(screen.getByRole("button", { name: "Ordenar recorrido" }));
  await waitFor(() => expect(onOrder).toHaveBeenCalledWith(["a", "b", "c"]));
  await screen.findByText(/No se pudo ordenar por calles \(Valhalla no responde\): se ordenó en línea recta/);
});

test("el mapa dibuja el recorrido por calle y no lo vuelve a pedir si el orden no cambió", async () => {
  const street = fakeStreet();
  const { rerender } = render(<RoutePlanner items={ABC()} warehouses={[]} editable onOrder={() => {}} streetRouting={street} />);
  // Mientras llega: línea recta punteada.
  expect(lines).toHaveLength(1);
  expect(lines[0].opts.dashArray).toBe("6 6");
  await screen.findByText(/3,0 km · 15 min de manejo por calles/);
  expect(street.shape).toHaveBeenCalledTimes(1);
  expect(lines).toHaveLength(2); // un tramo por par de paradas
  expect(lines[0].latlngs).toEqual(decodePolyline("_p~iF~ps|U"));
  rerender(<RoutePlanner items={ABC()} warehouses={[]} editable onOrder={() => {}} streetRouting={street} />);
  await new Promise((r) => setTimeout(r, 500));
  expect(street.shape).toHaveBeenCalledTimes(1);
});

test("si el trazado por calle falla, queda la línea recta con el motivo", async () => {
  const street = fakeStreet({ shape: jest.fn(async () => { throw new Error("sin conexión"); }) });
  render(<RoutePlanner items={ABC()} warehouses={[]} editable onOrder={() => {}} streetRouting={street} />);
  await screen.findByText(/sin recorrido por calles \(sin conexión\)/);
  expect(lines).toHaveLength(1);
  expect(screen.getByText(/en línea recta/)).toBeInTheDocument();
});

test("domicilios: se ofrecen como inicio o fin (el del chofer asignado primero) y no se eligen solos", () => {
  const homes = [
    { driverId: 7, name: "Ana Gómez", address: "Mitre 100, Morón", lat: -34.65, lng: -58.62 },
    { driverId: 9, name: "Beto Ruiz", address: "Belgrano 50, Quilmes", lat: -34.72, lng: -58.25 },
  ];
  render(<RoutePlanner items={[item("a", "Parada A", -58.40), item("b", "Parada B", -58.41)]} warehouses={WH} defaultWarehouseId={1}
    editable onOrder={() => {}} homes={homes} assignedDriverId={9} />);
  const inicio = screen.getByLabelText("Inicio") as HTMLSelectElement;
  expect(inicio.value).toBe("wh:1");
  const opciones = Array.from(inicio.options).map((o) => o.textContent);
  expect(opciones).toContain("Domicilio del chofer (Beto Ruiz)");
  expect(opciones).toContain("Ana Gómez · Mitre 100, Morón");
  expect(opciones).not.toContain("Beto Ruiz · Belgrano 50, Quilmes");

  fireEvent.change(screen.getByLabelText("Fin"), { target: { value: "home:9" } });
  expect(tooltipText(markerFor(markers, "Fin"))).toBe("Fin · Domicilio de Beto Ruiz");
  expect(markerFor(markers, "Fin").latlng).toEqual([-34.72, -58.25]);
});
