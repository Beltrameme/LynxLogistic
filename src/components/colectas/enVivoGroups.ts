// Colectas en vivo · agrupaciones de las tres vistas (Colectas, Choferes y
// Tiendas) sobre la MISMA respuesta de GET /v2/routes/en-vivo. Funciones
// puras: ninguna regla de conciliación se reimplementa acá, solo se suma.
//
// Reglas de suma (no negociables):
//   · Lo que es de la PARADA se suma: declarado, conciliado, atribuido.
//   · Lo que es de la TIENDA se toma UNA vez por store_id, nunca por parada:
//     Current, recibidos de la tienda, sin atribuir, remanente. (Una tienda
//     con dos colectas trae el mismo current_total_tienda en las dos paradas.)
//   · Las diferencias NO se compensan: se cuentan por parada.
// Agrupar por store_id (Store = unidad logística), nunca por Seller/Account.

import type { StopControls } from "./ColectaControls";

export type ReconciliationStatus = "PENDIENTE" | "APROBADA" | "DIFERENCIA" | "ANULADA";
export type EnVivoStop = {
  route_id: number; stop_id: number; sequence: number;
  store_id: number | null; store_name: string | null;
  declared_count: number | null; declared_at: string | null; declared_by_driver_id: number | null;
  declared_source?: "MOBILE" | "WEB" | null; declared_by_user_id?: number | null; declared_by_name?: string | null;
  declarado_chofer?: number | null; declaracion_corregida?: boolean;
  reconciliation_status?: ReconciliationStatus; reconciliation_amount?: number | null;
  reception_status?: "PENDIENTE" | "CORRECTA" | "DIFERENCIA"; reception_count?: number | null; reception_closed_at?: string | null;
  received_count?: number; current_total_tienda?: number | null; sin_atribuir_tienda?: number | null; recibidos_tienda?: number | null;
  // Derivados en el backend (routeService.enVivoSummary), una sola fuente:
  conciliado?: number | null;          // monto vigente si la conciliación está aprobada
  conciliado_tienda?: number | null;   // todo lo aprobado de la tienda en la fecha
  remanente_tienda?: number | null;    // Current − conciliado_tienda (por cantidad)
  controles?: StopControls;
};
export type EnVivoRoute = {
  route_id: number; status: string; scheduled_date: string;
  driver_id: number | null; driver_username: string | null; driver_name: string | null;
  template_id: number | null; template_name: string | null; notes: string | null; departure_time: string | null;
  driver_confirmation: "ACCEPTED" | "DECLINED" | null;
  stops: EnVivoStop[]; stops_total: number; stops_pending: number;
  total_declared: number | null; last_declared_at: string | null;
  declaration_status: "SIN_INFORMAR" | "PARCIAL" | "INFORMADO";
};

// Pasadas por cliente y día (GET /v2/routes/en-vivo → tiendas, pasadasService).
// Una celda = una parada del cliente en una colecta (o una pasada esperada
// sin colecta: route_id y stop_id en null).
export type PasadaCelda = {
  route_id: number | null; stop_id: number | null; route_status?: string;
  driver_id?: number | null; driver_name?: string | null;
  declared_count?: number | null; declared_source?: "MOBILE" | "WEB" | null; declared_by_name?: string | null;
  declarado_chofer?: number | null; declared_at?: string | null;
  reconciliation_status?: ReconciliationStatus; reconciliation_amount?: number | null;
  reception_status?: "PENDIENTE" | "CORRECTA" | "DIFERENCIA";
};
export type PasadaEsperada = PasadaCelda & { template_id: number; template_name: string; template_group?: string | null; departure_id: number; departure_time: string };
export type PasadaAgrega = PasadaCelda & { nombre: string; template_group?: string | null; departure_time: string | null };
export type EstadoPasadas = "COMPLETO" | "FALTA_PASADA" | "SIN_DECLARAR" | "CON_DIFERENCIA" | "SIN_CONCILIAR" | "REMANENTE";
export type TiendaPasadas = {
  store_id: number; store_name: string | null;
  // Cliente de la tienda (store_data.cliente, punto 6); null = es su propio cliente.
  cliente?: string | null;
  esperadas: number; con_colecta: number;
  pasadas: PasadaEsperada[]; agrega: PasadaAgrega[];
  current_total: number; conciliado_tienda: number; remanente: number; declarado: number | null;
  estado: EstadoPasadas; completo: boolean; avisos: string[];
};
export const ESTADO_PASADAS: Record<EstadoPasadas, { label: string; tono: "ok" | "warn" | "danger" | "muted" }> = {
  COMPLETO: { label: "Completo", tono: "ok" },
  FALTA_PASADA: { label: "Falta una pasada", tono: "danger" },
  SIN_DECLARAR: { label: "Sin declarar", tono: "muted" },
  CON_DIFERENCIA: { label: "Con diferencia", tono: "warn" },
  SIN_CONCILIAR: { label: "Sin conciliar", tono: "muted" },
  REMANENTE: { label: "Remanente", tono: "warn" },
};

// Planilla (punto 12): los clientes agrupados por
//   chofer   el de su primera pasada con colecta (orden por hora). Sin ninguna
//            colecta ese día: «Sin colecta ese día»;
//   grupo    el grupo de su primera pasada (route_templates.group_name, punto 10);
//            solo eventuales: «Eventuales»; habituales sin grupo: «Sin grupo»;
//   cliente  store_data.cliente (punto 6): las tiendas de un mismo cliente
//            juntas; las que no tienen cliente cargado van al final.
// Cada grupo trae sus subtotales (declarado, Current, remanente).
export type AgruparPlanilla = "chofer" | "grupo" | "cliente";
export const AGRUPAR_PLANILLA: { key: AgruparPlanilla; label: string }[] = [
  { key: "chofer", label: "Chofer" }, { key: "grupo", label: "Grupo" }, { key: "cliente", label: "Cliente" },
];
export type PlanillaGrupo = {
  key: string; titulo: string; por: AgruparPlanilla; tiendas: TiendaPasadas[];
  declarado: number | null; current: number; remanente: number; completos: number;
};
const ULTIMOS = new Set(["sin-colecta", "sin-cliente"]);
export function groupPlanilla(tiendas: TiendaPasadas[], por: AgruparPlanilla = "chofer"): PlanillaGrupo[] {
  const grupos = new Map<string, PlanillaGrupo>();
  for (const t of tiendas) {
    const celdas = [...t.pasadas, ...t.agrega].filter((c) => c.route_id !== null)
      .sort((a, b) => String(a.departure_time ?? "99").localeCompare(String(b.departure_time ?? "99")));
    const primera = celdas[0];
    let key: string, titulo: string;
    if (por === "cliente") {
      const c = (t.cliente ?? "").trim();
      key = c ? `c:${norm(c)}` : "sin-cliente";
      titulo = c || "Tiendas sin cliente cargado";
    } else if (por === "grupo") {
      // La primera pasada del día, haya salido o no: el grupo es de la colecta.
      const ref = [...t.pasadas].sort((a, b) => String(a.departure_time).localeCompare(String(b.departure_time)))[0] ?? primera;
      const g = (ref?.template_group ?? "").trim();
      const eventual = !t.pasadas.length && !!primera; // solo «Agrega»
      key = g ? `g:${norm(g)}` : eventual ? "eventuales" : !ref ? "sin-colecta" : "sin-grupo";
      titulo = g || (eventual ? "Eventuales" : !ref ? "Sin colecta ese día" : "Sin grupo");
    } else {
      key = !primera ? "sin-colecta" : primera.driver_id == null ? "sin-chofer" : String(primera.driver_id);
      titulo = !primera ? "Sin colecta ese día" : primera.driver_name ?? "Sin chofer";
    }
    if (!grupos.has(key)) grupos.set(key, { key, titulo, por, tiendas: [], declarado: null, current: 0, remanente: 0, completos: 0 });
    const g = grupos.get(key)!;
    g.tiendas.push(t);
    if (t.declarado !== null) g.declarado = (g.declarado ?? 0) + t.declarado;
    g.current += t.current_total;
    g.remanente += t.remanente;
    if (t.completo) g.completos++;
  }
  const rank = (g: PlanillaGrupo) => (ULTIMOS.has(g.key) ? 3 : g.key === "sin-chofer" || g.key === "sin-grupo" ? 2 : g.key === "eventuales" ? 1 : 0);
  return [...grupos.values()].sort((a, b) => rank(a) - rank(b) || a.titulo.localeCompare(b.titulo, "es"));
}
export function tiendaPasadasMatches(t: TiendaPasadas, q: string): boolean {
  const n = norm(q);
  if (!n) return true;
  return [t.store_name ?? "", t.cliente ?? "", String(t.store_id), ...t.pasadas.map((p) => p.template_name), ...t.pasadas.map((p) => p.template_group ?? ""), ...t.agrega.map((p) => p.nombre),
    ...[...t.pasadas, ...t.agrega].map((p) => p.driver_name ?? "")].map(norm).some((h) => h.includes(n));
}

export const colectaName = (r: Pick<EnVivoRoute, "template_name" | "notes" | "route_id">) => r.template_name ?? (r.notes || `Eventual #${r.route_id}`);
export const driverLabel = (r: Pick<EnVivoRoute, "driver_name" | "driver_username">) => r.driver_name ?? r.driver_username ?? "Sin chofer";
export const storeLabel = (s: Pick<EnVivoStop, "store_name" | "store_id">) => s.store_name ?? `Tienda ${s.store_id}`;

// Las reglas viven en el backend: acá solo se leen sus derivados.
const conciliadoDe = (s: EnVivoStop) => s.conciliado ?? 0;
// routeService.pickupControls.con_diferencia (el remanente de Current NO cuenta).
export const stopHasDifference = (s: EnVivoStop): boolean => !!s.controles?.con_diferencia;
export const stopIsOpen = (s: EnVivoStop) => (s.controles?.cierre ?? "ABIERTA") === "ABIERTA";

type Totals = {
  paradas: number; declaradas: number; declarado: number | null;
  conciliadas: number; conciliado: number; atribuido: number;
  diferencias: number; abiertas: number; cerradas: number;
};
function sumStops(stops: EnVivoStop[]): Totals {
  const declared = stops.filter((s) => s.declared_count !== null);
  return {
    paradas: stops.length,
    declaradas: declared.length,
    declarado: declared.length ? declared.reduce((n, s) => n + (s.declared_count ?? 0), 0) : null,
    conciliadas: stops.filter((s) => s.reconciliation_status === "APROBADA").length,
    conciliado: stops.reduce((n, s) => n + conciliadoDe(s), 0),
    atribuido: stops.reduce((n, s) => n + (s.received_count ?? 0), 0),
    diferencias: stops.filter(stopHasDifference).length,
    abiertas: stops.filter(stopIsOpen).length,
    cerradas: stops.filter((s) => !stopIsOpen(s)).length,
  };
}

export type StoreGroup = Totals & {
  store_id: number; store_name: string;
  entries: { route: EnVivoRoute; stop: EnVivoStop }[];
  colectas: number; choferes: string[];
  // De la tienda: una sola vez.
  current_total: number; recibidos: number; sin_atribuir: number;
  // Remanente POR CANTIDAD (backend): Current − todo lo conciliado de la
  // tienda en la fecha. No dice cuáles envíos son (eso requiere la
  // conciliación por envío).
  remanente: number;
};

export function groupByStore(routes: EnVivoRoute[]): StoreGroup[] {
  const byStore = new Map<number, { route: EnVivoRoute; stop: EnVivoStop }[]>();
  for (const route of routes) for (const stop of route.stops) {
    if (stop.store_id === null) continue; // parada de depósito: no es una tienda
    if (!byStore.has(stop.store_id)) byStore.set(stop.store_id, []);
    byStore.get(stop.store_id)!.push({ route, stop });
  }
  return [...byStore.entries()].map(([storeId, entries]) => {
    const stops = entries.map((e) => e.stop);
    const t = sumStops(stops);
    const first = stops[0];
    const current = first.current_total_tienda ?? 0; // de la tienda: no se suma
    return {
      ...t, store_id: storeId, store_name: storeLabel(first), entries,
      colectas: new Set(entries.map((e) => e.route.route_id)).size,
      choferes: [...new Set(entries.map((e) => driverLabel(e.route)))],
      current_total: current, recibidos: first.recibidos_tienda ?? 0, sin_atribuir: first.sin_atribuir_tienda ?? 0,
      remanente: first.remanente_tienda ?? 0, // de la tienda, calculado en el backend
    };
  }).sort((a, b) => a.store_name.localeCompare(b.store_name, "es"));
}

export type DriverGroup = Totals & {
  key: string; driver_id: number | null; driver_name: string;
  routes: EnVivoRoute[]; colectas: number; tiendas_con_remanente: number;
};

export function groupByDriver(routes: EnVivoRoute[], stores: StoreGroup[] = groupByStore(routes)): DriverGroup[] {
  const remanenteByStore = new Map(stores.map((g) => [g.store_id, g.remanente]));
  const byDriver = new Map<string, EnVivoRoute[]>();
  for (const r of routes) {
    const key = r.driver_id === null ? "sin-chofer" : String(r.driver_id);
    if (!byDriver.has(key)) byDriver.set(key, []);
    byDriver.get(key)!.push(r);
  }
  return [...byDriver.entries()].map(([key, rs]) => {
    const stops = rs.flatMap((r) => r.stops).filter((s) => s.store_id !== null);
    const storeIds = new Set(stops.map((s) => s.store_id as number));
    return {
      ...sumStops(stops), key, driver_id: rs[0].driver_id, driver_name: driverLabel(rs[0]),
      routes: rs, colectas: rs.length,
      tiendas_con_remanente: [...storeIds].filter((id) => (remanenteByStore.get(id) ?? 0) > 0).length,
    };
  }).sort((a, b) => (a.driver_id === null ? 1 : b.driver_id === null ? -1 : a.driver_name.localeCompare(b.driver_name, "es")));
}

export type DayTotals = Totals & {
  tiendas: number; colectas: number; choferes: number;
  current_total: number; recibidos: number; sin_atribuir: number;
  remanente: number; tiendas_con_remanente: number; tiendas_sobreconciliadas: number;
};
export function dayTotals(routes: EnVivoRoute[], stores: StoreGroup[] = groupByStore(routes)): DayTotals {
  const stops = routes.flatMap((r) => r.stops).filter((s) => s.store_id !== null);
  return {
    ...sumStops(stops),
    tiendas: stores.length, colectas: routes.length,
    choferes: new Set(routes.filter((r) => r.driver_id !== null).map((r) => r.driver_id)).size,
    current_total: stores.reduce((n, g) => n + g.current_total, 0),
    recibidos: stores.reduce((n, g) => n + g.recibidos, 0),
    sin_atribuir: stores.reduce((n, g) => n + g.sin_atribuir, 0),
    // Remanente del día: solo los positivos. Una tienda con más conciliado que
    // Current (envíos cancelados después, por ejemplo) se cuenta aparte; nunca
    // compensa el remanente de otra.
    remanente: stores.reduce((n, g) => n + Math.max(g.remanente, 0), 0),
    tiendas_con_remanente: stores.filter((g) => g.remanente > 0).length,
    tiendas_sobreconciliadas: stores.filter((g) => g.remanente < 0).length,
  };
}

// ---------------- Búsqueda y filtros ----------------
export type Filtro = "todas" | "diferencias" | "pendientes" | "sin_atribuir" | "cerradas";
export const FILTROS: { key: Filtro; label: string }[] = [
  { key: "todas", label: "Todas" },
  { key: "diferencias", label: "Con diferencias" },
  { key: "pendientes", label: "Pendientes" },
  { key: "sin_atribuir", label: "Sin atribuir / remanente" },
  { key: "cerradas", label: "Cerradas" },
];

const norm = (v: string) => v.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

export function routeMatchesSearch(r: EnVivoRoute, q: string): boolean {
  const n = norm(q);
  if (!n) return true;
  const hay = [colectaName(r), driverLabel(r), r.driver_username ?? "", `#${r.route_id}`, String(r.route_id),
    ...r.stops.map((s) => storeLabel(s)), ...r.stops.map((s) => String(s.store_id ?? ""))].map(norm);
  return hay.some((h) => h.includes(n));
}

function stopMatchesFilter(s: EnVivoStop, f: Filtro): boolean {
  switch (f) {
    case "todas": return true;
    case "diferencias": return stopHasDifference(s);
    case "pendientes": return stopIsOpen(s);
    case "cerradas": return !stopIsOpen(s);
    case "sin_atribuir": return (s.sin_atribuir_tienda ?? 0) > 0;
  }
}

export function routeMatchesFilter(r: EnVivoRoute, f: Filtro, stores?: Map<number, StoreGroup>): boolean {
  const stops = r.stops.filter((s) => s.store_id !== null);
  if (f === "sin_atribuir") return stops.some((s) => stopMatchesFilter(s, f) || (stores?.get(s.store_id as number)?.remanente ?? 0) > 0);
  if (f === "todas") return true;
  return stops.some((s) => stopMatchesFilter(s, f));
}

export function storeMatches(g: StoreGroup, f: Filtro, q: string): boolean {
  const n = norm(q);
  const textOk = !n || [g.store_name, String(g.store_id), ...g.choferes, ...g.entries.map((e) => colectaName(e.route)), ...g.entries.map((e) => String(e.route.route_id))]
    .map(norm).some((h) => h.includes(n));
  if (!textOk) return false;
  if (f === "sin_atribuir") return g.sin_atribuir > 0 || g.remanente > 0;
  if (f === "todas") return true;
  return g.entries.some((e) => stopMatchesFilter(e.stop, f));
}

export function driverMatches(g: DriverGroup, f: Filtro, q: string, stores?: Map<number, StoreGroup>): boolean {
  const n = norm(q);
  const textOk = !n || norm(g.driver_name).includes(n) || g.routes.some((r) => routeMatchesSearch(r, q));
  return textOk && g.routes.some((r) => routeMatchesFilter(r, f, stores));
}
