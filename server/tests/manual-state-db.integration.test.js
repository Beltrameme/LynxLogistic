// Etapa B (manualStateService) sobre Postgres REAL: cadena de eventos admin,
// completed_at, webhook, bloqueos, tanda con resultado por envío, y que no
// se fabrica evidencia (recorridos, colectas, Baúl) ni se toca legacy.
// Cada prueba en BEGIN … ROLLBACK; se saltea sin TEST_PG_HOST.

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}
test.after(async () => { if (pool) await pool.end(); });

const ms = require("../current/delivery/manualStateService");
const { publicStatusOf } = require("../current/delivery/publicStatus");

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
  } finally {
    try { await client.query("ROLLBACK"); } catch {}
    client.release();
  }
}

// apply() abre una transacción por envío: acá, un savepoint de la de la prueba.
function poolOver(db) {
  const client = {
    query: (sql, params) => {
      if (sql === "BEGIN") return db.query("SAVEPOINT fake_tx");
      if (sql === "COMMIT") return db.query("RELEASE SAVEPOINT fake_tx");
      if (sql === "ROLLBACK") return db.query("ROLLBACK TO SAVEPOINT fake_tx");
      return db.query(sql, params);
    },
    release() {},
  };
  return { connect: async () => client, query: (s, p) => db.query(s, p) };
}

const USER = { id: 1, username: "coord-prueba" };
const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

async function tienda(db) {
  return (await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [`ETAPA-B ${uniq()}`])).rows[0].id;
}

async function envio(db, store, { method = "external", ops = "ENTERED", tracking = null, turbo = false, cobranza = null, ref = null } = {}) {
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, method, nombre_destinatario, direccion, codigo_postal, cantidad_bultos, tracking, is_turbo, external_reference)
     VALUES ($1, $2, 'Ana Pérez', 'Corrientes 1234', '1405', 1, $3, $4, $5) RETURNING id::int AS id`,
    [store, method, tracking, turbo, ref ?? `ETB-${uniq()}`])).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, ops_status, status) VALUES ($1, NOW(), $2, 'Pendiente')`, [id, ops]);
  if (cobranza != null) {
    await db.query(`INSERT INTO public.delivery_financials (delivery_id, importe_cobranza) VALUES ($1, $2)`, [id, cobranza]);
  }
  return id;
}

const estado = async (db, id) => (await db.query(
  `SELECT ds.ops_status, ds.status, ds.updated_by, ds.completed_at, ds.label_printed_at,
          (SELECT json_agg(json_build_object('from', e.from_status, 'to', e.to_status, 'source', e.source, 'actor', e.actor, 'notes', e.notes) ORDER BY e.id)
             FROM public.delivery_ops_events e WHERE e.delivery_id = ds.delivery_id) AS eventos,
          (SELECT count(*)::int FROM public.delivery_webhook_pending w WHERE w.delivery_id = ds.delivery_id) AS webhooks,
          (SELECT count(*)::int FROM public.route_stop_deliveries x WHERE x.delivery_id = ds.delivery_id) AS paradas
     FROM public.delivery_status ds WHERE ds.delivery_id = $1`, [id])).rows[0];

const contarEvidencia = async (db) => (await db.query(
  `SELECT (SELECT count(*) FROM public.route_stop_deliveries)::int AS paradas,
          (SELECT count(*) FROM public.routes)::int AS recorridos,
          (SELECT count(*) FROM legacy.envios)::int AS legacy`)).rows[0];

test("de creado a Entregado: tres eventos admin con el motivo, fecha de entrega, aviso, sin evidencia ni legacy", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const id = await envio(db, store);
    const antes = await contarEvidencia(db);

    const r = await ms.apply(poolOver(db), { ids: [id], to: "delivered", reason: "La tienda confirmó la entrega" }, USER);
    assert.equal(r.applied, 1, JSON.stringify(r));
    assert.deepEqual(r.results[0].steps, ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED"]);

    const e = await estado(db, id);
    assert.equal(e.ops_status, "DELIVERED");
    assert.equal(e.status, "Pendiente", "no toca el status que expone la API");
    assert.equal(e.updated_by, "coord-prueba");
    assert.ok(e.completed_at, "pone la fecha de entrega");
    assert.deepEqual(e.eventos.map((x) => [x.from, x.to, x.source, x.actor]), [
      ["ENTERED", "COLLECTED", "admin", "coord-prueba"],
      ["COLLECTED", "OUT_FOR_DELIVERY", "admin", "coord-prueba"],
      ["OUT_FOR_DELIVERY", "DELIVERED", "admin", "coord-prueba"],
    ]);
    assert.ok(e.eventos.every((x) => x.notes === "Cambio manual: La tienda confirmó la entrega"));
    assert.equal(e.webhooks, 1, "encola el recálculo del aviso");
    assert.equal(publicStatusOf(e.ops_status, e.label_printed_at, false), "DELIVERED");
    assert.equal(e.paradas, 0);
    assert.deepEqual(await contarEvidencia(db), antes, "no crea recorridos ni paradas ni toca legacy");
  })
);

test("cancelar desde En camino; un entregado ya no se mueve", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const id = await envio(db, store, { ops: "OUT_FOR_DELIVERY" });
    const r = await ms.apply(poolOver(db), { ids: [id], to: "CANCELLED", reason: "Canceló por teléfono" }, USER);
    assert.equal(r.applied, 1);
    const e = await estado(db, id);
    assert.equal(e.ops_status, "CANCELLED");
    assert.equal(e.completed_at, null, "cancelar no pone fecha de entrega");

    const again = await ms.apply(poolOver(db), { ids: [id], to: "DELIVERED", reason: "otra vez" }, USER);
    assert.equal(again.skipped, 1);
    assert.match(again.results[0].reason, /cancelado/);
  })
);

test("tanda mixta: aplica los gestionables y explica cada salteado; la vista previa no escribe", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const ok = await envio(db, store);
    const ml = await envio(db, store, { method: "flex", tracking: `4810${uniq().slice(-7)}` });
    const turbo = await envio(db, store, { turbo: true });
    const cod = await envio(db, store, { cobranza: 15000 });
    const shelf = (await db.query(`SELECT id FROM public.warehouse_shelves ORDER BY id LIMIT 1`)).rows[0];
    const estante = await envio(db, store);
    if (shelf) await db.query(`UPDATE public.delivery_status SET shelf_id = $2 WHERE delivery_id = $1`, [estante, shelf.id]);

    const ids = [ok, ml, turbo, cod, estante, 2147480000];
    const pv = await ms.preview(db, { ids, to: "DELIVERED" });
    assert.deepEqual(pv.items.find((i) => i.id === ok).steps, ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED"]);
    assert.match(pv.items.find((i) => i.id === ml).blocked, /nativo/);
    assert.match(pv.items.find((i) => i.id === turbo).blocked, /Turbo/);
    assert.match(pv.items.find((i) => i.id === cod).blocked, /cobro/);
    if (shelf) assert.match(pv.items.find((i) => i.id === estante).blocked, /estantería/);
    assert.match(pv.items.find((i) => i.id === 2147480000).blocked, /no existe/);
    assert.equal((await estado(db, ok)).ops_status, "ENTERED", "la vista previa no escribe");

    const r = await ms.apply(poolOver(db), { ids, to: "DELIVERED", reason: "Cierre de prueba" }, USER);
    assert.equal(r.applied, shelf ? 1 : 2);
    assert.equal(r.errors, 0);
    for (const id of [ml, turbo, cod]) assert.notEqual((await estado(db, id)).ops_status, "DELIVERED");
    assert.equal((await estado(db, ml)).eventos, null, "al de Mercado Libre no le deja nada");
  })
);

test("vinculado a su gemelo de LightData: bloqueado, lo mueve la conciliación", { skip }, async (t) => {
  const has = (await pool.query(`SELECT to_regclass('public.native_lightdata_links') IS NOT NULL AS ok`)).rows[0].ok;
  if (!has) return t.skip("sin la tabla de la conciliación");
  await tx(async (db) => {
    const store = await tienda(db);
    const id = await envio(db, store);
    const twin = await envio(db, store, { method: "lightdata", ops: "COLLECTED" });
    await db.query(`INSERT INTO public.native_lightdata_links (delivery_id, twin_delivery_id, lightdata_id, match_rule) VALUES ($1, $2, 1, 'prueba')`, [id, twin]);
    await db.query(`UPDATE public.native_lightdata_links SET last_estado = 'En camino' WHERE delivery_id = $1`, [id]);
    const pv = await ms.preview(db, { ids: [id], to: "COLLECTED" });
    assert.match(pv.items[0].blocked, /Vinculado a LightData 1 \(dice «En camino»\)/);

    await assert.rejects(ms.unlinkTwin(db, { id, reason: "" }, USER), /obligatorio/);
    assert.deepEqual(await ms.unlinkTwin(db, { id, reason: "No era este pedido" }, USER), { id, unlinked: true });
    await assert.rejects(ms.unlinkTwin(db, { id, reason: "otra vez" }, USER), /no está vinculado/);
    const l = (await db.query(`SELECT unlinked_by, unlink_reason FROM public.native_lightdata_links WHERE delivery_id = $1`, [id])).rows[0];
    assert.deepEqual(l, { unlinked_by: "coord-prueba", unlink_reason: "No era este pedido" });
    const despues = await ms.preview(db, { ids: [id], to: "COLLECTED" });
    assert.equal(despues.items[0].blocked, null, "desvinculado, se puede mover a mano");
  });
});

test("listado: solo nativos, búsqueda por código, referencia o id, y filtro de gestionables", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const ref = `PF-${uniq()}`;
    const a = await envio(db, store, { ref });
    const b = await envio(db, store, { ops: "DELIVERED" });
    await envio(db, store, { method: "flex", tracking: `4810${uniq().slice(-7)}` });

    const all = await ms.list(db, { store_id: store });
    assert.deepEqual(all.deliveries.map((d) => d.id).sort((x, y) => x - y), [a, b].sort((x, y) => x - y), "el de Mercado Libre no aparece");
    const ra = all.deliveries.find((d) => d.id === a);
    assert.equal(ra.origin, "api");
    assert.equal(ra.public_status, "READY_TO_PRINT");
    assert.deepEqual(ra.allowed_targets, ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"]);
    assert.match(all.deliveries.find((d) => d.id === b).blocked, /entregado/);

    assert.deepEqual((await ms.list(db, { q: ref })).deliveries.map((d) => d.id), [a]);
    assert.deepEqual((await ms.list(db, { q: String(a), store_id: store })).deliveries.map((d) => d.id), [a]);
    assert.deepEqual((await ms.list(db, { store_id: store, manageable: "true" })).deliveries.map((d) => d.id), [a]);
    assert.deepEqual((await ms.list(db, { store_id: store, manageable: "false" })).deliveries.map((d) => d.id), [b]);
  })
);

test("motivo obligatorio: sin motivo no se aplica nada", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const id = await envio(db, store);
    await assert.rejects(ms.apply(poolOver(db), { ids: [id], to: "COLLECTED", reason: "" }, USER), /obligatorio/);
    assert.equal((await estado(db, id)).ops_status, "ENTERED");
  })
);
