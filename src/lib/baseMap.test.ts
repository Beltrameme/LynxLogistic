// Marcadores armados con el DOM: el texto nunca se interpreta como HTML.
import { boxElement, createBaseMap, numberIcon, SMOOTH_ZOOM } from "./baseMap";

test("el texto de la cajita va como texto, aunque traiga HTML", () => {
  const el = boxElement(24, `<img src=x onerror="alert(1)">`, { background: "#fff" });
  expect(el.children).toHaveLength(0);
  expect(el.textContent).toBe(`<img src=x onerror="alert(1)">`);
  expect(el.style.width).toBe("24px");
});

test("numberIcon: tamaño, anclado al centro y un elemento por llamada", () => {
  const L: any = { divIcon: (o: any) => o };
  const a: any = numberIcon(L, "3", "#2f7cf6", { size: 30 });
  const b: any = numberIcon(L, "3", "#2f7cf6", { size: 30 });
  expect(a.iconSize).toEqual([30, 30]);
  expect(a.iconAnchor).toEqual([15, 15]);
  expect(a.html.textContent).toBe("3");
  expect(a.html).not.toBe(b.html);
});

test("createBaseMap: zoom suave y la capa de OpenStreetMap", () => {
  const map: any = { setView: jest.fn(() => map) };
  const tile = { addTo: jest.fn() };
  const L: any = { map: jest.fn(() => map), tileLayer: jest.fn(() => tile) };
  const el = document.createElement("div");
  expect(createBaseMap(L, el, { center: [-34.6, -58.4], zoom: 11, maxZoom: 19 })).toBe(map);
  expect(L.map).toHaveBeenCalledWith(el, { zoomControl: true, preferCanvas: false, ...SMOOTH_ZOOM });
  expect(map.setView).toHaveBeenCalledWith([-34.6, -58.4], 11);
  expect(L.tileLayer.mock.calls[0][1]).toEqual({ maxZoom: 19, attribution: "© OpenStreetMap" });
  expect(tile.addTo).toHaveBeenCalledWith(map);
});

test("createBaseMap: zoomStep pisa el paso del zoom suave solo en ese mapa", () => {
  const map: any = { setView: jest.fn(() => map) };
  const L: any = { map: jest.fn(() => map), tileLayer: jest.fn(() => ({ addTo: jest.fn() })) };
  const el = document.createElement("div");
  createBaseMap(L, el, { center: [-34.6, -58.4], zoom: 12, zoomStep: { zoomSnap: 0.5, zoomDelta: 1, wheelPxPerZoomLevel: 100 } });
  expect(L.map).toHaveBeenCalledWith(el, { zoomControl: true, preferCanvas: false, zoomSnap: 0.5, zoomDelta: 1, wheelPxPerZoomLevel: 100 });
  expect(SMOOTH_ZOOM).toEqual({ zoomSnap: 0.25, zoomDelta: 0.5, wheelPxPerZoomLevel: 200 });
});
