// El popup de la tienda queda abierto después de ofrecer o asignar un Turbo
// (lo pidió Mariano, 12-nov-2026): solo cambia el estado del Turbo, que se
// rearma al recargar. Acá el mapa es un doble que acepta cualquier llamada de
// Leaflet; lo único que se mira es si la pantalla le pide cerrar el popup.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import TurboVivoPage from "./TurboVivoPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";
import { TurboHoy } from "../lib/mapLayers";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
jest.mock("react-router-dom", () => ({ useNavigate: () => jest.fn() }), { virtual: true });

const mockCerrarPopup = jest.fn();
jest.mock("../hooks/useLeafletMap", () => {
  // Cualquier propiedad o llamada devuelve el mismo doble (L.marker(...).addTo(...),
  // grupos.clearLayers(), etc.); no es una promesa ni se convierte en texto.
  const doble: any = new Proxy(function () {}, {
    get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : doble),
    apply: () => doble,
  });
  const map = new Proxy({}, { get: (_t, k) => (k === "closePopup" ? mockCerrarPopup : k === "then" || typeof k === "symbol" ? undefined : doble) });
  const leafletMap = { L: doble, map, extra: doble };
  return { useLeafletMap: () => ({ ready: true, leafletMap }) };
});
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const turbo: TurboHoy = {
  delivery_id: 7, tracking: "T7", store_id: 1, store_name: "Tienda Sur", tienda: { lat: -34.6, lng: -58.4 }, destino: { lat: -34.61, lng: -58.41 },
  nombre_destinatario: "Juan Comprador", direccion: null, localidad: null, entro_at: null, vence_at: null, seconds_to_deadline: null, distancia_km: 1.2,
  estado: "SIN_CHOFER", estado_at: null, detalle: null, terminal: false, chofer: null, recorrido: null,
  hitos: { pickup_arrived_at: null, collected_at: null, pickup_done_at: null, delivery_arrived_at: null, delivery_done_at: null },
  despacho: null,
} as TurboHoy;

let pedidos: { path: string; method: string }[];
beforeEach(() => {
  pedidos = [];
  mockCerrarPopup.mockReset();
  mockAuthFetch.mockReset();
  (useAuth as jest.Mock).mockReturnValue({ token: "tok", permissions: ["turbo.ver", "turbo.despachar"] });
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    pedidos.push({ path, method });
    const body = path === "/v2/turbo/live"
      ? { ok: true, now: new Date().toISOString(), date: "2026-11-12", ultimo_dato_ml: null,
          config: { rings: [], store_driver_radius_km: null, position_max_age_minutes: 10 },
          stores: [], turbos: [turbo], resumen: { total: 1, sin_chofer: 1 }, offers: [], drivers: [] }
      : path === "/v2/turbo/dispatches/offer" ? { ok: true, seconds: 60, driver: { nombre: "Chofer Uno" } }
      : { ok: true };
    return { ok: true, status: 200, json: async () => body } as any;
  });
});

// El popup como lo arma lib/turboPopup: el selector de chofer y los botones,
// dentro del contenedor del mapa (donde la pantalla escucha los clics).
async function popupConChofer() {
  render(<TurboVivoPage />);
  await screen.findByText(/Juan Comprador/);
  // El popup es HTML suelto dentro del contenedor del mapa: no hay otra forma de llegar.
  // eslint-disable-next-line testing-library/no-node-access
  const mapa = document.querySelector("div[style*=\"height: 640px\"]") as HTMLElement;
  const pop = document.createElement("div");
  pop.className = "leaflet-popup";
  pop.innerHTML = `<select id="tv-sel-7"><option value="42" selected>Chofer Uno</option></select>`
    + `<button type="button" data-ofrecer-a="7">Ofrecer</button><button type="button" data-asignar="7">Asignar sin preguntar</button>`;
  mapa.appendChild(pop);
  return (sel: string) => pop.querySelector(sel) as HTMLElement;
}
const vueltasLive = () => pedidos.filter((p) => p.path === "/v2/turbo/live").length;

test("ofrecer a un chofer desde el popup: lo ofrece, recarga y no cierra el popup", async () => {
  const boton = await popupConChofer();
  const antes = vueltasLive();
  boton("[data-ofrecer-a=\"7\"]").focus();
  fireEvent.click(boton("[data-ofrecer-a=\"7\"]"));
  expect(await screen.findByText(/ofrecido a Chofer Uno/)).toBeInTheDocument();
  expect(pedidos.filter((p) => p.method === "POST" && p.path === "/v2/turbo/dispatches/offer")).toHaveLength(1);
  await waitFor(() => expect(vueltasLive()).toBeGreaterThan(antes));
  expect(mockCerrarPopup).not.toHaveBeenCalled();
  // El foco sale del botón: si no, el popup no se rearma con el estado nuevo.
  expect(boton("[data-ofrecer-a=\"7\"]")).not.toHaveFocus();
});

test("asignar sin preguntar desde el popup: lo asigna, recarga y no cierra el popup", async () => {
  const confirmar = jest.spyOn(window, "confirm").mockReturnValue(true);
  try {
    const boton = await popupConChofer();
    const antes = vueltasLive();
    fireEvent.click(boton("[data-asignar=\"7\"]"));
    await waitFor(() => expect(pedidos.filter((p) => p.method === "POST" && p.path === "/v2/turbo/dispatches/manual")).toHaveLength(1));
    await waitFor(() => expect(vueltasLive()).toBeGreaterThan(antes));
    expect(mockCerrarPopup).not.toHaveBeenCalled();
  } finally { confirmar.mockRestore(); }
});
