// Turbo · En vivo sin el mapa (Leaflet viene de un CDN y acá no carga): los
// números, la lista, las acciones del popup y el sonido. El popup de una tienda
// se dibuja a mano en el contenedor del mapa, donde la pantalla escucha sus
// botones (abrirPopup).
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import TurboVivoPage from "./TurboVivoPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";
import { TurboHoy } from "../lib/mapLayers";
import { htmlTienda, Store, VistaVivo } from "../lib/turboPopup";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;
// react-router-dom v7 no resuelve bajo el jest de este repo (ver
// AdminSidebar.test.tsx): mock virtual, la pantalla solo usa useNavigate.
jest.mock("react-router-dom", () => ({ useNavigate: () => jest.fn() }), { virtual: true });

const turbo = (over: Partial<TurboHoy> = {}): TurboHoy => ({
  delivery_id: 7, tracking: "T7", store_id: 1, store_name: "Tienda Sur", tienda: { lat: -34.6, lng: -58.4 }, destino: { lat: -34.61, lng: -58.41 },
  nombre_destinatario: "Juan Comprador", direccion: null, localidad: null, entro_at: null, vence_at: null, seconds_to_deadline: null, distancia_km: 1.2,
  estado: "SIN_CHOFER", estado_at: null, detalle: "sin despacho automático, motivo probable: fuera de franja", terminal: false, chofer: null, recorrido: null,
  hitos: { pickup_arrived_at: null, collected_at: null, pickup_done_at: null, delivery_arrived_at: null, delivery_done_at: null },
  despacho: null, ...over,
});
const live = (turbos: TurboHoy[], resumen: Record<string, number> = { total: turbos.length, sin_chofer: turbos.length }, stores: any[] = [], vista?: Partial<VistaVivo>) => ({
  ok: true, now: new Date().toISOString(), date: "2026-10-31", ultimo_dato_ml: null,
  config: { rings: [], store_driver_radius_km: null, position_max_age_minutes: 10, ...(vista ? { vista } : {}) },
  stores, turbos, resumen, offers: [], drivers: [],
});

type Pedido = { path: string; method: string; body: any };
let pedidos: Pedido[];
function responder({ turbos = [turbo()], activo = true, despacho = { ok: true, dispatched: true, offers: [{}, {}], warnings: ["FORCED"] } as any, resumen = undefined as Record<string, number> | undefined, stores = [] as any[], vista = undefined as Partial<VistaVivo> | undefined } = {}) {
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    pedidos.push({ path, method, body: init.body ? JSON.parse(init.body) : null });
    const body = path === "/v2/turbo/live" ? live(turbos, resumen, stores, vista)
      : path === "/v2/turbo/config" ? { ok: true, config: { active: activo } }
      : path === "/v2/turbo/dispatches" && method === "POST" ? despacho
      : { ok: true };
    return { ok: true, status: 200, json: async () => body } as any;
  });
}
const posts = (path: string) => pedidos.filter((p) => p.method === "POST" && p.path === path);

// El popup de la tienda (acordeón) en el contenedor del mapa, con los Turbos
// que se le pasen; los botones se buscan por su data-*.
const TIENDA: Store = { id: 1, name: "Tienda Sur", address: null, lat: -34.6, lng: -58.4, estado: "ESCALADO", turbos: { total: 1, abiertos: 1, escalados: 1, ofreciendo: 0, entregados: 0 } };
async function abrirPopup(turbos: TurboHoy[]) {
  const mapa = (await screen.findByText("Cargando el mapa…")).parentElement!;
  const pop = document.createElement("div");
  pop.innerHTML = htmlTienda(TIENDA, { turbos, drivers: [] }, Date.now());
  mapa.appendChild(pop);
  return (sel: string) => pop.querySelector(sel) as HTMLElement;
}

beforeEach(() => {
  localStorage.clear();
  pedidos = [];
  mockAuthFetch.mockReset();
  (useAuth as jest.Mock).mockReturnValue({ token: "tok", permissions: ["turbo.ver", "turbo.despachar"] });
});

// M8: el sonido guardado como prendido decía «activado» después de recargar,
// pero el navegador no lo dejaba sonar hasta un toque.
test("sonido prendido pero bloqueado por el navegador: lo dice, y un toque en la página lo habilita", async () => {
  localStorage.setItem("turbo-vivo-sonido", "1");
  let permitido = false;
  class ContextoFalso {
    state = permitido ? "running" : "suspended";
    currentTime = 0;
    destination = {};
    resume = jest.fn(async () => { if (permitido) this.state = "running"; });
    createOscillator() { return { type: "", frequency: { value: 0, setValueAtTime: jest.fn() }, connect: jest.fn(), start: jest.fn(), stop: jest.fn() }; }
    createGain() { return { gain: { value: 0 }, connect: jest.fn() }; }
  }
  (window as any).AudioContext = ContextoFalso;
  try {
    responder();
    render(<TurboVivoPage />);
    expect(await screen.findByText(/tocá en cualquier lado para habilitar el sonido/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Tocá para habilitar el sonido/ })).toBeInTheDocument();
    permitido = true;
    fireEvent.pointerDown(document.body);
    expect(await screen.findByRole("button", { name: /Sonido activado/ })).toBeInTheDocument();
    expect(screen.queryByText(/tocá en cualquier lado/)).toBeNull();
  } finally { delete (window as any).AudioContext; }
});

// B16: el aviso de abajo decía «Asignando…» en cualquier acción, y un despacho
// que no ofrecía mostraba el código crudo (ALREADY_ROUTED).
test("ofrecer: mientras corre dice «Ofreciendo…», y si no se pudo, el motivo en castellano", async () => {
  let soltar: () => void = () => {};
  responder({ despacho: { ok: true, dispatched: false, skipped: "ALREADY_ROUTED", route_id: 55 } });
  const responderBase = mockAuthFetch.getMockImplementation()!;
  mockAuthFetch.mockImplementation((path: string, init: any = {}) =>
    path === "/v2/turbo/dispatches" ? new Promise((r) => { soltar = () => r(responderBase(path, init)); }) : responderBase(path, init));
  render(<TurboVivoPage />);
  await screen.findByText(/Juan Comprador/);
  const boton = await abrirPopup([turbo()]);
  fireEvent.click(boton('[data-reofrecer="7"]'));
  expect(await screen.findByText("Ofreciendo…")).toBeInTheDocument();
  expect(screen.queryByText("Asignando…")).toBeNull();
  await act(async () => { soltar(); });
  expect(await screen.findByText("No se pudo ofrecer: ya está en otro recorrido (recorrido #55)")).toBeInTheDocument();
  expect(posts("/v2/turbo/dispatches")[0].body).toEqual({ delivery_id: 7, force: true });
});

// M4: «Ofrecer a los choferes» (hoy «reofrecer a todos» sin despacho vivo)
// fuerza el despacho y saltea el interruptor general sin decir nada.
test("con el despacho automático apagado, ofrecer pregunta antes; si no se confirma, no se pide nada", async () => {
  responder({ activo: false });
  const confirmar = jest.spyOn(window, "confirm").mockReturnValue(false);
  try {
    render(<TurboVivoPage />);
    await screen.findByText(/Juan Comprador/);
    const boton = await abrirPopup([turbo()]);
    fireEvent.click(boton('[data-reofrecer="7"]'));
    await waitFor(() => expect(confirmar).toHaveBeenCalledWith("El despacho automático de Turbo está apagado. ¿Ofrecerlo a los choferes igual?"));
    await waitFor(() => expect(screen.queryByText("Ofreciendo…")).toBeNull());
    expect(posts("/v2/turbo/dispatches")).toHaveLength(0);

    confirmar.mockReturnValue(true);
    fireEvent.click(boton('[data-reofrecer="7"]'));
    expect(await screen.findByText("Ofrecido a 2 choferes")).toBeInTheDocument();
    expect(posts("/v2/turbo/dispatches")[0].body).toEqual({ delivery_id: 7, force: true });
  } finally { confirmar.mockRestore(); }
});

// Ticket 133: un solo «reofrecer a todos». Con despacho vivo (escalado o
// todavía en oferta) vuelve a empezar sus anillos; no crea otro despacho.
test("reofrecer a todos con despacho vivo: pide el reoffer de ese despacho, también si estaba en oferta", async () => {
  const despacho = (status: string) => ({ route_id: 9, status, route_status: "PLANNED", ring: 1, warnings: [], offers_count: 1, escalated_at: null, distance_km: 1 });
  const turbos = [turbo({ despacho: despacho("ESCALATED") }), turbo({ delivery_id: 8, tracking: "T8", nombre_destinatario: "Ana Compradora", despacho: { ...despacho("OFFERING"), route_id: 10 } })];
  responder({ turbos });
  render(<TurboVivoPage />);
  await screen.findByText(/Ana Compradora/);
  const boton = await abrirPopup(turbos);
  expect(boton('[data-reofrecer="7"]').textContent).toBe("Reofrecer a todos según las reglas");
  const reoffers = () => pedidos.filter((p) => p.method === "POST" && /^\/v2\/turbo\/dispatches\/\d+\/reoffer$/.test(p.path)).map((p) => p.path);
  fireEvent.click(boton('[data-reofrecer="7"]'));
  await waitFor(() => expect(reoffers()).toHaveLength(1));
  await waitFor(() => expect(screen.queryByText("Reofertando…")).toBeNull());
  fireEvent.click(boton('[data-reofrecer="8"]'));
  await waitFor(() => expect(reoffers()).toHaveLength(2));
  expect(reoffers().sort()).toEqual(["/v2/turbo/dispatches/10/reoffer", "/v2/turbo/dispatches/9/reoffer"]);
  expect(posts("/v2/turbo/dispatches")).toHaveLength(0);
  // La lista ya no trae acciones: están en el popup.
  expect(screen.queryByRole("button", { name: /reofrecer a todos|ofrecer desde la tienda/ })).toBeNull();
});

// Promesa de ML: un programado no es «sin chofer» ni «del día» si es para
// otro día, y «ofrecer ahora» pregunta antes de adelantarlo.
test("programados: su contador, fuera de «Turbos del día» si son para otro día, y «ofrecer ahora» pregunta antes", async () => {
  const prog = turbo({
    delivery_id: 8, tracking: "T8", nombre_destinatario: "Ana Compradora", estado: "PROGRAMADO",
    detalle: "para mañana de 10:00 a 12:00 · sale a ofrecerse a las 08:30",
    despacho: { route_id: 12, status: "SCHEDULED", route_status: "PLANNED", ring: 0, warnings: [], offers_count: 0, escalated_at: null, distance_km: 1, scheduled_date: "2026-11-04" },
  });
  responder({ turbos: [turbo(), prog], resumen: { total: 2, sin_chofer: 1, programados: 1, para_otro_dia: 1 } });
  const confirmar = jest.spyOn(window, "confirm").mockReturnValue(false);
  try {
    render(<TurboVivoPage />);
    expect(await screen.findByText(/Ana Compradora/)).toBeInTheDocument();
    expect(screen.getByText("Turbos del día").parentElement!.textContent).toBe("Turbos del día1");
    expect(screen.getByText("Programados").parentElement!.textContent).toBe("Programados11 para otro día");
    // En la lista: para resolver, con el día.
    expect(screen.getByText("programado · 04/11")).toBeInTheDocument();
    const boton = await abrirPopup([turbo(), prog]);
    expect(boton('[data-reofrecer="8"]').textContent).toBe("Ofrecer ahora");
    fireEvent.click(boton('[data-reofrecer="8"]'));
    expect(confirmar).toHaveBeenCalledWith("Este Turbo es para el 04/11 (para mañana de 10:00 a 12:00 · sale a ofrecerse a las 08:30). ¿Ofrecerlo ahora igual?");
    expect(posts("/v2/turbo/dispatches/12/reoffer")).toHaveLength(0);
    confirmar.mockReturnValue(true);
    fireEvent.click(boton('[data-reofrecer="8"]'));
    await waitFor(() => expect(posts("/v2/turbo/dispatches/12/reoffer")).toHaveLength(1));
  } finally { confirmar.mockRestore(); }
});

// M3: los Turbos abiertos de días anteriores se veían como de hoy (solo la
// hora) y sumaban en «Turbos del día».
test("un Turbo de un día anterior: la fila dice el día que entró y el vencimiento con su día; «Turbos del día» no lo cuenta", async () => {
  const ayer = turbo({
    delivery_id: 8, estado: "EN_CAMINO", detalle: "retirado en la tienda", entro_at: "2026-10-30T12:26:00Z",
    vence_at: "2026-10-30T15:00:00Z", seconds_to_deadline: -3600, de_dias_anteriores: true,
  });
  responder({ turbos: [ayer, turbo()], resumen: { total: 2, sin_chofer: 1, en_camino: 1, arrastrados: 1 } });
  render(<TurboVivoPage />);
  expect(await screen.findByText("30/10")).toHaveAttribute("title", expect.stringMatching(/^Entró el 30\/10 a las 09:26/));
  // A la derecha, en corto; el día y la hora del vencimiento, en el título.
  expect(screen.getByText("vencido").closest("button")).toHaveAttribute("title", expect.stringMatching(/en camino · vence 30\/10 12:00/));
  expect(screen.getByText("Turbos del día").parentElement!.textContent).toBe("Turbos del día1+1 de días anteriores");
});

// Tiendas marcadas con envíos Turbo: una sin marcar a la que le entró un Turbo
// sale igual, con un «!» en la lista; sin ninguna marcada, la pantalla dice
// dónde se marcan.
const tiendaSur = (turbo_enabled: boolean) => ({
  id: 1, name: "Tienda Sur", address: null, lat: -34.6, lng: -58.4, turbo_enabled, estado: "ESCALADO",
  turbos: { total: 1, abiertos: 1, escalados: 1, ofreciendo: 0, entregados: 0 },
});
test("tienda sin marcar con un Turbo: «!» en la fila y aviso de que ninguna está marcada", async () => {
  responder({ stores: [tiendaSur(false)] });
  render(<TurboVivoPage />);
  expect(await screen.findByLabelText(/No está marcada con envíos Turbo/)).toHaveTextContent("!");
  expect(screen.getByText(/Ninguna tienda está marcada con envíos Turbo/)).toBeInTheDocument();
});
test("tienda marcada: sin «!» ni aviso", async () => {
  responder({ stores: [tiendaSur(true)] });
  render(<TurboVivoPage />);
  expect(await screen.findByText(/Juan Comprador/)).toBeInTheDocument();
  expect(screen.queryByLabelText(/No está marcada con envíos Turbo/)).toBeNull();
  expect(screen.queryByText(/Ninguna tienda está marcada/)).toBeNull();
});

// Filtro por tienda (pedido 3-nov): el selector trae las tiendas con Turbos
// hoy (las de más abiertos primero) y la lista queda solo con los de la elegida.
test("filtrar por tienda: el selector lista las tiendas con Turbos hoy y la lista muestra solo los de la elegida", async () => {
  responder({ turbos: [
    turbo(),
    turbo({ delivery_id: 9, tracking: "T9", store_id: 2, store_name: "Tienda Norte", nombre_destinatario: "Ana Compradora" }),
    turbo({ delivery_id: 10, tracking: "T10", store_id: 2, store_name: "Tienda Norte", nombre_destinatario: "Beto Comprador", estado: "ENTREGADO", terminal: true, detalle: null }),
  ] });
  render(<TurboVivoPage />);
  await screen.findByText(/Juan Comprador/);
  const sel = screen.getByLabelText("Tienda") as HTMLSelectElement;
  expect(Array.from(sel.options).map((o) => o.textContent)).toEqual(["Todas las tiendas", "Tienda Norte · 2 Turbos (1 abierto)", "Tienda Sur · 1 Turbo"]);
  fireEvent.change(sel, { target: { value: "2" } });
  expect(screen.queryByText(/Juan Comprador/)).toBeNull();
  expect(screen.getByText(/Ana Compradora/)).toBeInTheDocument();
  // El entregado, en «Cerrados», plegado.
  expect(screen.queryByText(/Beto Comprador/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Cerrados · 1/ }));
  expect(screen.getByText(/Beto Comprador/)).toBeInTheDocument();
  fireEvent.change(sel, { target: { value: "" } });
  expect(screen.getByText(/Juan Comprador/)).toBeInTheDocument();
});

// Más casos del filtro por tienda: con los grupos de la lista, y que sobreviva
// a la recarga aunque a la tienda se le vayan los Turbos.
const norte = (over: Partial<TurboHoy> = {}) => turbo({ delivery_id: 9, tracking: "T9", store_id: 2, store_name: "Tienda Norte", nombre_destinatario: "Ana Compradora", ...over });
test("filtro por tienda con los grupos de la lista: para resolver, en curso y los cerrados plegados", async () => {
  responder({ turbos: [
    turbo(),
    norte(),
    norte({ delivery_id: 10, tracking: "T10", nombre_destinatario: "Beto Comprador", estado: "EN_CAMINO", detalle: "retirado en la tienda" }),
    norte({ delivery_id: 11, tracking: "T11", nombre_destinatario: "Carla Compradora", estado: "ENTREGADO", terminal: true, detalle: null }),
  ] });
  render(<TurboVivoPage />);
  await screen.findByText(/Juan Comprador/);
  fireEvent.change(screen.getByLabelText("Tienda"), { target: { value: "2" } });
  expect(screen.getByText("Para resolver · 1")).toBeInTheDocument();
  expect(screen.getByText("En curso · 1")).toBeInTheDocument();
  expect(screen.getByText(/Ana Compradora/)).toBeInTheDocument();
  expect(screen.getByText(/Beto Comprador/)).toBeInTheDocument();
  expect(screen.queryByText(/Carla Compradora/)).toBeNull();
  expect(screen.queryByText(/Juan Comprador/)).toBeNull();
  const cerrados = screen.getByRole("button", { name: /Cerrados · 1/ });
  expect(cerrados).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(cerrados);
  expect(cerrados).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText(/Carla Compradora/)).toBeInTheDocument();
  expect(screen.queryByText(/Juan Comprador/)).toBeNull();
});

test("el filtro por tienda sigue después de recargar, aunque a la tienda se le vayan todos los Turbos", async () => {
  let turbos = [turbo(), norte()];
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    pedidos.push({ path, method: init.method ?? "GET", body: null });
    const body = path === "/v2/turbo/live" ? live(turbos) : { ok: true, config: { active: true } };
    return { ok: true, status: 200, json: async () => body } as any;
  });
  render(<TurboVivoPage />);
  await screen.findByText(/Ana Compradora/);
  const sel = screen.getByLabelText("Tienda") as HTMLSelectElement;
  fireEvent.change(sel, { target: { value: "2" } });
  turbos = [turbo(), norte(), norte({ delivery_id: 12, tracking: "T12", nombre_destinatario: "Dora Compradora" }), turbo({ delivery_id: 13, tracking: "T13", nombre_destinatario: "Eva Compradora" })];
  fireEvent.click(screen.getByRole("button", { name: "Actualizar" }));
  expect(await screen.findByText(/Dora Compradora/)).toBeInTheDocument();
  expect(screen.queryByText(/Eva Compradora/)).toBeNull();
  expect(sel.value).toBe("2");
  turbos = [turbo()];
  fireEvent.click(screen.getByRole("button", { name: "Actualizar" }));
  expect(await screen.findByText("Nada con ese filtro.")).toBeInTheDocument();
  expect(sel.value).toBe("2");
  expect(Array.from(sel.options).map((o) => o.textContent)).toContain("Tienda 2 · 0 Turbos");
});

// La vista de la lista la elige un Administrador Total y llega con /live.
test("vista por tienda: una fila por tienda, la más urgente primero y abierta; sin el selector de tienda", async () => {
  responder({ vista: { lista: "tienda" }, turbos: [
    norte({ estado: "EN_CAMINO", detalle: "retirado en la tienda" }),
    turbo(),
    turbo({ delivery_id: 11, tracking: "T11", nombre_destinatario: "Carla Compradora" }),
  ] });
  render(<TurboVivoPage />);
  const sur = await screen.findByRole("button", { name: /Tienda Sur/ });
  const norteBtn = screen.getByRole("button", { name: /Tienda Norte/ });
  expect(sur.compareDocumentPosition(norteBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(sur).toHaveAttribute("aria-expanded", "true");
  expect(sur.textContent).toContain("2 sin chofer");
  expect(screen.getByText(/Carla Compradora/)).toBeInTheDocument();
  expect(screen.queryByText(/Ana Compradora/)).toBeNull();
  expect(screen.queryByLabelText("Tienda")).toBeNull();
  fireEvent.click(norteBtn);
  expect(screen.getByText(/Ana Compradora/)).toBeInTheDocument();
  expect(screen.queryByText(/Carla Compradora/)).toBeNull();
});

test("vista tabla: abiertos por vencimiento, orden por tienda y «Todos» suma los cerrados", async () => {
  const ahora = Date.now();
  responder({ vista: { lista: "tabla" }, turbos: [
    turbo({ vence_at: new Date(ahora + 50 * 60000).toISOString(), seconds_to_deadline: 3000 }),
    norte({ vence_at: new Date(ahora + 10 * 60000).toISOString(), seconds_to_deadline: 600 }),
    norte({ delivery_id: 12, tracking: "T12", nombre_destinatario: "Carla Compradora", estado: "ENTREGADO", terminal: true, detalle: null }),
  ] });
  render(<TurboVivoPage />);
  await screen.findByRole("button", { name: "Ordenar por vence" });
  const nombres = () => screen.getAllByText(/Compra(dor|dora)$/).map((e) => e.textContent);
  expect(nombres()).toEqual(["Ana Compradora", "Juan Comprador"]);
  fireEvent.click(screen.getByRole("button", { name: "Ordenar por tienda" }));
  expect(nombres()).toEqual(["Ana Compradora", "Juan Comprador"]);
  fireEvent.click(screen.getByRole("button", { name: /Todos · 3/ }));
  expect(nombres()).toEqual(["Ana Compradora", "Carla Compradora", "Juan Comprador"]);
});
