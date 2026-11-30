// Colectas: días por tienda, grupo y cliente (27-nov-2026, informe de Lautaro
// puntos 6, 7 y 10), contra el Postgres del ambiente (BEGIN … ROLLBACK).
//   - Una tienda con días propios dentro de la colecta: el recorrido de un día
//     que no va se genera sin ella, la Planilla no espera esa pasada y
//     sincronizar la saca de los recorridos ya generados.
//   - El grupo de la colecta se guarda limpio y vacío queda sin grupo.
//   - El cliente de la tienda llega a la Planilla.
const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2 });
}
test.after(async () => { if (pool) await pool.end(); });

const tpl = require("../current/routes/templateService");
const pasadas = require("../current/routes/pasadasService");

// Dos fechas seguidas dentro de la semana que viene (lejos de «hoy»).
const FECHA = (() => { const d = new Date(Date.now() + 9 * 86400000); return d.toISOString().slice(0, 10); })();
const OTRA = tpl.addDays(FECHA, 1);
const DOW = tpl.weekdayOf(FECHA);
const DOW2 = tpl.weekdayOf(OTRA);

async function enTx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}
const tienda = async (db, nombre, cliente = null) =>
  (await db.query(`INSERT INTO public.store_data (nombre_fantasia, localidad, cliente) VALUES ($1, 'Banfield', $2) RETURNING id::int AS id`, [nombre, cliente])).rows[0].id;
const tiendasDe = async (db, routeId) =>
  (await db.query(`SELECT p.store_id::int AS id FROM public.route_stops rs JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id WHERE rs.route_id = $1 ORDER BY rs.sequence`, [routeId])).rows.map((r) => r.id);
const rutaDe = async (db, templateId, fecha) =>
  (await db.query(`SELECT id::int AS id FROM public.routes WHERE template_id = $1 AND scheduled_date = $2::date`, [templateId, fecha])).rows[0]?.id ?? null;

test("una tienda que no va un día: el recorrido se genera sin ella y la Planilla no la espera", { skip }, async () => {
  await enTx(async (db) => {
    const a = await tienda(db, "zz dias A", "ZZ CLIENTE");
    const b = await tienda(db, "zz dias B", "ZZ CLIENTE");
    const t = await tpl.createTemplate(db, {
      name: "zz dias 1", group_name: "  zz   tarde ",
      stores: [{ store_id: a }, { store_id: b, weekdays: [DOW2] }],
      departures: [{ departure_time: "10:00", weekdays: [DOW, DOW2] }],
    });
    assert.equal(t.group_name, "zz tarde");
    assert.deepEqual(t.stops.find((s) => s.store_id === b).weekdays, [DOW2]);
    assert.equal(t.stops.find((s) => s.store_id === a).weekdays, null);
    assert.equal(t.stops.find((s) => s.store_id === a).store_cliente, "ZZ CLIENTE");

    await tpl.generateForDate(db, FECHA);
    await tpl.generateForDate(db, OTRA);
    assert.deepEqual(await tiendasDe(db, await rutaDe(db, t.id, FECHA)), [a]);
    assert.deepEqual(await tiendasDe(db, await rutaDe(db, t.id, OTRA)), [a, b]);

    const esp = await pasadas.esperadasPorTienda(db, FECHA, { storeIds: [a, b] });
    assert.equal(esp.get(a).length, 1);
    assert.equal(esp.get(a)[0].template_group, "zz tarde");
    assert.equal(esp.has(b), false);
    const esp2 = await pasadas.esperadasPorTienda(db, OTRA, { storeIds: [b] });
    assert.equal(esp2.get(b).length, 1);

    // La Planilla trae el cliente y el grupo de la colecta.
    const svc = require("../current/routes/routeService");
    const delDia = await pasadas.tiendasDelDia(db, OTRA, await svc.enVivoSummary(db, OTRA));
    const tb = delDia.find((x) => x.store_id === b);
    assert.equal(tb.cliente, "ZZ CLIENTE");
    assert.equal(tb.pasadas[0].template_group, "zz tarde");
  });
});

test("sacarle un día a una tienda la saca de los recorridos ya generados; sin ninguna tienda ese día, el recorrido se elimina", { skip }, async () => {
  await enTx(async (db) => {
    const a = await tienda(db, "zz dias C");
    const b = await tienda(db, "zz dias D");
    const t = await tpl.createTemplate(db, {
      name: "zz dias 2", stores: [{ store_id: a }, { store_id: b }],
      departures: [{ departure_time: "10:00", weekdays: [DOW, DOW2] }],
    });
    await tpl.generateForDate(db, FECHA);
    await tpl.generateForDate(db, OTRA);
    const r1 = await rutaDe(db, t.id, FECHA);
    assert.deepEqual(await tiendasDe(db, r1), [a, b]);

    // B deja de ir el primer día.
    await tpl.updateTemplate(db, t.id, { stores: [{ store_id: a }, { store_id: b, weekdays: [DOW2] }] });
    let sync = await tpl.syncFutureRoutes(db, t.id);
    assert.deepEqual(await tiendasDe(db, r1), [a]);
    assert.deepEqual(await tiendasDe(db, await rutaDe(db, t.id, OTRA)), [a, b]);
    assert.ok(sync.updated.some((u) => u.id === r1 && u.changes.includes("tiendas")), JSON.stringify(sync));

    // Las dos van solo el segundo día: el del primero se elimina.
    await tpl.updateTemplate(db, t.id, { stores: [{ store_id: a, weekdays: [DOW2] }, { store_id: b, weekdays: [DOW2] }] });
    sync = await tpl.syncFutureRoutes(db, t.id);
    assert.equal(await rutaDe(db, t.id, FECHA), null);
    assert.ok(sync.removed.some((x) => x.id === r1 && x.reason === "ninguna tienda de la colecta va ese día"), JSON.stringify(sync));
    // Y no se vuelve a generar.
    await tpl.generateForDate(db, FECHA);
    assert.equal(await rutaDe(db, t.id, FECHA), null);
  });
});

test("validaciones: una tienda sin ningún día no se guarda; el grupo vacío queda sin grupo", { skip }, async () => {
  await enTx(async (db) => {
    const a = await tienda(db, "zz dias E");
    await assert.rejects(
      () => tpl.createTemplate(db, { name: "zz dias 3", stores: [{ store_id: a, weekdays: [] }], departures: [{ departure_time: "10:00", weekdays: [DOW] }] }),
      /al menos un día/
    );
    const t = await tpl.createTemplate(db, { name: "zz dias 4", group_name: "MAÑANERA", stores: [a], departures: [{ departure_time: "10:00", weekdays: [DOW] }] });
    assert.equal(t.group_name, "MAÑANERA");
    const u = await tpl.updateTemplate(db, t.id, { group_name: "   " });
    assert.equal(u.group_name, null);
    const sinTocar = await tpl.updateTemplate(db, t.id, { name: "zz dias 4b" });
    assert.equal(sinTocar.group_name, null);
  });
});

test("el grupo inicial de las colectas que ya existen sale del nombre sin el número final", { skip }, async () => {
  // Misma expresión que la migración (server/migration, route_templates.group_name).
  const { rows } = await pool.query(
    `SELECT n, CASE WHEN n ~ '\\s[0-9]+\\s*$' THEN NULLIF(btrim(regexp_replace(n, '\\s+[0-9]+\\s*$', '')), '') END AS g
       FROM unnest(ARRAY['TARDE 12', 'MAÑANERAS 5', 'CAMIONETA 1 ', 'TEST', 'SÁBADO 1', 'RUTA 3 NORTE']) AS n`
  );
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.n, r.g])), {
    "TARDE 12": "TARDE", "MAÑANERAS 5": "MAÑANERAS", "CAMIONETA 1 ": "CAMIONETA", TEST: null, "SÁBADO 1": "SÁBADO", "RUTA 3 NORTE": null,
  });
});
