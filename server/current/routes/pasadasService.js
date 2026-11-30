// Pasadas por cliente y día (27-nov-2026, informe de Lautaro punto 5).
//
// Un cliente (store) puede tener más de una colecta por día: INSUOFFICE sale
// a las 10:00 en «CAMIONETA 2» y a las 12:00 en «TARDE 48». Cuántas pasadas
// ESPERA un cliente un día sale de las colectas habituales (decisión de Lean,
// opción A): cada salida activa de una plantilla activa que incluye a la
// tienda y sale ese día de la semana es una pasada. No se carga nada aparte.
// Las colectas eventuales (y las habituales que ya no corresponden a una
// salida activa) son pasadas de más: «Agrega».
//
// Un cliente queda COMPLETO en el día cuando todas sus pasadas esperadas
// tienen colecta, todas sus paradas del día están declaradas y conciliadas
// (una declaración de 0 no se concilia: no hay nada que aprobar) y el
// remanente de Current queda en 0. Nada de esto bloquea la aprobación de una
// parada: solo informa.
//
// No se esperan pasadas de una plantilla creada después de la fecha, ni de
// una salida que alguien eliminó a mano ese día (route_template_skips).

const { weekdayOf } = require("./templateService");

const hhmm = (t) => (t ? String(t).slice(0, 5) : null);
const etiqueta = (p) => `${hhmm(p.departure_time) ?? "sin hora"} (${p.template_name})`;

// Map store_id -> [{ template_id, template_name, departure_id, departure_time }],
// ordenadas por hora de salida.
async function esperadasPorTienda(db, fecha, { storeIds = null } = {}) {
  const skips = (await db.query(`SELECT to_regclass('public.route_template_skips') IS NOT NULL AS ok`)).rows[0].ok;
  const { rows } = await db.query(
    `SELECT ts.store_id::int AS store_id, t.id::int AS template_id, t.name AS template_name, t.group_name AS template_group,
            d.id::int AS departure_id, d.departure_time::text AS departure_time
       FROM public.route_template_departures d
       JOIN public.route_templates t ON t.id = d.template_id
       JOIN public.route_template_stops ts ON ts.template_id = t.id
      WHERE t.active AND d.active AND $2::smallint = ANY(d.weekdays)
        AND (ts.weekdays IS NULL OR $2::smallint = ANY(ts.weekdays))
        AND t.created_at::date <= $1::date
        AND ($3::bigint[] IS NULL OR ts.store_id = ANY($3::bigint[]))
        ${skips ? `AND NOT EXISTS (SELECT 1 FROM public.route_template_skips k
                                    WHERE k.template_departure_id = d.id AND k.scheduled_date = $1::date)` : ""}
      ORDER BY d.departure_time, t.name, d.id`,
    [fecha, weekdayOf(fecha), storeIds]
  );
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.store_id)) out.set(r.store_id, []);
    out.get(r.store_id).push({ template_id: r.template_id, template_name: r.template_name, template_group: r.template_group ?? null, departure_id: r.departure_id, departure_time: r.departure_time });
  }
  return out;
}

const declarada = (s) => s.declared_count !== null && s.declared_count !== undefined;
const conciliada = (s) => s.reconciliation_status === "APROBADA" || s.declared_count === 0;

// Puro: arma el estado de pasadas de cada tienda del día.
//   routes   forma de En vivo (routeService.enVivoSummary), con template_departure_id
//   esperadas  esperadasPorTienda(...)
//   hechos   Map store_id -> { store_name, cliente, current_total, conciliado_tienda }
//            (para las tiendas que esperan una pasada y no tienen ninguna parada)
function resumirPasadas({ routes, esperadas, hechos = new Map() }) {
  // Paradas por tienda, sin colectas canceladas (no cubren ninguna pasada).
  const paradas = new Map();
  for (const r of routes) {
    if (r.status === "CANCELLED") continue;
    for (const s of r.stops) {
      if (s.store_id === null || s.store_id === undefined) continue;
      if (!paradas.has(s.store_id)) paradas.set(s.store_id, []);
      paradas.get(s.store_id).push({ route: r, stop: s });
    }
  }
  const storeIds = [...new Set([...paradas.keys(), ...esperadas.keys()])];
  const celda = (route, stop) => ({
    route_id: route.route_id, stop_id: stop.stop_id, route_status: route.status,
    driver_id: route.driver_id ?? null, driver_name: route.driver_name ?? null,
    declared_count: stop.declared_count ?? null, declared_source: stop.declared_source ?? null,
    declared_by_name: stop.declared_by_name ?? null, declarado_chofer: stop.declarado_chofer ?? null,
    declared_at: stop.declared_at ?? null,
    reconciliation_status: stop.reconciliation_status ?? "PENDIENTE",
    reconciliation_amount: stop.reconciliation_amount ?? null,
    reception_status: stop.reception_status ?? "PENDIENTE",
  });

  return storeIds.map((storeId) => {
    const mias = paradas.get(storeId) ?? [];
    const usadas = new Set();
    const pasadas = (esperadas.get(storeId) ?? []).map((e) => {
      const hit = mias.find((m) => !usadas.has(m.stop.stop_id) && m.route.template_departure_id === e.departure_id);
      if (hit) usadas.add(hit.stop.stop_id);
      return { ...e, ...(hit ? celda(hit.route, hit.stop) : { route_id: null, stop_id: null }) };
    });
    const agrega = mias.filter((m) => !usadas.has(m.stop.stop_id)).map((m) => ({
      nombre: m.route.template_name ?? (m.route.notes || `Eventual #${m.route.route_id}`),
      template_group: m.route.template_group ?? null,
      departure_time: m.route.departure_time ?? null,
      ...celda(m.route, m.stop),
    }));

    const primera = mias[0]?.stop;
    const h = hechos.get(storeId) ?? {};
    const store_name = primera?.store_name ?? h.store_name ?? null;
    const current_total = primera ? primera.current_total_tienda ?? 0 : h.current_total ?? 0;
    const conciliado_tienda = primera ? primera.conciliado_tienda ?? 0 : h.conciliado_tienda ?? 0;
    const remanente = current_total - conciliado_tienda;

    const faltan = pasadas.filter((p) => p.stop_id === null);
    const conParada = [...pasadas.filter((p) => p.stop_id !== null), ...agrega];
    const sinDeclarar = conParada.filter((p) => !declarada(p));
    const conDiferencia = conParada.filter((p) => p.reconciliation_status === "DIFERENCIA");
    const sinConciliar = conParada.filter((p) => declarada(p) && !conciliada(p) && p.reconciliation_status !== "DIFERENCIA");

    const avisos = [
      ...faltan.map((p) => `Falta la pasada de ${etiqueta(p)}`),
      ...sinDeclarar.map((p) => (p.template_name ? `Pasada de ${etiqueta(p)} sin declarar` : `${p.nombre} sin declarar`)),
      ...(conDiferencia.length ? [`${conDiferencia.length === 1 ? "Una pasada quedó" : `${conDiferencia.length} pasadas quedaron`} con diferencia en la conciliación`] : []),
      ...(sinConciliar.length ? [`${sinConciliar.length === 1 ? "Falta conciliar una pasada" : `Faltan conciliar ${sinConciliar.length} pasadas`}`] : []),
      ...(remanente > 0 ? [`Quedan ${remanente} envío${remanente === 1 ? "" : "s"} de Current sin conciliar`] : []),
      ...(remanente < 0 ? [`Se concilió ${-remanente} de más contra Current`] : []),
    ];
    const estado = faltan.length ? "FALTA_PASADA"
      : sinDeclarar.length ? "SIN_DECLARAR"
      : conDiferencia.length ? "CON_DIFERENCIA"
      : sinConciliar.length ? "SIN_CONCILIAR"
      : remanente !== 0 ? "REMANENTE"
      : "COMPLETO";

    return {
      store_id: storeId, store_name, cliente: primera?.store_cliente ?? h.cliente ?? null,
      esperadas: pasadas.length, con_colecta: pasadas.length - faltan.length,
      pasadas, agrega,
      current_total, conciliado_tienda, remanente,
      declarado: conParada.some(declarada) ? conParada.reduce((n, p) => n + (p.declared_count ?? 0), 0) : null,
      estado, completo: estado === "COMPLETO", avisos,
    };
  }).sort((a, b) => String(a.store_name ?? "").localeCompare(String(b.store_name ?? ""), "es"));
}

// Las tiendas del día para En vivo: las que tienen paradas y las que esperan
// una pasada aunque ese día no tengan ninguna colecta (son las que más importa
// ver: «falta la pasada»).
async function tiendasDelDia(db, fecha, routes, { storeId = null } = {}) {
  const esperadas = await esperadasPorTienda(db, fecha, { storeIds: storeId === null ? null : [storeId] });
  const conParada = new Set(routes.flatMap((r) => r.stops.map((s) => s.store_id)).filter((v) => v !== null && v !== undefined));
  const sinParada = [...esperadas.keys()].filter((id) => !conParada.has(id));
  const hechos = new Map();
  if (sinParada.length) {
    const conc = require("./conciliacionService");
    const [names, current, aprobado] = await Promise.all([
      db.query(`SELECT id::int AS id, nombre_fantasia, cliente FROM public.store_data WHERE id = ANY($1::bigint[])`, [sinParada]),
      conc.currentTotalsByStore(db, sinParada, fecha),
      conc.aprobadoByStore(db, sinParada, fecha),
    ]);
    const ficha = new Map(names.rows.map((r) => [r.id, r]));
    for (const id of sinParada) {
      hechos.set(id, { store_name: ficha.get(id)?.nombre_fantasia ?? null, cliente: ficha.get(id)?.cliente ?? null, current_total: current.get(id) ?? 0, conciliado_tienda: aprobado.get(id) ?? 0 });
    }
  }
  return resumirPasadas({ routes, esperadas, hechos });
}

// Recepción (Planta): a cada parada de las colectas del día le suma su lugar
// entre las pasadas de la tienda y las que faltan. `colectas` es la salida de
// receptionService.colectasParaRecepcion (con template_departure_id).
async function marcarPasadasRecepcion(db, fecha, colectas) {
  const storeIds = [...new Set(colectas.flatMap((c) => c.stops.map((s) => s.store_id)).filter(Boolean))];
  if (!storeIds.length) return colectas;
  const esperadas = await esperadasPorTienda(db, fecha, { storeIds });
  const cubiertas = new Map(); // store_id -> Set(departure_id)
  for (const c of colectas) for (const s of c.stops) {
    if (!c.template_departure_id) continue;
    if (!cubiertas.has(s.store_id)) cubiertas.set(s.store_id, new Set());
    cubiertas.get(s.store_id).add(c.template_departure_id);
  }
  for (const c of colectas) for (const s of c.stops) {
    const mias = esperadas.get(s.store_id) ?? [];
    const idx = mias.findIndex((e) => e.departure_id === c.template_departure_id);
    s.pasada = {
      numero: idx >= 0 ? idx + 1 : null, // null: pasada de más (eventual)
      esperadas: mias.length,
      faltan: mias.filter((e) => !(cubiertas.get(s.store_id) ?? new Set()).has(e.departure_id)).map(etiqueta),
    };
  }
  return colectas;
}

module.exports = { esperadasPorTienda, resumirPasadas, tiendasDelDia, marcarPasadasRecepcion };
