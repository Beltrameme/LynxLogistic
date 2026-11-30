import {
  abiertosLugar, aplicarEstado, desborde, estadoLugar, etiquetaLugar, lugarDeTienda, lugaresDe, domicilioDe, Driver, escucharPopup, fmtTime, fmtPlan, fmtVence, htmlTienda, leerEstado, motivoSinChofer, mostrarTurbo, pedidoAsignar, PopupLike,
  refrescarPopup, resumenTurbo, rotularOfrecer, Store, vistaDe, VistaPopup, VivoPopup,
} from "./turboPopup";
import { TURBO_ESTADO_COLOR, TurboHoy } from "./mapLayers";

// Popup falso: update() rearma el contenido como Leaflet con el HTML nuevo, y
// cuenta si se pidió recentrar (autoPan prendido al rearmar).
function popupFalso(html: () => string) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  el.innerHTML = html();
  let recentrados = 0;
  const popup: PopupLike & { recentrados: () => number } = {
    options: { autoPan: true },
    getElement: () => el,
    update: jest.fn(() => { if (popup.options.autoPan) recentrados++; el.innerHTML = html(); }),
    recentrados: () => recentrados,
  };
  return { el, popup };
}
type Op = [string, string];
const contenido = (orden: Op[]) =>
  `<select id="tv-sel-7">${orden.map(([id, n]) => `<option value="${id}" data-nombre="${n}">${n} · moto · 1.0 km</option>`).join("")}</select>` +
  `<button data-ofrecer-a="7">Ofrecer a ${orden[0]?.[1] ?? "este chofer"}</button>`;
const sel = (el: HTMLElement) => el.querySelector("select") as HTMLSelectElement;
const boton = (el: HTMLElement) => el.querySelector("button")!.textContent;

afterEach(() => { document.body.innerHTML = ""; });

test("el chofer elegido sobrevive al sondeo aunque cambie el orden, el botón lo nombra y no se recentra", () => {
  let orden: Op[] = [["1", "Pedro"], ["2", "Juan"]];
  const { el, popup } = popupFalso(() => contenido(orden));
  sel(el).value = "2"; rotularOfrecer(el, sel(el));
  expect(boton(el)).toBe("Ofrecer a Juan");
  orden = [["3", "Ana"], ["1", "Pedro"], ["2", "Juan"]];
  expect(refrescarPopup(popup, document.body)).toBe(true);
  expect(sel(el).value).toBe("2");
  expect(boton(el)).toBe("Ofrecer a Juan");
  expect(popup.recentrados()).toBe(0);
  expect(popup.options.autoPan).toBe(true);
});

test("si el elegido ya no está en la lista, queda el primero y el botón lo dice", () => {
  let orden: Op[] = [["1", "Pedro"], ["2", "Juan"]];
  const { el, popup } = popupFalso(() => contenido(orden));
  sel(el).value = "2";
  orden = [["3", "Ana"], ["1", "Pedro"]];
  refrescarPopup(popup, document.body);
  expect(sel(el).value).toBe("3");
  expect(boton(el)).toBe("Ofrecer a Ana");
});

test("mientras el coordinador lo usa (foco adentro) no se toca", () => {
  const { el, popup } = popupFalso(() => contenido([["1", "Pedro"], ["2", "Juan"]]));
  sel(el).value = "2";
  sel(el).focus();
  expect(document.activeElement).toBe(sel(el));
  expect(refrescarPopup(popup)).toBe(false);
  expect(popup.update).not.toHaveBeenCalled();
  expect(sel(el).value).toBe("2");
});

test("el nombre del chofer va como texto en el botón", () => {
  const { el } = popupFalso(() => `<select id="tv-sel-7"><option value="1" data-nombre="&lt;img src=x&gt;">x</option></select><button data-ofrecer-a="7"></button>`);
  rotularOfrecer(el, sel(el));
  expect(boton(el)).toBe("Ofrecer a <img src=x>");
  expect(el.querySelector("button img")).toBeNull();
});

/* ===== El contenido del popup y sus botones (T1, T7) ===== */

const AHORA = Date.parse("2026-10-31T15:00:00Z");
const turbo = (over: Partial<TurboHoy> = {}): TurboHoy => ({
  delivery_id: 7, tracking: "T7", store_id: 1, store_name: "Tienda Sur", tienda: { lat: -34.6, lng: -58.4 }, destino: { lat: -34.61, lng: -58.41 },
  nombre_destinatario: "Juan Comprador", direccion: null, localidad: null, entro_at: null, vence_at: null, seconds_to_deadline: null, distancia_km: 1.2,
  estado: "SIN_CHOFER", estado_at: null, detalle: "escalado: nadie contestó", terminal: false, chofer: null, recorrido: null,
  hitos: { pickup_arrived_at: null, collected_at: null, pickup_done_at: null, delivery_arrived_at: null, delivery_done_at: null },
  despacho: null, ...over,
});
const chofer = (over: Partial<Driver> = {}): Driver => ({
  driver_id: 1, username: "pedro", first_name: "Pedro", last_name: null, phone: null, vehiculo: null, tipo: "moto", lat: -34.6, lng: -58.4,
  recorded_at: new Date(AHORA).toISOString(), source: "background", turbo_enabled: true, turbo_active: true, turbo_route_id: null, turbos_abiertos: 0,
  estado: "ESPERANDO", ...over,
});
const tienda: Store = { id: 1, name: "Tienda Sur", address: "Sur 1", lat: -34.6, lng: -58.4, estado: "ESCALADO", turbos: { total: 1, abiertos: 1, escalados: 1, ofreciendo: 0, entregados: 0 } };
const PEDRO = { driver_id: 1, username: "pedro", first_name: "Pedro", last_name: null };
const montar = (live: VivoPopup) => { const el = document.createElement("div"); document.body.appendChild(el); el.innerHTML = htmlTienda(tienda, live, AHORA); return el; };
const acciones = () => ({ ofrecerA: jest.fn(), elegir: jest.fn(), reofrecer: jest.fn(), asignar: jest.fn() });

// T1: el popup se armó con el Turbo sin chofer; mientras el coordinador elige
// (foco en el selector: el popup no se rearma), Pedro lo acepta y el sondeo
// nuevo ya lo trae. El pedido no puede decir «vi a Pedro»: el servidor lo
// tomaría como visto y lo reemplazaría.
test("asignar sin preguntar desde el popup: aunque el último sondeo ya traiga al que aceptó, el pedido dice «lo vi sin chofer»", () => {
  const sinChofer: VivoPopup = { turbos: [turbo()], drivers: [chofer(), chofer({ driver_id: 2, username: "juan", first_name: "Juana" })] };
  const el = montar(sinChofer);
  const conPedro: VivoPopup = { ...sinChofer, turbos: [turbo({ estado: "CON_CHOFER", chofer: PEDRO, detalle: "todavía no salió" })] };
  const a = acciones();
  const pedidos: ReturnType<typeof pedidoAsignar>[] = [];
  a.asignar.mockImplementation((t: TurboHoy, id: number) => pedidos.push(pedidoAsignar(t, id)));
  const dejar = escucharPopup(el, () => conPedro, () => false, a);
  (el.querySelector("#tv-sel-7") as HTMLSelectElement).value = "2";
  (el.querySelector("[data-asignar]") as HTMLElement).click();
  expect(a.asignar).toHaveBeenCalledTimes(1);
  expect(pedidos).toEqual([{ delivery_id: 7, driver_id: 2, expected_driver_id: null }]);
  expect(a.ofrecerA).not.toHaveBeenCalled();
  dejar();
});

// Ticket 133: el botón principal ofrece, no asigna.
test("«Ofrecer a…» le pasa el Turbo y el chofer del selector, sin asignar", () => {
  const live: VivoPopup = { turbos: [turbo()], drivers: [chofer(), chofer({ driver_id: 2, username: "juan", first_name: "Juana" })] };
  const el = montar(live);
  const a = acciones();
  const dejar = escucharPopup(el, () => live, () => false, a);
  expect(el.querySelector('[data-ofrecer-a="7"]')!.textContent).toBe("Ofrecer a Pedro");
  const s = el.querySelector("#tv-sel-7") as HTMLSelectElement;
  s.value = "2"; s.dispatchEvent(new Event("change", { bubbles: true }));
  expect(el.querySelector('[data-ofrecer-a="7"]')!.textContent).toBe("Ofrecer a Juana");
  (el.querySelector('[data-ofrecer-a="7"]') as HTMLElement).click();
  expect(a.ofrecerA).toHaveBeenCalledWith(live.turbos[0], 2);
  expect(a.asignar).not.toHaveBeenCalled();
  dejar();
});

test("un Turbo sin chofer trae ofrecer, elegir, reofrecer a todos y asignar sin preguntar; también con el despacho en oferta", () => {
  const ofreciendo = turbo({ despacho: { route_id: 9, status: "OFFERING", route_status: "PLANNED", ring: 1, warnings: [], offers_count: 1, escalated_at: null, distance_km: 1 } });
  for (const t of [turbo(), ofreciendo]) {
    document.body.innerHTML = "";
    const el = montar({ turbos: [t], drivers: [chofer()] });
    const textos = Array.from(el.querySelectorAll("button")).map((b) => b.textContent);
    expect(textos).toEqual(expect.arrayContaining(["Ofrecer a Pedro", "Elegir tocando el mapa", "Reofrecer a todos según las reglas", "Asignar sin preguntar"]));
    expect(textos).not.toContain("Reofertar");
    expect(textos).not.toContain("Ofrecer a los choferes");
  }
});

test("los botones del popup: elegir en el mapa, reofrecer; y nada mientras corre otra acción", () => {
  const live: VivoPopup = { turbos: [turbo()], drivers: [chofer()] };
  const el = montar(live);
  const a = acciones();
  let ocupado = true;
  const dejar = escucharPopup(el, () => live, () => ocupado, a);
  (el.querySelector("[data-reofrecer]") as HTMLElement).click();
  (el.querySelector("[data-ofrecer-a]") as HTMLElement).click();
  expect(a.reofrecer).not.toHaveBeenCalled();
  expect(a.ofrecerA).not.toHaveBeenCalled();
  ocupado = false;
  (el.querySelector("[data-reofrecer]") as HTMLElement).click();
  (el.querySelector("[data-elegir]") as HTMLElement).click();
  expect(a.reofrecer).toHaveBeenCalledWith(live.turbos[0]);
  expect(a.elegir).toHaveBeenCalledWith(live.turbos[0]);
  dejar();
  (el.querySelector("[data-elegir]") as HTMLElement).click();
  expect(a.elegir).toHaveBeenCalledTimes(1);
});

// T7: las acciones dependían de «no hay chofer» y no del estado: un Turbo en
// camino sin recorrido (o no entregado) ofrecía Asignar/Ofrecer, que fallaban.
test("las acciones aparecen solo en los Turbos SIN_CHOFER", () => {
  const live: VivoPopup = {
    drivers: [chofer()],
    turbos: [
      turbo({ delivery_id: 1, estado: "EN_CAMINO", detalle: "en camino según Mercado Libre" }),
      turbo({ delivery_id: 2, estado: "NO_ENTREGADO", detalle: "no entregado según Mercado Libre" }),
      turbo({ delivery_id: 3, estado: "CON_CHOFER", chofer: PEDRO }),
      turbo({ delivery_id: 4 }),
    ],
  };
  const el = montar(live);
  for (const id of [1, 2, 3]) {
    expect(el.querySelector(`#tv-sel-${id}`)).toBeNull();
    expect(el.querySelector(`[data-ofrecer-a="${id}"],[data-elegir="${id}"],[data-reofrecer="${id}"],[data-asignar="${id}"]`)).toBeNull();
  }
  expect(el.querySelector("#tv-sel-4")).not.toBeNull();
  expect(el.querySelector('[data-ofrecer-a="4"]')).not.toBeNull();
  expect(el.querySelector('[data-reofrecer="4"]')).not.toBeNull();
  expect(el.querySelector('[data-asignar="4"]')).not.toBeNull();
});

// B15: la hora iba con la zona de la PC.
test("las horas van en hora argentina, sea cual sea la zona de la PC", () => {
  expect(fmtTime("2026-10-31T15:00:00Z")).toMatch(/^12:00/);
  expect(fmtTime(null)).toBe("—");
});

// B11: los cerrados se contaban todos como «entregados», también los cancelados.
test("la tienda cuenta los entregados y los cancelados por separado", () => {
  const live: VivoPopup = {
    drivers: [],
    turbos: [
      turbo({ delivery_id: 1, estado: "ENTREGADO", terminal: true }),
      turbo({ delivery_id: 2, estado: "CANCELADO", terminal: true }),
      turbo({ delivery_id: 3, estado: "CANCELADO", terminal: true }),
      turbo({ delivery_id: 4, estado: "NO_ENTREGADO" }),
    ],
  };
  const texto = montar(live).textContent;
  expect(texto).toContain("1 entregado hoy · 2 cancelados");
  expect(texto).not.toContain("3 entregados");
});

// M1: sin despacho, el motivo se deduce con las reglas de ahora: es probable.
test("el motivo de un Turbo sin despacho dice que es probable, sin repetirlo", () => {
  expect(motivoSinChofer({ despacho: null, detalle: "sin despacho automático: fuera de franja" }))
    .toBe("<b>Motivo probable:</b> sin despacho automático: fuera de franja");
  expect(motivoSinChofer({ despacho: null, detalle: "sin despacho automático, motivo probable: fuera de franja" }))
    .toBe("sin despacho automático, motivo probable: fuera de franja");
  const conDespacho = turbo({ despacho: { route_id: 9, status: "ESCALATED", route_status: "PLANNED", ring: 2, warnings: [], offers_count: 3, escalated_at: null, distance_km: null }, detalle: "escalado: nadie contestó" });
  expect(motivoSinChofer(conDespacho)).toBe("<b>Motivo:</b> escalado: nadie contestó");
  expect(montar({ drivers: [], turbos: [turbo({ detalle: "sin despacho automático: <fuera>" })] }).querySelector(".m b")?.textContent).toBe("Motivo probable:");
});

// N-viv-1: un Turbo en camino o no entregado sin chofer de Lynx (lo despachó
// la tienda por fuera) mostraba «Motivo probable: en camino según Mercado
// Libre» en rojo, al lado del rótulo verde «en camino».
test("un Turbo en camino o no entregado sin chofer de Lynx no lleva un «Motivo» en rojo", () => {
  const escalado = { route_id: 9, status: "ESCALATED", route_status: "PLANNED", ring: 2, warnings: ["RINGS_EXHAUSTED"], offers_count: 6, escalated_at: null, distance_km: null };
  const casos: Partial<TurboHoy>[] = [
    { estado: "EN_CAMINO", detalle: "en camino según Mercado Libre" },
    { estado: "NO_ENTREGADO", detalle: "no entregado según Mercado Libre" },
    { estado: "EN_CAMINO", detalle: "en camino según Mercado Libre", despacho: escalado },
  ];
  for (const over of casos) {
    const el = montar({ drivers: [], turbos: [turbo(over)] });
    expect(el.textContent).not.toMatch(/Motivo/);
    expect(el.textContent).toContain(`${over.detalle} · sin chofer de Lynx · comprador a 1.2 km de la tienda`);
    expect(el.querySelector(`.m[style*="${TURBO_ESTADO_COLOR.SIN_CHOFER}"]`)).toBeNull();
    document.body.innerHTML = "";
  }
  // Sin chofer de verdad, el motivo sigue en rojo.
  expect(montar({ drivers: [], turbos: [turbo()] }).querySelector(`.m[style*="${TURBO_ESTADO_COLOR.SIN_CHOFER}"]`)?.textContent).toMatch(/Motivo/);
});

// M3: un Turbo arrastrado de un día anterior se leía como de hoy.
test("un Turbo de un día anterior muestra el día del vencimiento; uno de hoy, solo la hora", () => {
  const enCamino = { estado: "EN_CAMINO" as const, chofer: PEDRO, detalle: "retirado en la tienda" };
  expect(montar({ drivers: [], turbos: [turbo({ ...enCamino, vence_at: "2026-10-30T15:00:00Z", de_dias_anteriores: true })] }).textContent).toMatch(/vence 30\/10 12:00/);
  document.body.innerHTML = "";
  const hoy = montar({ drivers: [], turbos: [turbo({ ...enCamino, vence_at: "2026-10-31T15:00:00Z" })] }).textContent;
  expect(hoy).toMatch(/vence 12:00/);
  expect(hoy).not.toMatch(/31\/10/);
});

// Tiendas marcadas con envíos Turbo: una sin marcar sale solo si hoy le entró
// un Turbo, y el popup lo avisa. Sin el dato (servidor viejo), no avisa.
test("una tienda sin marcar con envíos Turbo avisa en el popup; marcada o sin el dato, no", () => {
  const live: VivoPopup = { drivers: [], turbos: [turbo()] };
  const html = (s: Store) => { const el = document.createElement("div"); el.innerHTML = htmlTienda(s, live, AHORA); return el.textContent ?? ""; };
  expect(html({ ...tienda, turbo_enabled: false })).toContain("No está marcada con envíos Turbo");
  expect(html({ ...tienda, turbo_enabled: true })).not.toContain("No está marcada");
  expect(html(tienda)).not.toContain("No está marcada");
});

// Filtro por tienda (pedido 3-nov): desde el popup se ve solo esa tienda y,
// ya filtrada, se vuelve a todas. No le pide nada al servidor, así que va
// aunque corra otra acción.
test("filtrar por tienda desde el popup: «Ver solo esta tienda» y, ya filtrada, «Ver todas las tiendas»", () => {
  const live: VivoPopup = { turbos: [turbo()], drivers: [] };
  const el = montar(live);
  const a = { ...acciones(), soloTienda: jest.fn() };
  const dejar = escucharPopup(el, () => live, () => true, a);
  const ver = el.querySelector("[data-solo-tienda]") as HTMLElement;
  expect(ver.textContent).toBe("Ver solo esta tienda");
  ver.click();
  expect(a.soloTienda).toHaveBeenLastCalledWith(1);
  el.innerHTML = htmlTienda(tienda, live, AHORA, 1);
  const todas = el.querySelector("[data-solo-tienda]") as HTMLElement;
  expect(todas.textContent).toBe("Ver todas las tiendas");
  todas.click();
  expect(a.soloTienda).toHaveBeenLastCalledWith(null);
  dejar();
});

test("una tienda sin Turbos hoy no ofrece filtrar por ella", () => {
  expect(montar({ turbos: [], drivers: [] }).querySelector("[data-solo-tienda]")).toBeNull();
});

// La marca «Tiene envíos Turbo» desde el mapa (pedido 3-nov), como en Tiendas
// → Editar: sin marcar se ofrece marcar, marcada se ofrece quitar, y sin el
// dato no se ofrece nada. Va al servidor: no mientras corre otra acción.
test("marca de Turbo desde el popup: marcar la sin marcar, quitar la marcada, nada sin el dato", () => {
  const live: VivoPopup = { turbos: [turbo()], drivers: [] };
  const conMarca = (turbo_enabled?: boolean) => {
    const el = document.createElement("div"); document.body.appendChild(el);
    el.innerHTML = htmlTienda({ ...tienda, turbo_enabled }, live, AHORA);
    return el;
  };
  const sin = conMarca(false);
  expect(sin.querySelector("[data-marcar-turbo]")?.textContent).toBe("Marcar con envíos Turbo");
  expect(sin.querySelector("[data-desmarcar-turbo]")).toBeNull();
  const con = conMarca(true);
  expect(con.querySelector("[data-desmarcar-turbo]")?.textContent).toBe("Quitar la marca de Turbo");
  expect(con.querySelector("[data-marcar-turbo]")).toBeNull();
  const viejo = conMarca(undefined);
  expect(viejo.querySelector("[data-marcar-turbo],[data-desmarcar-turbo]")).toBeNull();

  const a = { ...acciones(), marcarTurbo: jest.fn() };
  let ocupado = true;
  const dejarSin = escucharPopup(sin, () => live, () => ocupado, a);
  const dejarCon = escucharPopup(con, () => live, () => ocupado, a);
  (sin.querySelector("[data-marcar-turbo]") as HTMLElement).click();
  expect(a.marcarTurbo).not.toHaveBeenCalled();
  ocupado = false;
  (sin.querySelector("[data-marcar-turbo]") as HTMLElement).click();
  (con.querySelector("[data-desmarcar-turbo]") as HTMLElement).click();
  expect(a.marcarTurbo.mock.calls).toEqual([[1, true], [1, false]]);
  dejarSin(); dejarCon();
});

// Programados (promesa de ML para otro día): las mismas acciones que un Turbo
// sin chofer, pero volver a las reglas es «Ofrecer ahora»; el detalle dice para cuándo.
test("un programado trae ofrecer, elegir, «Ofrecer ahora» y asignar sin preguntar, con su día y franja", () => {
  const prog = turbo({
    estado: "PROGRAMADO", detalle: "para mañana de 10:00 a 12:00 · sale a ofrecerse a las 08:30",
    despacho: { route_id: 9, status: "SCHEDULED", route_status: "PLANNED", ring: 0, warnings: [], offers_count: 0, escalated_at: null, distance_km: 1, scheduled_date: "2026-11-04" },
  });
  const el = montar({ turbos: [prog], drivers: [chofer()] });
  const textos = Array.from(el.querySelectorAll("button")).map((b) => b.textContent);
  expect(textos).toEqual(expect.arrayContaining(["Ofrecer a Pedro", "Elegir tocando el mapa", "Ofrecer ahora", "Asignar sin preguntar"]));
  expect(textos).not.toContain("Reofrecer a todos según las reglas");
  expect(el.textContent).toContain("para mañana de 10:00 a 12:00 · sale a ofrecerse a las 08:30");
  expect(el.textContent).not.toContain("Motivo");
  const a = acciones();
  const dejar = escucharPopup(el, () => ({ turbos: [prog], drivers: [chofer()] }), () => false, a);
  (el.querySelector('[data-reofrecer="7"]') as HTMLElement).click();
  expect(a.reofrecer).toHaveBeenCalledWith(prog);
  dejar();
});

test("el vencimiento de un programado lleva el día; el de uno de hoy, solo la hora", () => {
  const v = "2026-11-04T16:00:00Z";
  // El formato de la hora depende del ICU del entorno: se mira que vaya el día.
  expect(fmtVence(turbo({ estado: "PROGRAMADO" }), v)).toMatch(/^0?4\/11 /);
  expect(fmtVence(turbo(), v)).not.toMatch(/\//);
  const el = montar({ turbos: [turbo({ estado: "PROGRAMADO", vence_at: v, detalle: "para mañana de 11:00 a 13:00 · sale a ofrecerse a las 08:30" })], drivers: [] });
  expect(el.textContent).toMatch(/vence 0?4\/11 /);
});

test("plan del grupo: hora estimada de la entrega y holgura, o tarde; sin plan, nada", () => {
  expect(fmtPlan(null)).toBeNull();
  expect(fmtPlan({ eta: null, holgura_min: 5, estimado: false })).toBeNull();
  expect(fmtPlan({ eta: "2026-11-04T14:40:00Z", holgura_min: 25, estimado: false })).toMatch(/^llega ~.*11:40.* · sobran 25 min$/);
  expect(fmtPlan({ eta: "2026-11-04T15:10:00Z", holgura_min: -5, estimado: true })).toMatch(/· 5 min tarde \(sin calles\)$/);
});

/* ===== Vistas del popup: acordeón y dos pasos (las elige un Administrador Total) ===== */

const dos = (): TurboHoy[] => [turbo(), turbo({ delivery_id: 8, tracking: "T8", nombre_destinatario: "Ana Compradora", estado: "EN_CAMINO", chofer: PEDRO, detalle: "retirado en la tienda" })];
const montarVista = (live: VivoPopup, vista: VistaPopup, abrir: number | null = null) => {
  const el = document.createElement("div"); document.body.appendChild(el);
  el.innerHTML = htmlTienda(tienda, live, AHORA, null, { vista, abrir });
  return el;
};
const fila = (el: HTMLElement, id: number) => el.querySelector(`[data-fila="${id}"]`) as HTMLElement;
const cuerpo = (el: HTMLElement, id: number) => el.querySelector(`[data-cuerpo="${id}"]`) as HTMLElement;

test("la vista que llega de /live: sin el dato o con uno desconocido, acordeón y una línea por Turbo", () => {
  expect(vistaDe(undefined)).toEqual({ popup: "acordeon", lista: "linea" });
  expect(vistaDe({ popup: "dos_pasos", lista: "tabla" })).toEqual({ popup: "dos_pasos", lista: "tabla" });
  expect(vistaDe({ popup: "x" as any, lista: "kanban" as any })).toEqual({ popup: "acordeon", lista: "linea" });
});

test("acordeón: una línea por Turbo con su estado; con varios, todos cerrados; con uno solo, abierto", () => {
  const el = montarVista({ turbos: dos(), drivers: [chofer()] }, "acordeon");
  expect(fila(el, 7).textContent).toContain("Juan Comprador");
  expect(fila(el, 7).textContent).toContain("sin chofer");
  expect(fila(el, 8).getAttribute("aria-expanded")).toBe("false");
  expect(cuerpo(el, 7).hidden).toBe(true);
  expect(cuerpo(el, 8).hidden).toBe(true);
  document.body.innerHTML = "";
  const solo = montarVista({ turbos: [turbo()], drivers: [chofer()] }, "acordeon");
  expect(fila(solo, 7).getAttribute("aria-expanded")).toBe("true");
  expect(cuerpo(solo, 7).hidden).toBe(false);
});

test("acordeón: abrir un Turbo cierra el otro; «Más acciones» muestra elegir, reofrecer y asignar; va aunque corra otra acción", () => {
  const live: VivoPopup = { turbos: dos(), drivers: [chofer()] };
  const el = montarVista(live, "acordeon");
  const encuadrar = jest.fn();
  const dejar = escucharPopup(el, () => live, () => true, { ...acciones(), encuadrar });
  fila(el, 8).click();
  expect(cuerpo(el, 8).hidden).toBe(false);
  fila(el, 7).click();
  expect(cuerpo(el, 7).hidden).toBe(false);
  expect(cuerpo(el, 8).hidden).toBe(true);
  expect(fila(el, 8).getAttribute("aria-expanded")).toBe("false");
  // Abierto: el chofer y «Ofrecer a…» a la vista; lo demás, plegado.
  expect((el.querySelector('[data-ofrecer-a="7"]') as HTMLElement).closest("[hidden]")).toBeNull();
  const extra = el.querySelector('[data-mas-de="7"]') as HTMLElement;
  expect(extra.hidden).toBe(true);
  const mas = el.querySelector('[data-mas="7"]') as HTMLElement;
  mas.click();
  expect(extra.hidden).toBe(false);
  expect(mas.textContent).toBe("Menos acciones");
  expect(Array.from(extra.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Elegir tocando el mapa", "Reofrecer a todos según las reglas", "Asignar sin preguntar"]);
  fila(el, 7).click();
  expect(cuerpo(el, 7).hidden).toBe(true);
  expect(encuadrar).toHaveBeenCalledTimes(4);
  dejar();
});

test("acordeón: un Turbo en camino abierto dice quién lo lleva y el plan, sin acciones", () => {
  const enCamino = turbo({ delivery_id: 8, estado: "EN_CAMINO", chofer: PEDRO, detalle: "retirado en la tienda", plan: { group_id: 4, eta: "2026-10-31T15:20:00Z", holgura_min: 15, estimado: false } });
  expect(resumenTurbo(enCamino)).toMatch(/^en camino · llega ~.*12:20/);
  const el = montarVista({ turbos: [enCamino], drivers: [chofer()] }, "acordeon");
  expect(cuerpo(el, 8).textContent).toContain("Pedro · retirado en la tienda");
  expect(cuerpo(el, 8).textContent).toMatch(/sobran 15 min/);
  expect(cuerpo(el, 8).querySelector("select, [data-ofrecer-a]")).toBeNull();
});

test("dos pasos: la lista, el detalle de un Turbo con todas sus acciones y «volver»", () => {
  const live: VivoPopup = { turbos: dos(), drivers: [chofer()] };
  const el = montarVista(live, "dos_pasos");
  const lista = el.querySelector("[data-paso-lista]") as HTMLElement;
  const detalle = el.querySelector('[data-detalle-de="7"]') as HTMLElement;
  expect(lista.hidden).toBe(false);
  expect(detalle.hidden).toBe(true);
  const dejar = escucharPopup(el, () => live, () => false, acciones());
  (el.querySelector('[data-detalle="7"]') as HTMLElement).click();
  expect(lista.hidden).toBe(true);
  expect(detalle.hidden).toBe(false);
  expect((el.querySelector('[data-detalle-de="8"]') as HTMLElement).hidden).toBe(true);
  expect(Array.from(detalle.querySelectorAll("button")).map((b) => b.textContent))
    .toEqual(["‹ Los 2 Turbos de la tienda", "Ofrecer a Pedro", "Elegir tocando el mapa", "Reofrecer a todos según las reglas", "Asignar sin preguntar"]);
  (detalle.querySelector("[data-volver]") as HTMLElement).click();
  expect(lista.hidden).toBe(false);
  expect(detalle.hidden).toBe(true);
  dejar();
  // Con un solo Turbo, directo al detalle y sin «volver».
  document.body.innerHTML = "";
  const solo = montarVista({ turbos: [turbo()], drivers: [chofer()] }, "dos_pasos");
  expect((solo.querySelector("[data-paso-lista]") as HTMLElement).hidden).toBe(true);
  expect((solo.querySelector('[data-detalle-de="7"]') as HTMLElement).hidden).toBe(false);
  expect(solo.querySelector("[data-volver]")).toBeNull();
});

test("el Turbo tocado en la lista viene abierto, en las dos vistas; mostrarTurbo lo abre en un popup ya abierto", () => {
  const live: VivoPopup = { turbos: dos(), drivers: [chofer()] };
  expect(cuerpo(montarVista(live, "acordeon", 8), 8).hidden).toBe(false);
  expect((montarVista(live, "dos_pasos", 8).querySelector('[data-detalle-de="8"]') as HTMLElement).hidden).toBe(false);
  const acordeon = montarVista(live, "acordeon");
  mostrarTurbo(acordeon, 7);
  expect(cuerpo(acordeon, 7).hidden).toBe(false);
  const pasos = montarVista(live, "dos_pasos");
  mostrarTurbo(pasos, 8);
  expect((pasos.querySelector("[data-paso-lista]") as HTMLElement).hidden).toBe(true);
  expect((pasos.querySelector('[data-detalle-de="8"]') as HTMLElement).hidden).toBe(false);
});

test("el sondeo rearma el popup sin cerrar lo abierto: el Turbo, «Más acciones» y el detalle; uno que se cerró se ignora", () => {
  let live: VivoPopup = { turbos: dos(), drivers: [chofer()] };
  for (const vista of ["acordeon", "dos_pasos"] as VistaPopup[]) {
    document.body.innerHTML = "";
    const { el, popup } = popupFalso(() => htmlTienda(tienda, live, AHORA, null, { vista }));
    const dejar = escucharPopup(el, () => live, () => false, acciones());
    if (vista === "acordeon") { fila(el, 7).click(); (el.querySelector('[data-mas="7"]') as HTMLElement).click(); }
    else (el.querySelector('[data-detalle="7"]') as HTMLElement).click();
    expect(refrescarPopup(popup, document.body)).toBe(true);
    if (vista === "acordeon") {
      expect(cuerpo(el, 7).hidden).toBe(false);
      expect((el.querySelector('[data-mas-de="7"]') as HTMLElement).hidden).toBe(false);
      expect((el.querySelector('[data-mas="7"]') as HTMLElement).textContent).toBe("Menos acciones");
    } else {
      expect((el.querySelector('[data-detalle-de="7"]') as HTMLElement).hidden).toBe(false);
      expect((el.querySelector("[data-paso-lista]") as HTMLElement).hidden).toBe(true);
    }
    // Al Turbo abierto lo tomó alguien y ya no está: queda la lista cerrada.
    live = { ...live, turbos: [live.turbos[1], turbo({ delivery_id: 9, nombre_destinatario: "Beto" })] };
    refrescarPopup(popup, document.body);
    expect(el.querySelector('[data-cuerpo]:not([hidden]), [data-detalle-de]:not([hidden])')).toBeNull();
    live = { turbos: dos(), drivers: [chofer()] };
    dejar();
  }
});

test("el scroll de la lista del popup se conserva al rearmarlo", () => {
  const el = montarVista({ turbos: dos(), drivers: [] }, "acordeon");
  const lista = el.querySelector('[data-scroll="lista"]') as HTMLElement;
  Object.defineProperty(lista, "scrollTop", { value: 120, writable: true });
  const estado = leerEstado(el);
  expect(estado.scroll).toEqual({ lista: 120 });
  el.innerHTML = htmlTienda(tienda, { turbos: dos(), drivers: [] }, AHORA);
  const nueva = el.querySelector('[data-scroll="lista"]') as HTMLElement;
  let puesto = 0;
  Object.defineProperty(nueva, "scrollTop", { get: () => puesto, set: (v) => { puesto = v; } });
  aplicarEstado(el, estado);
  expect(puesto).toBe(120);
});

test("encuadrar: el mapa se corre solo si el popup se sale por arriba", () => {
  expect(desborde({ top: 200 }, { top: 100 })).toBe(0);
  expect(desborde({ top: 105 }, { top: 100 })).toBe(-5);
  expect(desborde({ top: 40 }, { top: 100 })).toBe(-70);
});

/* ===== La dirección del comprador (pedido de Mariano) ===== */

test("domicilio: dirección, CP y localidad en una línea, sin repetir lo que ya trae la dirección", () => {
  expect(domicilioDe({ direccion: "Av. Rivadavia 5000", codigo_postal: "1424", localidad: "Caballito" })).toBe("Av. Rivadavia 5000 · CP 1424 · Caballito");
  expect(domicilioDe({ direccion: "Av. Rivadavia 5000, Caballito (1424)", codigo_postal: 1424, localidad: "caballito" })).toBe("Av. Rivadavia 5000, Caballito (1424)");
  expect(domicilioDe({ direccion: "  Calle 2947 ", codigo_postal: null, localidad: null })).toBe("Calle 2947");
  expect(domicilioDe({ direccion: null, codigo_postal: "1424", localidad: "Caballito" })).toBe("");
});

test.each(["acordeon", "dos_pasos"] as VistaPopup[])("popup (%s): la dirección va debajo del nombre, con «Copiar»; sin dirección, nada", (vista) => {
  const el = document.createElement("div");
  const con = turbo({ direccion: "Av. <b>Rivadavia</b> 5000", codigo_postal: "1424", localidad: "Caballito" });
  el.innerHTML = htmlTienda(tienda, { turbos: [con], drivers: [chofer()] }, AHORA, null, { vista });
  const dom = el.querySelector(".tv-dom")!;
  expect(dom.querySelector("span")!.textContent).toBe("Av. <b>Rivadavia</b> 5000 · CP 1424 · Caballito");
  expect(dom.querySelector("b")).toBeNull();
  expect((dom.querySelector("[data-copiar]") as HTMLElement).dataset.copiar).toBe("Av. <b>Rivadavia</b> 5000 · CP 1424 · Caballito");
  el.innerHTML = htmlTienda(tienda, { turbos: [turbo()], drivers: [chofer()] }, AHORA, null, { vista });
  expect(el.querySelector(".tv-dom")).toBeNull();
});

test("«Copiar» la pone en el portapapeles y no dispara ninguna acción, aunque corra otra", async () => {
  const live: VivoPopup = { turbos: [turbo({ direccion: "Av. Rivadavia 5000", codigo_postal: "1424" })], drivers: [chofer()] };
  const el = montar(live);
  const writeText = jest.fn(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const a = acciones();
  const dejar = escucharPopup(el, () => live, () => true, a);
  const b = el.querySelector("[data-copiar]") as HTMLElement;
  b.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(writeText).toHaveBeenCalledWith("Av. Rivadavia 5000 · CP 1424");
  expect(b.textContent).toBe("Copiada");
  expect(a.ofrecerA).not.toHaveBeenCalled(); expect(a.asignar).not.toHaveBeenCalled(); expect(a.reofrecer).not.toHaveBeenCalled(); expect(a.elegir).not.toHaveBeenCalled();
  dejar();
});

test("si el navegador no deja copiar, la dirección queda seleccionada", async () => {
  const live: VivoPopup = { turbos: [turbo({ direccion: "Calle 2947" })], drivers: [] };
  const el = montar(live);
  Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("no")) }, configurable: true });
  const dejar = escucharPopup(el, () => live, () => false, acciones());
  const b = el.querySelector("[data-copiar]") as HTMLElement;
  b.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(window.getSelection()!.toString()).toBe("Calle 2947");
  expect(b.textContent).toBe("Ctrl+C para copiar");
  dejar();
});

/* ===== Dos tiendas en el mismo punto (dos cuentas de un mismo local) ===== */

// FULL YASU y YASU PRODUCTOS tenían las mismas coordenadas: el ícono gris de
// una tapaba al de la otra (se veía su «2») y el popup que se abría era el vacío.
const fullYasu: Store = { id: 94, name: "FULL YASU", address: null, lat: -34.6199549, lng: -58.4201915, turbo_enabled: true, estado: "ESCALADO", turbos: { total: 2, abiertos: 2, escalados: 2, ofreciendo: 0, entregados: 0 } };
const yasuProd: Store = { id: 194, name: "YASU PRODUCTOS", address: null, lat: -34.6199549, lng: -58.4201915, turbo_enabled: true, estado: "SIN_TURBO", turbos: { total: 0, abiertos: 0, escalados: 0, ofreciendo: 0, entregados: 0 } };
const lejos: Store = { ...tienda, id: 5, name: "Otra", lat: -34.63, lng: -58.45 };

test("las tiendas en el mismo punto son un solo lugar: el peor estado, la suma de abiertos y los dos nombres", () => {
  const lugares = lugaresDe([fullYasu, lejos, yasuProd]);
  expect(lugares.map((l) => l.stores.map((s) => s.id))).toEqual([[94, 194], [5]]);
  const [yasu] = lugares;
  expect(yasu.id).toBe(94);
  expect(estadoLugar(yasu)).toBe("ESCALADO");
  expect(abiertosLugar(yasu)).toBe(2);
  expect(etiquetaLugar(yasu)).toBe("FULL YASU +1");
  expect(etiquetaLugar(lugares[1])).toBe("Otra");
  // El orden no cambia el resultado: la gris primero, igual queda en rojo con 2.
  const alReves = lugaresDe([yasuProd, fullYasu])[0];
  expect([alReves.id, estadoLugar(alReves), abiertosLugar(alReves)]).toEqual([194, "ESCALADO", 2]);
  expect(lugarDeTienda(lugares, 194)?.id).toBe(94);
  expect(lugarDeTienda(lugares, 999)).toBeUndefined();
});

test("a más de 20 metros son lugares distintos (un local vecino no se junta)", () => {
  // 0,0003° de latitud son unos 33 m; 0,0001°, unos 11 m.
  expect(lugaresDe([fullYasu, { ...yasuProd, lat: fullYasu.lat + 0.0003 }])).toHaveLength(2);
  expect(lugaresDe([fullYasu, { ...yasuProd, lat: fullYasu.lat + 0.0001 }])).toHaveLength(1);
});

test.each<VistaPopup>(["acordeon", "dos_pasos"])("el popup de un lugar con dos tiendas trae los Turbos de las dos, cada uno bajo su tienda (%s)", (vista) => {
  const live: VivoPopup = {
    turbos: [turbo({ delivery_id: 1, store_id: 94, nombre_destinatario: "Ana" }), turbo({ delivery_id: 2, store_id: 94, nombre_destinatario: "Beto" }), turbo({ delivery_id: 3, store_id: 5, nombre_destinatario: "De otra tienda" })],
    drivers: [chofer()],
  };
  const el = document.createElement("div");
  el.innerHTML = htmlTienda([yasuProd, fullYasu], live, AHORA, null, { vista });
  const texto = el.textContent ?? "";
  expect(texto).toContain("YASU PRODUCTOS + FULL YASU");
  expect(texto).toContain("2 tiendas en el mismo lugar");
  expect(texto).toContain("YASU PRODUCTOS · ningún Turbo abierto");
  expect(texto).toContain("FULL YASU · 2 abiertos");
  expect(texto).toContain("Ana"); expect(texto).toContain("Beto");
  expect(texto).not.toContain("De otra tienda");
  // El estado es el peor de las dos, no el de la primera.
  expect(texto).toContain("Turbo sin chofer: pasó a administración");
  // Las acciones de cada Turbo, como siempre.
  expect(el.querySelectorAll("[data-ofrecer-a]")).toHaveLength(2);
  // Lo que es de una tienda dice de cuál: el filtro solo en la que tiene Turbos.
  expect(Array.from(el.querySelectorAll("[data-solo-tienda]")).map((b) => [b.getAttribute("data-solo-tienda"), b.textContent])).toEqual([["94", "Ver solo FULL YASU"]]);
  expect(Array.from(el.querySelectorAll("[data-desmarcar-turbo]")).map((b) => b.textContent)).toEqual(["Quitar la marca de Turbo de YASU PRODUCTOS", "Quitar la marca de Turbo de FULL YASU"]);
});

test("una sola tienda en una lista arma el mismo popup que suelta", () => {
  const live: VivoPopup = { turbos: [turbo()], drivers: [chofer()] };
  expect(htmlTienda([tienda], live, AHORA)).toBe(htmlTienda(tienda, live, AHORA));
});

test("sin permiso de despachar el popup muestra los Turbos pero ningún botón de acción", () => {
  const live = { turbos: [turbo()], drivers: [chofer()] };
  const con = document.createElement("div");
  con.innerHTML = htmlTienda({ ...tienda, turbo_enabled: true }, live, AHORA);
  const sin = document.createElement("div");
  sin.innerHTML = htmlTienda({ ...tienda, turbo_enabled: true }, live, AHORA, null, { puedeDespachar: false });
  const acciones = "[data-ofrecer-a],[data-elegir],[data-reofrecer],[data-asignar],[data-marcar-turbo],[data-desmarcar-turbo],select";
  expect(con.querySelectorAll(acciones).length).toBeGreaterThan(0);
  expect(sin.querySelectorAll(acciones).length).toBe(0);
  expect(sin.querySelectorAll("[data-fila]").length + sin.querySelectorAll(".t").length).toBeGreaterThan(0);
});
