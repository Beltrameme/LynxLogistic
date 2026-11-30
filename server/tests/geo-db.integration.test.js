// Geolocalización contra un Postgres REAL (el del ambiente de prueba, con la
// migración aplicada). Cada prueba corre dentro de una transacción que se
// deshace al final: la base queda como estaba.
//
// Se saltea si no hay TEST_PG_* en el ambiente:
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

const geo = require("../current/delivery/geoService");
const svc = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");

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

// Un envío cualquiera en ENTERED, puesto en el estado de geolocalización que
// pida la prueba. Devuelve su id.
async function deliveryEn(db, { pendiente, codigo_postal = "1704" }) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.ops_status = 'ENTERED' ORDER BY d.id DESC LIMIT 1`
  );
  const id = rows[0].id;
  if (pendiente) {
    await db.query(
      `UPDATE public.deliveries SET delivery_latitude = 0, delivery_longitude = 0,
              codigo_postal = 'XXXXXXX', postal_code_norm = NULL, direccion = 'Sin calle 1' WHERE id = $1`, [id]);
  } else {
    await db.query(
      `UPDATE public.deliveries SET delivery_latitude = -34.65, delivery_longitude = -58.62,
              codigo_postal = $2, postal_code_norm = $3, direccion = 'Av. Siempre Viva 742' WHERE id = $1`,
      [id, codigo_postal, geo.normalizePostalCode(codigo_postal)]);
  }
  await geo.recompute(db, id, { source: "ml", actor: "prueba" });
  return id;
}

const geoDe = async (db, id) =>
  (await db.query(`SELECT geo_status, geo_source, geo_resolved_by FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];

test("un pendiente de geolocalización se estantea, entra a un reparto y sale: alerta, no freno", { skip }, () =>
  tx(async (db) => {
    const id = await deliveryEn(db, { pendiente: true });
    assert.equal((await geoDe(db, id)).geo_status, "pending");

    // llega a planta y se estantea aunque no sepamos dónde va
    await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner" });
    await ops.transition(db, id, "SHELVED", { source: "scanner" });

    // y se puede atar a un reparto: lo que antes bloqueaba, ahora avisa
    const route = await svc.createRoute(db, {
      type: "DELIVERY", scheduled_date: "2026-09-10", created_by: "admin",
      stops: [{ type: "DELIVERY", delivery_ids: [id] }],
    });
    assert.equal(route.deliveries_count, 1);
    assert.equal(route.geo_pending_count, 1, "el recorrido avisa cuántos van sin ubicación confirmada");
    assert.equal(route.stops[0].deliveries[0].geo_status, "pending");

    const listado = await svc.listRoutes(db, { date: "2026-09-10" });
    const fila = listado.find((r) => r.id === route.id);
    assert.equal(fila.geo_pending_count, 1, "también se ve al listar, antes de asignar");
  })
);

test("resolución manual: coordenadas y CP confirmados dejan el envío resuelto, con quién y cuándo", { skip }, () =>
  tx(async (db) => {
    const id = await deliveryEn(db, { pendiente: true });
    const listaAntes = await geo.listPending(db, { limit: 500 });
    assert.ok(listaAntes.some((d) => d.id === id), "aparece en la bandeja");
    assert.deepEqual(listaAntes.find((d) => d.id === id).reasons.sort(), ["coords", "postal"]);

    await assert.rejects(() => geo.resolveManually(db, id, { latitude: 0, longitude: 0 }), /Coordenadas en 0/);
    await assert.rejects(() => geo.resolveManually(db, id, { latitude: -34.6, longitude: -58.4, confirmed_postal_code: "nada" }), /ilegible/);

    const out = await geo.resolveManually(db, id, {
      latitude: -34.65, longitude: -58.62, confirmed_postal_code: "B1704ABC", actor: "picker1",
    });
    assert.equal(out.status, "resolved");
    const fila = await geoDe(db, id);
    assert.equal(fila.geo_status, "resolved");
    assert.equal(fila.geo_source, "manual");
    assert.equal(fila.geo_resolved_by, "picker1");

    const cp = (await db.query(`SELECT codigo_postal, confirmed_postal_code, postal_code_norm FROM public.deliveries WHERE id = $1`, [id])).rows[0];
    assert.equal(cp.codigo_postal, "XXXXXXX", "el original recibido nunca se toca, ni siquiera al confirmar un CP");
    assert.equal(cp.confirmed_postal_code, "1704", "el CP confirmado por Lynx queda normalizado");
    assert.equal(cp.postal_code_norm, "1704", "el CP operativo usa el confirmado");

    const listaDespues = await geo.listPending(db, { limit: 500 });
    assert.ok(!listaDespues.some((d) => d.id === id), "ya no está en la bandeja");
  })
);

test("un CP que falta en el catálogo es otra anomalía: no ensucia la bandeja de geolocalización", { skip }, () =>
  tx(async (db) => {
    // 9998 no existe en postal_codes; el envío está bien ubicado igual
    await db.query(`DELETE FROM public.postal_codes WHERE code = '9998'`);
    const id = await deliveryEn(db, { pendiente: false, codigo_postal: "9998" });

    assert.equal((await geoDe(db, id)).geo_status, "resolved", "sabe dónde va: no es un pendiente de geo");
    const pendientes = await geo.listPending(db, { limit: 500 });
    assert.ok(!pendientes.some((d) => d.id === id));

    const faltantes = await geo.listUnknownPostalCodes(db);
    const fila = faltantes.find((r) => r.code === "9998");
    assert.ok(fila, "sí aparece en la lista de códigos no catalogados");
    assert.ok(fila.deliveries >= 1);

    // resolverlo es agregarlo al catálogo; no toca tarifas ni cobertura Flex
    assert.equal(await geo.addPostalCode(db, "9998"), "9998");
    assert.ok(!(await geo.listUnknownPostalCodes(db)).some((r) => r.code === "9998"));
    await assert.rejects(() => geo.addPostalCode(db, "XXXX"), /inválido/);
  })
);

test("ubicación de la tienda: el Seller escribe hasta que Admin valida; después queda como propuesta", { skip }, () =>
  tx(async (db) => {
    const storeId = (await db.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 1`)).rows[0].id;
    await db.query(
      `UPDATE public.store_data SET latitude = NULL, longitude = NULL, geo_confirmed_role = NULL,
              geo_confirmed_at = NULL, geo_confirmed_by = NULL, geo_proposed_latitude = NULL,
              geo_proposed_longitude = NULL, geo_proposed_at = NULL, geo_proposed_by = NULL WHERE id = $1`,
      [storeId]
    );

    // sin validación de Admin, el Seller confirma y se aplica
    let out = await geo.setStoreLocation(db, storeId, { latitude: -34.60, longitude: -58.38, role: "seller", actor: "tienda1" });
    assert.equal(out.applied, true);
    assert.equal(out.store.geo_confirmed_role, "seller");
    assert.equal(Number(out.store.latitude), -34.60);

    // Admin valida: esa es la que manda
    out = await geo.setStoreLocation(db, storeId, { latitude: -34.61, longitude: -58.39, postal_code: "1704", role: "admin", actor: "admin1" });
    assert.equal(out.applied, true);
    assert.equal(out.store.geo_confirmed_role, "admin");
    assert.equal(out.store.postal_code_norm, "1704");

    // ahora el Seller no la pisa: queda como propuesta y la vigente no se mueve
    out = await geo.setStoreLocation(db, storeId, { latitude: -34.99, longitude: -58.99, role: "seller", actor: "tienda1" });
    assert.equal(out.applied, false);
    assert.equal(out.proposed, true);
    assert.equal(Number(out.store.latitude), -34.61, "la ubicación validada sigue intacta");
    assert.equal(Number(out.store.geo_proposed_latitude), -34.99);
    assert.equal(out.store.geo_proposed_by, "tienda1");

    // Admin la descarta: la propuesta se limpia
    let rev = await geo.reviewStoreLocation(db, storeId, { accept: false, actor: "admin1" });
    assert.equal(rev.accepted, false);
    assert.equal(rev.store.geo_proposed_latitude, null);
    assert.equal(Number(rev.store.latitude), -34.61);
    await assert.rejects(() => geo.reviewStoreLocation(db, storeId, { accept: true }), /no tiene una propuesta/);

    // o la acepta: pasa a ser la vigente, validada por administración
    await geo.setStoreLocation(db, storeId, { latitude: -34.70, longitude: -58.70, role: "seller", actor: "tienda1" });
    rev = await geo.reviewStoreLocation(db, storeId, { accept: true, actor: "admin1" });
    assert.equal(rev.accepted, true);
    assert.equal(Number(rev.store.latitude), -34.70);
    assert.equal(rev.store.geo_confirmed_role, "admin");
    assert.equal(rev.store.geo_proposed_latitude, null);
  })
);

test("la parada de retiro conserva la dirección con la que se armó el recorrido", { skip }, () =>
  tx(async (db) => {
    const storeId = (await db.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 1`)).rows[0].id;
    await db.query(
      `UPDATE public.store_data SET direccion = 'Mudanza 1', latitude = -34.60, longitude = -58.38,
              postal_code_norm = '1704', geo_confirmed_role = 'admin', geo_confirmed_at = NOW() WHERE id = $1`,
      [storeId]
    );
    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: "2026-09-10", created_by: "admin",
      stops: [{ type: "PICKUP", store_id: storeId }],
    });
    assert.equal(route.stops[0].store_address, "Mudanza 1");
    assert.equal(Number(route.stops[0].latitude_snapshot), -34.60);

    // la tienda se muda después de armado el recorrido
    await db.query(`UPDATE public.store_data SET direccion = 'Mudanza 2', latitude = -34.90 WHERE id = $1`, [storeId]);
    const despues = await svc.getRoute(db, route.id);
    assert.equal(despues.stops[0].store_address, "Mudanza 1", "el recorrido ya armado no cambia");
    assert.equal(Number(despues.stops[0].latitude_snapshot), -34.60);
  })
);
