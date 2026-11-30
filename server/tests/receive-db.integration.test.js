// Recepción en planta contra un Postgres REAL (el del ambiente de prueba, con
// la migración aplicada). Cada prueba corre dentro de una transacción que se
// deshace al final. Lo que hablaría con Mercado Libre se inyecta.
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

// Un envío ENTERED, Flex, con dirección resuelta y el CP/estado que pida la prueba.
// `libre`: que nunca haya pasado por un recorrido (la base del ambiente tiene
// envíos ENTERED reservados en recorridos viejos).
async function bulto(db, { cp = "1704", status_ml = "shipped", pendiente = false, tipo = "flex", n = 1, libre = false } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.ops_status = 'ENTERED' AND d.tracking IS NOT NULL
        AND ($2::boolean IS NOT TRUE OR NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries r WHERE r.delivery_id = d.id))
      ORDER BY d.id DESC OFFSET $1 LIMIT 1`, [n - 1, libre]
  );
  const { id, tracking } = rows[0];
  if (pendiente) {
    await db.query(`UPDATE public.deliveries SET delivery_latitude = 0, delivery_longitude = 0, codigo_postal = 'XXXXXXX', postal_code_norm = NULL, direccion = 'Sin calle', tipo_envio = $2 WHERE id = $1`, [id, tipo]);
  } else {
    await db.query(`UPDATE public.deliveries SET delivery_latitude = -34.6, delivery_longitude = -58.4, codigo_postal = $2::varchar, postal_code_norm = $2::char(4), direccion = 'Calle 1', tipo_envio = $3 WHERE id = $1`, [id, cp, tipo]);
  }
  await db.query(`UPDATE public.delivery_status SET status_ml = $2, shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [id, status_ml]);
  await geo.recompute(db, id, { source: "ml" });
  return { id, tracking: String(tracking) };
}


// Las pruebas corren contra la base del ambiente, que tiene datos: envíos del
// dump y, desde el sembrado de la simulación, 900 códigos postales ya mapeados
// a estanterías. Una prueba no puede dar por sentado que un CP está libre ni
// que su fila es una de las primeras de una bandeja: tiene que pararse solo
// sobre lo que ella misma crea. (Todo esto corre dentro de la transacción que
// se deshace al final, así que desmapear acá no toca el mapa de verdad.)
async function desmapear(db, ...codes) {
  await db.query(
    `DELETE FROM public.warehouse_shelf_postal_codes WHERE postal_code = ANY($1::char(4)[])`,
    [codes]
  );
}

const noMl = { refreshGeo: async () => ({ status: "pending", retried: true }) };

test("recepción completa: entra, se estantea por CP, dos eventos scanner, y el reescaneo no duplica", { skip }, () =>
  tx(async (db) => {
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('1704') ON CONFLICT DO NOTHING`);
    const norte = await shelves.createShelf(db, { code: "REC-N", name: "Norte" });
    await shelves.replacePostalCodes(db, norte.id, "1704");
    const { id, tracking } = await bulto(db, { cp: "1704", status_ml: "shipped" });

    const r = await recv.receive(db, { tracking, actor: "picker1", ml: noMl });
    assert.equal(r.delivery.id, id);
    assert.equal(r.shelf.code, "REC-N");
    assert.equal(r.shelf.unclassified, false);
    assert.deepEqual(r.ops, { from: "ENTERED", to: "SHELVED", transitions: ["ARRIVED_WAREHOUSE", "SHELVED"], already_here: false });
    assert.equal(r.geo.status, "resolved");
    assert.equal(r.flex.checked, true);
    assert.equal(r.flex.ok, true);
    assert.deepEqual(r.alerts, [], "sin alertas: es el caso feliz");

    const ev = await ops.events(db, id);
    assert.deepEqual(ev.map((e) => [e.to_status, e.source, e.actor]), [["ARRIVED_WAREHOUSE", "scanner", "picker1"], ["SHELVED", "scanner", "picker1"]]);
    const st = (await db.query(`SELECT shelf_id::int AS shelf_id, shelved_at FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
    assert.equal(st.shelf_id, norte.id);
    assert.ok(st.shelved_at);

    // reescaneo: informa, no duplica
    const again = await recv.receive(db, { tracking, actor: "picker1", ml: noMl });
    assert.equal(again.ops.already_here, true);
    assert.deepEqual(again.ops.transitions, []);
    assert.equal(again.shelf.code, "REC-N");
    assert.equal((await ops.events(db, id)).length, 2, "ningún evento nuevo");
  })
);

test("alerta, no freno: pendiente de geolocalización y CP no catalogado se estantean igual", { skip }, () =>
  tx(async (db) => {
    // pendiente de geo: la reconsulta a ML no lo resuelve, va a Sin clasificar y sigue
    const p = await bulto(db, { pendiente: true, status_ml: "shipped" });
    let r = await recv.receive(db, { tracking: p.tracking, actor: "picker1", ml: noMl });
    assert.equal(r.geo.status, "pending");
    assert.equal(r.geo.retried, true, "se reconsultó una vez");
    assert.ok(r.alerts.some((a) => a.code === "GEO_PENDING"));
    assert.equal(r.shelf.unclassified, true);
    assert.equal(r.ops.to, "SHELVED", "el pendiente de geolocalización SE ESTANTEA");

    // CP no catalogado: otra anomalía, otra alerta, mismo destino físico
    await db.query(`DELETE FROM public.postal_codes WHERE code = '9996'`);
    const c = await bulto(db, { cp: "9996", status_ml: "shipped", n: 2 });
    r = await recv.receive(db, { tracking: c.tracking, actor: "picker1", ml: noMl });
    assert.equal(r.geo.status, "resolved", "sabe dónde va: NO es un pendiente de geo");
    assert.deepEqual(r.alerts.map((a) => a.code), ["POSTAL_CODE_UNKNOWN"]);
    assert.equal(r.alerts[0].postal_code, "9996");
    assert.equal(r.shelf.unclassified, true);
    assert.equal(r.ops.to, "SHELVED");
  })
);

test("Flex sin «En camino»: alerta en planta, fila en la bandeja, y ML cerrado no reclama", { skip }, () =>
  tx(async (db) => {
    const a = await bulto(db, { status_ml: "ready_to_ship" });
    let r = await recv.receive(db, { tracking: a.tracking, actor: "picker1", ml: noMl });
    assert.equal(r.flex.ok, false);
    assert.ok(r.alerts.some((x) => x.code === "FLEX_NOT_SHIPPED" && x.status_ml === "ready_to_ship"));
    assert.equal(r.ops.to, "SHELVED", "tampoco frena");

    // La bandeja ordena por pickup_at (nulos al final) y corta en 1000 filas.
    // Con el ambiente lleno, el bulto de la prueba quedaba afuera del corte por
    // volumen, no por la regla: se le pone fecha de colecta para que ordene
    // primero y la prueba mida lo que quiere medir.
    await db.query(`UPDATE public.delivery_status SET pickup_at = '2000-01-01' WHERE delivery_id = $1`, [a.id]);
    const tray = await recv.flexNotShippedTray(db, { limit: 1000 });
    assert.ok(tray.some((d) => d.id === a.id), "aparece en la bandeja");

    // forma traducida (dato histórico) y cerrado: nada que reclamar
    const b = await bulto(db, { status_ml: "En camino", n: 2 });
    r = await recv.receive(db, { tracking: b.tracking, actor: "picker1", ml: noMl });
    assert.equal(r.flex.ok, true);
    assert.ok(!(await recv.flexNotShippedTray(db, { limit: 1000 })).some((d) => d.id === b.id));

    // un envío que no es Flex no pasa por el control
    const c = await bulto(db, { status_ml: null, tipo: "otro", n: 3 });
    r = await recv.receive(db, { tracking: c.tracking, actor: "picker1", ml: noMl });
    assert.equal(r.flex.checked, false);
    assert.ok(!r.alerts.some((x) => x.code === "FLEX_NOT_SHIPPED"));
  })
);

test("de vuelta a planta y los estados que el escáner no toca", { skip }, () =>
  tx(async (db) => {
    // no entregado vuelve a planta y se estantea
    const a = await bulto(db, { status_ml: "shipped" });
    await ops.transition(db, a.id, "COLLECTED", { source: "driver_app" });
    await ops.transition(db, a.id, "OUT_FOR_DELIVERY", { source: "driver_app" });
    await ops.transition(db, a.id, "NOT_DELIVERED", { source: "driver_app" });
    let r = await recv.receive(db, { tracking: a.tracking, actor: "picker1", ml: noMl });
    assert.deepEqual(r.ops.transitions, ["ARRIVED_WAREHOUSE", "SHELVED"]);

    // asignado a un recorrido: se avisa, no se saca del recorrido
    const b = await bulto(db, { status_ml: "shipped", n: 2 });
    await ops.transition(db, b.id, "ARRIVED_WAREHOUSE", { source: "scanner" });
    await routes.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-11", stops: [{ type: "DELIVERY", delivery_ids: [b.id] }] });
    r = await recv.receive(db, { tracking: b.tracking, actor: "picker1", ml: noMl });
    assert.equal(r.ops.from, "ASSIGNED_TO_ROUTE");
    assert.deepEqual(r.ops.transitions, []);
    assert.ok(r.alerts.some((x) => x.code === "IN_ROUTE"));

    // cerrado por Mercado Libre: no vuelve
    const c = await bulto(db, { status_ml: "delivered", n: 3 });
    await ops.reconcileFromProvider(db, c.id, "delivered");
    r = await recv.receive(db, { tracking: c.tracking, actor: "picker1", ml: noMl });
    assert.ok(r.alerts.some((x) => x.code === "CLOSED"));
    assert.equal(r.shelf, null);

    await assert.rejects(() => recv.receive(db, { tracking: "999999999999", ml: noMl }), /no está en Lynx/);
  })
);

test("un ASSIGNED_TO_ROUTE que quedó sin recorrido abierto se reingresa, con su alerta", { skip }, () =>
  tx(async (db) => {
    const a = await bulto(db, { status_ml: "shipped", libre: true });
    await ops.transition(db, a.id, "ARRIVED_WAREHOUSE", { source: "scanner" });
    const route = await routes.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-11", stops: [{ type: "DELIVERY", delivery_ids: [a.id] }] });
    // Como quedaba antes al completar un recorrido: cerrado y con la reserva liberada.
    await db.query(`UPDATE public.routes SET status = 'COMPLETED' WHERE id = $1`, [route.id]);
    await db.query(`UPDATE public.route_stop_deliveries SET released_at = NOW() WHERE delivery_id = $1`, [a.id]);
    const r = await recv.receive(db, { tracking: a.tracking, actor: "picker1", ml: noMl });
    assert.equal(r.ops.from, "ASSIGNED_TO_ROUTE");
    assert.deepEqual(r.ops.transitions, ["ARRIVED_WAREHOUSE", "SHELVED"]);
    assert.ok(r.alerts.some((x) => x.code === "ORPHAN_ROUTE"));
    assert.ok(!r.alerts.some((x) => x.code === "IN_ROUTE"));
    assert.ok(r.shelf?.id, "queda en una estantería");
  })
);

test("recibir en planta un paquete de un recorrido abierto libera la reserva, avisa y vuelve a poder armarse", { skip }, () =>
  tx(async (db) => {
    const driver = (await db.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows[0].id;
    // En la calle (OUT_FOR_DELIVERY) y el chofer lo trae sin cargarle resultado.
    const a = await bulto(db, { status_ml: "shipped", libre: true });
    await ops.transition(db, a.id, "ARRIVED_WAREHOUSE", { source: "scanner" });
    const route = await routes.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-11", stops: [{ type: "DELIVERY", delivery_ids: [a.id] }] });
    await routes.assignDriver(db, route.id, driver);
    await routes.setExpectedCount(db, route.id, 1);
    await routes.confirmLoad(db, route.id, 1, { driverId: driver });
    await routes.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver });
    let r = await recv.receive(db, { tracking: a.tracking, actor: "picker1", ml: noMl });
    assert.deepEqual(r.ops.transitions, ["ARRIVED_WAREHOUSE", "SHELVED"]);
    assert.match(r.alerts.find((x) => x.code === "LEFT_ROUTE")?.text ?? "", new RegExp(`^Estaba en el recorrido #${route.id} de .+: se sacó\\.$`));
    const rsd = (await db.query(`SELECT released_at FROM public.route_stop_deliveries WHERE delivery_id = $1`, [a.id])).rows[0];
    assert.ok(rsd.released_at, "la reserva se libera");
    const again = await routes.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-12", stops: [{ type: "DELIVERY", delivery_ids: [a.id] }] });
    assert.equal(again.stops[0].deliveries[0].ops_status, "ASSIGNED_TO_ROUTE", "vuelve a poder armarse");

    // Un Turbo que todavía no lo retiró: avisa que hay que decirle al coordinador.
    const b = await bulto(db, { status_ml: "shipped", libre: true, n: 2 });
    const turbo = await routes.createRoute(db, { type: "TURBO", scheduled_date: "2026-09-11", stops: [{ type: "DELIVERY", delivery_ids: [b.id] }] });
    r = await recv.receive(db, { tracking: b.tracking, actor: "picker1", ml: noMl });
    assert.match(r.alerts.find((x) => x.code === "LEFT_ROUTE")?.text ?? "", new RegExp(`recorrido #${turbo.id} \\(sin chofer\\): se sacó\\. Es un Turbo`));
  })
);

test("mover a mano: paquete + QR de la estantería; solo lo que está en planta", { skip }, () =>
  tx(async (db) => {
    await desmapear(db, "1704");   // la prueba necesita que el CP NO tenga estantería
    const norte = await shelves.createShelf(db, { code: "MOV-N", name: "Norte" });
    const sur = await shelves.createShelf(db, { code: "MOV-S", name: "Sur" });
    const { id, tracking } = await bulto(db, { status_ml: "shipped" });
    const r = await recv.receive(db, { tracking, actor: "picker1", ml: noMl });
    assert.equal(r.shelf.unclassified, true, "sin mapa cae en Sin clasificar");

    const label = await shelves.shelfLabel(db, norte.id);
    let m = await recv.moveToShelf(db, id, { shelfQr: label.qr_payload, actor: "picker1" });
    assert.equal(m.shelf.code, "MOV-N");
    m = await recv.moveToShelf(db, id, { shelfId: sur.id, actor: "picker1" });
    assert.equal(m.from, "MOV-N");
    assert.equal(m.shelf.code, "MOV-S");
    assert.ok((await ops.events(db, id)).some((e) => /movido de MOV-N a MOV-S/.test(e.notes ?? "")));

    // reescaneo en recepción: avisa que el mapa dice otra cosa, no lo mueve
    const again = await recv.receive(db, { tracking, actor: "picker1", ml: noMl });
    assert.equal(again.shelf.code, "MOV-S");
    assert.ok(again.alerts.some((x) => x.code === "SHELF_MISMATCH" && x.current === "MOV-S"));

    await assert.rejects(() => recv.moveToShelf(db, id, { shelfQr: "no-es-un-qr" }), /no es de una estantería/);
    await shelves.updateShelf(db, norte.id, { active: false });
    await assert.rejects(() => recv.moveToShelf(db, id, { shelfId: norte.id }), /desactivada/);

    const fuera = await bulto(db, { status_ml: "shipped", n: 2 });
    await assert.rejects(() => recv.moveToShelf(db, fuera.id, { shelfId: sur.id }), /solo se mueve lo que está en planta/);
  })
);

test("control Flex en la colecta: el chofer sigue, el resultado trae el aviso", { skip }, () =>
  tx(async (db) => {
    const storeId = (await db.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 1`)).rows[0].id;
    const driver = (await db.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows[0].id;
    const { id } = await bulto(db, { status_ml: "ready_to_ship" });
    await db.query(`UPDATE public.deliveries SET store_id = $2 WHERE id = $1`, [id, storeId]);

    const route = await routes.createRoute(db, { type: "PICKUP", scheduled_date: "2026-09-11", stops: [{ type: "PICKUP", store_id: storeId }] });
    await routes.assignDriver(db, route.id, driver);
    await routes.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app" });
    const stopId = route.stops[0].id;
    await routes.transitionStop(db, stopId, "ARRIVED", { driverId: driver });
    const s = await routes.recordOutcome(db, stopId, id, "COLLECTED", { driverId: driver, actor: "chofer" });
    assert.equal(s.collected_count, 1, "la colecta no se frena");
    assert.equal(s.warnings?.length, 1);
    assert.match(s.warnings[0].message, /todavía no lo muestra «En camino»/);
    assert.ok((await recv.flexNotShippedTray(db, { limit: 1000 })).some((d) => d.id === id && d.collected_by === "chofer"));
  })
);
