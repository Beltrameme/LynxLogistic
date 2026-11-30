// Pasadas por cliente y día (informe de Lautaro punto 5): las esperadas salen
// de las colectas habituales; el cliente queda COMPLETO cuando todas tienen
// colecta, declaración y conciliación y el remanente es 0. La parte pura corre
// siempre; la de base, contra el Postgres del ambiente (BEGIN … ROLLBACK).
const test = require("node:test");
const assert = require("node:assert/strict");
const pasadas = require("../current/routes/pasadasService");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2 });
}
test.after(async () => { if (pool) await pool.end(); });

// ---------- puro ----------
const MANANA = { template_id: 1, template_name: "CAMIONETA 2", departure_id: 11, departure_time: "10:00:00" };
const TARDE = { template_id: 2, template_name: "TARDE 48", departure_id: 22, departure_time: "12:00:00" };
const parada = (over = {}) => ({ stop_id: 100, store_id: 7, store_name: "INSUOFFICE", declared_count: null, reconciliation_status: "PENDIENTE", current_total_tienda: 96, conciliado_tienda: 0, ...over });
const ruta = (over = {}, stops = [parada()]) => ({ route_id: 1, status: "ASSIGNED", template_departure_id: 11, template_name: "CAMIONETA 2", notes: null, departure_time: "10:00:00", driver_id: 5, driver_name: "Ana", stops, ...over });

test("INSUOFFICE con una sola colecta: falta la pasada de la tarde, aunque la de la mañana esté conciliada", () => {
  const esperadas = new Map([[7, [MANANA, TARDE]]]);
  const routes = [ruta({}, [parada({ declared_count: 48, reconciliation_status: "APROBADA", conciliado_tienda: 48 })])];
  const [t] = pasadas.resumirPasadas({ routes, esperadas });
  assert.equal(t.esperadas, 2);
  assert.equal(t.con_colecta, 1);
  assert.equal(t.estado, "FALTA_PASADA");
  assert.equal(t.completo, false);
  assert.equal(t.remanente, 48);
  assert.deepEqual(t.avisos, ["Falta la pasada de 12:00 (TARDE 48)", "Quedan 48 envíos de Current sin conciliar"]);
  assert.equal(t.pasadas[0].stop_id, 100);
  assert.equal(t.pasadas[1].stop_id, null);
});

test("las dos pasadas declaradas y conciliadas y remanente 0: completo; una eventual va a «Agrega»", () => {
  const esperadas = new Map([[7, [MANANA, TARDE]]]);
  const hecho = { reconciliation_status: "APROBADA", conciliado_tienda: 96 };
  const routes = [
    ruta({}, [parada({ stop_id: 100, declared_count: 48, ...hecho })]),
    ruta({ route_id: 2, template_departure_id: 22, template_name: "TARDE 48", departure_time: "12:00:00" }, [parada({ stop_id: 200, declared_count: 48, ...hecho })]),
    ruta({ route_id: 3, template_departure_id: null, template_name: null, notes: "EXTRA ARROYITO" }, [parada({ stop_id: 300, declared_count: 0, ...hecho, reconciliation_status: "PENDIENTE" })]),
  ];
  const [t] = pasadas.resumirPasadas({ routes, esperadas });
  assert.equal(t.estado, "COMPLETO");
  assert.equal(t.completo, true);
  assert.deepEqual(t.avisos, []);
  assert.equal(t.agrega.length, 1);
  assert.equal(t.agrega[0].nombre, "EXTRA ARROYITO");
  assert.equal(t.declarado, 96);
});

test("orden de los estados: sin declarar, con diferencia, sin conciliar, remanente", () => {
  const esperadas = new Map([[7, [MANANA]]]);
  const estado = (over) => pasadas.resumirPasadas({ routes: [ruta({}, [parada(over)])], esperadas })[0];
  assert.equal(estado({}).estado, "SIN_DECLARAR");
  assert.deepEqual(estado({}).avisos.slice(0, 1), ["Pasada de 10:00 (CAMIONETA 2) sin declarar"]);
  assert.equal(estado({ declared_count: 48, reconciliation_status: "DIFERENCIA" }).estado, "CON_DIFERENCIA");
  assert.equal(estado({ declared_count: 48 }).estado, "SIN_CONCILIAR");
  assert.equal(estado({ declared_count: 48, reconciliation_status: "APROBADA", conciliado_tienda: 48 }).estado, "REMANENTE");
  assert.equal(estado({ declared_count: 48, reconciliation_status: "APROBADA", conciliado_tienda: 50, current_total_tienda: 48 }).avisos.at(-1), "Se concilió 2 de más contra Current");
});

test("una colecta cancelada no cubre la pasada; una tienda sin paradas aparece con sus hechos", () => {
  const esperadas = new Map([[7, [MANANA]], [8, [TARDE]]]);
  const routes = [ruta({ status: "CANCELLED" })];
  const hechos = new Map([[8, { store_name: "OTRA", current_total: 10, conciliado_tienda: 0 }]]);
  const ts = pasadas.resumirPasadas({ routes, esperadas, hechos });
  const t7 = ts.find((t) => t.store_id === 7);
  const t8 = ts.find((t) => t.store_id === 8);
  assert.equal(t7.estado, "FALTA_PASADA");
  assert.equal(t8.store_name, "OTRA");
  assert.equal(t8.current_total, 10);
  assert.equal(t8.estado, "FALTA_PASADA");
});

// ---------- contra la base ----------
const FECHA = (() => { const d = new Date(Date.now() + 9 * 86400000); return d.toISOString().slice(0, 10); })();

async function armar(db) {
  const svc = require("../current/routes/routeService");
  const tpl = require("../current/routes/templateService");
  const dow = tpl.weekdayOf(FECHA);
  const store = (await db.query(`INSERT INTO public.store_data (nombre_fantasia, localidad) VALUES ('zz pasadas', 'Banfield') RETURNING id::int AS id`)).rows[0].id;
  const plantilla = async (name, hora) => {
    const t = (await db.query(`INSERT INTO public.route_templates (name) VALUES ($1) RETURNING id::int AS id`, [name])).rows[0].id;
    await db.query(`INSERT INTO public.route_template_stops (template_id, sequence, store_id) VALUES ($1, 1, $2)`, [t, store]);
    const d = (await db.query(`INSERT INTO public.route_template_departures (template_id, departure_time, weekdays) VALUES ($1, $2, $3) RETURNING id::int AS id`, [t, hora, [dow]])).rows[0].id;
    return { t, d };
  };
  const manana = await plantilla("zz pasadas mañana", "10:00");
  const tarde = await plantilla("zz pasadas tarde", "12:00");
  const colecta = async ({ t, d }) => {
    const r = await svc.createRoute(db, { type: "PICKUP", scheduled_date: FECHA, created_by: "prueba", stops: [{ type: "PICKUP", store_id: store }] });
    await db.query(`UPDATE public.routes SET template_id = $2, template_departure_id = $3 WHERE id = $1`, [r.id, t, d]);
    return r.id;
  };
  return { svc, store, manana, tarde, colecta };
}

test("base: esperadas de las habituales; falta, sin declarar y completo con las dos", { skip }, async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { svc, store, manana, tarde, colecta } = await armar(client);
    const delDia = async () => (await pasadas.tiendasDelDia(client, FECHA, await svc.enVivoSummary(client, FECHA))).find((t) => t.store_id === store);

    // Sin ninguna colecta generada: la tienda aparece igual, con las dos faltando.
    let t = await delDia();
    assert.equal(t.store_name, "zz pasadas");
    assert.equal(t.esperadas, 2);
    assert.equal(t.con_colecta, 0);
    assert.deepEqual(t.avisos.slice(0, 2), ["Falta la pasada de 10:00 (zz pasadas mañana)", "Falta la pasada de 12:00 (zz pasadas tarde)"]);

    const r1 = await colecta(manana);
    t = await delDia();
    assert.equal(t.con_colecta, 1);
    assert.equal(t.pasadas[0].route_id, r1);
    assert.equal(t.estado, "FALTA_PASADA");

    await colecta(tarde);
    t = await delDia();
    assert.equal(t.estado, "SIN_DECLARAR");

    // Declarado 0 en las dos (no hay envíos en Current): completo.
    await client.query(`UPDATE public.route_stop_pickups SET declared_count = 0, declared_at = NOW() WHERE store_id = $1`, [store]);
    t = await delDia();
    assert.equal(t.estado, "COMPLETO", t.avisos.join(" | "));

    // El detalle de tienda trae lo mismo.
    const coord = require("../current/routes/coordinacionService");
    const det = await coord.storeDay(client, store, FECHA);
    assert.equal(det.pasadas.estado, "COMPLETO");
    assert.equal(det.pasadas.esperadas, 2);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});

test("base: una salida eliminada a mano ese día no se espera; la recepción marca «pasada 1 de 2» y la que falta", { skip }, async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { store, manana, tarde, colecta } = await armar(client);
    await colecta(manana);
    const recep = require("../current/routes/receptionService");
    const colectas = await pasadas.marcarPasadasRecepcion(client, FECHA, await recep.colectasParaRecepcion(client, FECHA));
    const stop = colectas.flatMap((c) => c.stops).find((s) => s.store_id === store);
    assert.deepEqual(stop.pasada, { numero: 1, esperadas: 2, faltan: ["12:00 (zz pasadas tarde)"] });

    await client.query(`INSERT INTO public.route_template_skips (template_departure_id, scheduled_date, created_by) VALUES ($1, $2, 'prueba')`, [tarde.d, FECHA]);
    const esperadas = await pasadas.esperadasPorTienda(client, FECHA, { storeIds: [store] });
    assert.deepEqual(esperadas.get(store).map((e) => e.template_name), ["zz pasadas mañana"]);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});
