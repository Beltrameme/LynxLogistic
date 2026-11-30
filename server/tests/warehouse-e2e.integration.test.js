// Recorrido de punta a punta del PR 3, contra un Postgres REAL (el del
// ambiente de prueba, con la migración aplicada), en una transacción que se
// deshace al final:
//
//   30 bultos entran a planta con tres códigos postales —uno mapeado a cada
//   estantería, uno enmascarado por Mercado Libre y uno del interior que no
//   está en el catálogo—, se arma un reparto desde una estantería, se asigna,
//   el chofer confirma la carga con diferencia y después con la cantidad
//   correcta, sale a la calle y los pendientes de geolocalización viajan con
//   su alerta sin frenar a nadie.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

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

const recv = require("../current/warehouse/receiveService");
const shelves = require("../current/warehouse/shelfService");
const geo = require("../current/delivery/geoService");
const ops = require("../current/delivery/opsService");
const routes = require("../current/routes/routeService");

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

// Reconsulta a Mercado Libre inyectada: no sale a la red.
const noMl = { refreshGeo: async () => ({ status: "pending", retried: true }) };

// Deja N envíos ENTERED como si acabaran de entrar por Mercado Libre.
//   kind 'norte'    → CP 1704, resuelto
//   kind 'sur'      → CP 1706, resuelto
//   kind 'masked'   → dirección protegida: sin coordenadas, CP XXXXXXX
//   kind 'interior' → CP 8300 (Neuquén), resuelto pero fuera del catálogo
async function seed(db, kinds) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.ops_status = 'ENTERED' AND d.tracking IS NOT NULL ORDER BY d.id DESC LIMIT $1`,
    [kinds.length]
  );
  assert.equal(rows.length, kinds.length, `hacen falta ${kinds.length} envíos ENTERED en la base de prueba`);
  const out = [];
  for (let i = 0; i < kinds.length; i++) {
    const { id, tracking } = rows[i];
    const kind = kinds[i];
    if (kind === "masked") {
      await db.query(`UPDATE public.deliveries SET delivery_latitude = 0, delivery_longitude = 0, codigo_postal = 'XXXXXXX', postal_code_norm = NULL, direccion = 'Protegida', tipo_envio = 'flex' WHERE id = $1`, [id]);
    } else {
      const cp = { norte: "1704", sur: "1706", interior: "8300" }[kind];
      await db.query(`UPDATE public.deliveries SET delivery_latitude = -34.6, delivery_longitude = -58.4, codigo_postal = $2::varchar, postal_code_norm = $2::char(4), direccion = 'Calle ' || $3::text, tipo_envio = 'flex' WHERE id = $1`, [id, cp, String(i + 1)]);
    }
    await db.query(`UPDATE public.delivery_status SET status_ml = 'shipped', shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [id]);
    await geo.recompute(db, id, { source: "ml" });
    out.push({ id, tracking: String(tracking), kind });
  }
  return out;
}

test("30 bultos: tres CP, uno enmascarado y uno del interior; reparto desde la estantería con conteo errado y correcto", { skip }, () =>
  tx(async (db) => {
    /* ---- depósito: dos estanterías con mapa, y el catálogo sin el CP del interior ---- */
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('1704'), ('1706') ON CONFLICT DO NOTHING`);
    await db.query(`DELETE FROM public.warehouse_shelf_postal_codes WHERE postal_code IN ('1704','1706','8300')`);
    await db.query(`DELETE FROM public.postal_codes WHERE code = '8300'`);
    const norte = await shelves.createShelf(db, { code: "E2E-N", name: "Norte" });
    const sur = await shelves.createShelf(db, { code: "E2E-S", name: "Sur" });
    await shelves.replacePostalCodes(db, norte.id, "1704");
    await shelves.replacePostalCodes(db, sur.id, "1706");

    /* ---- 30 bultos: 14 norte, 10 sur, 3 enmascarados, 3 del interior ---- */
    const kinds = [...Array(14).fill("norte"), ...Array(10).fill("sur"), ...Array(3).fill("masked"), ...Array(3).fill("interior")];
    const bultos = await seed(db, kinds);

    /* ---- recepción en planta, uno por uno ---- */
    const porEstanteria = { "E2E-N": 0, "E2E-S": 0, "SIN-CLAS": 0 };
    const alertas = { GEO_PENDING: 0, POSTAL_CODE_UNKNOWN: 0 };
    for (const b of bultos) {
      const r = await recv.receive(db, { tracking: b.tracking, actor: "picker1", ml: noMl });
      assert.equal(r.ops.to, "SHELVED", `${b.kind} tiene que quedar estanteado`);
      porEstanteria[r.shelf.code] += 1;
      for (const a of r.alerts) if (a.code in alertas) alertas[a.code] += 1;
    }
    assert.deepEqual(porEstanteria, { "E2E-N": 14, "E2E-S": 10, "SIN-CLAS": 6 }, "el sorteo por CP, y lo demás a Sin clasificar");
    assert.deepEqual(alertas, { GEO_PENDING: 3, POSTAL_CODE_UNKNOWN: 3 }, "dos anomalías distintas, contadas por separado");

    // las bandejas reflejan lo mismo
    const pendientes = await geo.listPending(db, { limit: 2000 });
    assert.equal(bultos.filter((b) => b.kind === "masked" && pendientes.some((p) => p.id === b.id)).length, 3);
    const noCatalogados = await geo.listUnknownPostalCodes(db);
    assert.equal(noCatalogados.find((r) => r.code === "8300")?.deliveries, 3);

    /* ---- el reparto se arma desde la estantería Norte: 14 bultos ---- */
    const candidatos = await routes.attachableDeliveries(db, "DELIVERY", { shelfId: norte.id, limit: 1000 });
    assert.equal(candidatos.length, 14);
    assert.ok(candidatos.every((d) => d.shelf_code === "E2E-N"));

    // y también entra un pendiente de geolocalización: avisa, no frena
    const enmascarado = bultos.find((b) => b.kind === "masked");
    const ids = [...candidatos.map((d) => d.id), enmascarado.id];
    const route = await routes.createRoute(db, {
      type: "DELIVERY", scheduled_date: "2026-09-12", created_by: "admin",
      stops: ids.map((id) => ({ type: "DELIVERY", delivery_ids: [id] })),
    });
    assert.equal(route.deliveries_count, 15);
    assert.equal(route.geo_pending_count, 1, "el recorrido avisa cuántos van sin ubicación confirmada");
    for (const id of ids) assert.equal((await db.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0].ops_status, "ASSIGNED_TO_ROUTE");

    // lo que quedó en Norte ya no es candidato: está en un recorrido abierto
    assert.equal((await routes.attachableDeliveries(db, "DELIVERY", { shelfId: norte.id })).length, 0);
    // y en Sur siguen los 10
    assert.equal((await routes.attachableDeliveries(db, "DELIVERY", { shelfId: sur.id })).length, 10);

    /* ---- asignación, carga con diferencia, carga correcta, salida ---- */
    const driver = (await db.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows[0].id;
    await routes.assignDriver(db, route.id, driver, { actor: "admin" });
    await routes.setExpectedCount(db, route.id, 15);

    let c = await routes.confirmLoad(db, route.id, 13, { driverId: driver, actor: "chofer" });
    assert.equal(c.ok, false, "con diferencia no sale");
    assert.equal(c.discrepancy.difference, -2);
    assert.equal(c.route.status, "ASSIGNED");
    assert.equal(c.route.load_confirmed_count, 13);
    await assert.rejects(() => routes.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app" }), /LOADED/);

    c = await routes.confirmLoad(db, route.id, 15, { driverId: driver, actor: "chofer" });
    assert.equal(c.ok, true);
    assert.equal(c.route.status, "LOADED");
    let r = await routes.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app", actor: "chofer" });
    assert.equal(r.status, "IN_PROGRESS");
    for (const id of ids) assert.equal((await db.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0].ops_status, "OUT_FOR_DELIVERY");

    // el pendiente de geolocalización salió a la calle con su alerta intacta
    assert.equal((await db.query(`SELECT geo_status FROM public.delivery_status WHERE delivery_id = $1`, [enmascarado.id])).rows[0].geo_status, "pending");

    /* ---- un no entregado vuelve a planta y se reestantea ---- */
    const stop = route.stops[0];
    const devuelto = stop.deliveries[0].delivery_id;
    await routes.recordOutcome(db, stop.id, devuelto, "NOT_DELIVERED", { driverId: driver, actor: "chofer", notes: "ausente" });
    const back = await recv.receive(db, { tracking: String((await db.query(`SELECT tracking FROM public.deliveries WHERE id = $1`, [devuelto])).rows[0].tracking), actor: "picker1", ml: noMl });
    assert.deepEqual(back.ops.transitions, ["ARRIVED_WAREHOUSE", "SHELVED"]);
    assert.equal(back.shelf.code, "E2E-N");

    /* ---- inventario final por estantería ---- */
    const lista = await shelves.listShelves(db, norte.warehouse_id);
    const cuenta = Object.fromEntries(lista.map((s) => [s.code, s.deliveries_count]));
    assert.equal(cuenta["E2E-N"], 1, "en Norte queda solo el devuelto: lo que salió a la calle ya no está en ninguna estantería");
    assert.equal(cuenta["E2E-S"], 10, "Sur no se tocó");
    assert.equal(cuenta["SIN-CLAS"] >= 5, true, "los 3 del interior y 2 enmascarados siguen sin clasificar; el tercero salió en el reparto");
  })
);
