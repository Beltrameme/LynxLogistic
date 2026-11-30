// Polígonos de zona contra un Postgres REAL: el sorteo del bulto (polígono
// sobre CP, CP sin coordenadas, «Sin clasificar» si no cae en nada), la
// bandeja «Fuera de lugar» y el rechazo de polígonos que se pisan dentro de
// un depósito. Cada prueba corre en una transacción que se deshace al final.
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

const zones = require("../current/zones/zoneService");
const shelves = require("../current/warehouse/shelfService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

let seq = 0;
const uniq = () => `${Date.now().toString(36).slice(-4)}${(seq++).toString(36)}`.toUpperCase();
const rect = (lat0, lng0, lat1, lng1) => [[lat0, lng0], [lat0, lng1], [lat1, lng1], [lat1, lng0]];

// Bariloche, más o menos: dos barrios pegados por un lado y un CP de prueba.
const OESTE = rect(-41.15, -71.35, -41.10, -71.30);
const ESTE = rect(-41.15, -71.30, -41.10, -71.25);
const EN_OESTE = { lat: -41.12, lng: -71.32 };
const EN_ESTE = { lat: -41.12, lng: -71.27 };
const AFUERA = { lat: -41.50, lng: -71.32 };
const CP = "9971";

async function prepare(db) {
  await db.query(`INSERT INTO public.postal_codes (code) VALUES ($1) ON CONFLICT DO NOTHING`, [CP]);
  await db.query(`DELETE FROM public.warehouse_shelf_postal_codes WHERE postal_code = $1`, [CP]);
  // que ningún polígono previo de la base se meta en la prueba
  await db.query(`DELETE FROM public.zone_polygons`);
  const wid = await shelves.defaultWarehouseId(db);
  const A = await shelves.createShelf(db, { warehouse_id: wid, code: `PA${uniq()}`, name: "Polígono A", sort_order: 1 });
  const B = await shelves.createShelf(db, { warehouse_id: wid, code: `PB${uniq()}`, name: "Polígono B", sort_order: 2 });
  const C = await shelves.createShelf(db, { warehouse_id: wid, code: `PC${uniq()}`, name: "Por CP", sort_order: 3 });
  await shelves.replacePostalCodes(db, C.id, CP);
  return { wid, A, B, C };
}

// Lo rechazado se escribe y después se valida, como en la ruta, que deshace
// la transacción entera: acá se deshace hasta un savepoint.
async function rejectsHere(db, fn, check) {
  await db.query("SAVEPOINT rechazo");
  await assert.rejects(fn, check);
  await db.query("ROLLBACK TO SAVEPOINT rechazo");
}

async function deliveryAt(db, { point = null, shelfId, opsStatus = "SHELVED" }) {
  const { rows } = await db.query(
    `INSERT INTO public.deliveries (method, origen, nombre_fantasia, nombre_destinatario, direccion, codigo_postal, postal_code_norm, tipo_envio,
                                    delivery_latitude, delivery_longitude)
     VALUES ('external','tienda','Tienda Prueba','Destinatario','Calle Falsa 123', $1, $2, 'otro', $3, $4) RETURNING id::int AS id`,
    [CP, CP, point?.lat ?? null, point?.lng ?? null]
  );
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, updated_by, fecha_wynflex, ops_status, geo_status, shelf_id, shelved_at)
     VALUES ($1,'test',NOW(),$2,'resolved',$3, NOW())`,
    [rows[0].id, opsStatus, shelfId]
  );
  return rows[0].id;
}

test("zona con polígonos: alta, lectura, edición y validación de lo que llega", { skip }, () =>
  tx(async (db) => {
    await prepare(db);
    const r = await zones.createZone(db, { name: `Oeste ${uniq()}`, codes: "", polygons: [OESTE] });
    assert.deepEqual(r.zone.polygons, [OESTE]);
    assert.deepEqual(r.zone.codes, []);
    const listed = (await zones.listZones(db)).find((z) => z.id === r.zone.id);
    assert.equal(listed.polygons_count, 1);

    const u = await zones.updateZone(db, r.zone.id, { polygons: [OESTE, rect(-41.2, -71.35, -41.16, -71.30)] });
    assert.equal(u.zone.polygons.length, 2);
    const keep = await zones.updateZone(db, r.zone.id, { name: `Oeste bis ${uniq()}` });
    assert.equal(keep.zone.polygons.length, 2, "sin polygons en el cuerpo no se tocan");
    await rejectsHere(db, () => zones.updateZone(db, r.zone.id, { polygons: [[[0, 0], [1, 1]]] }), (e) => e instanceof zones.ZoneError && /al menos 3/.test(e.message));
    await rejectsHere(db, () => zones.createZone(db, { name: `Mala ${uniq()}`, polygons: "x" }), /lista de polígonos/);
    const cleared = await zones.updateZone(db, r.zone.id, { polygons: [] });
    assert.deepEqual(cleared.zone.polygons, []);
  })
);

test("sorteo: el polígono gana al CP; sin coordenadas decide el CP; fuera de todo y sin CP, Sin clasificar", { skip }, () =>
  tx(async (db) => {
    const f = await prepare(db);
    const Z = (await zones.createZone(db, { name: `Oeste ${uniq()}`, polygons: [OESTE] })).zone;
    await zones.setShelfZones(db, f.A.id, [Z.id]);

    const byPolygon = await shelves.shelfForDelivery(db, f.wid, { postalCodeNorm: CP, ...EN_OESTE });
    assert.equal(byPolygon.id, f.A.id);
    assert.equal(byPolygon.matched_by, "polygon");

    const textCoords = await shelves.shelfForDelivery(db, f.wid, { postalCodeNorm: CP, lat: String(EN_OESTE.lat), lng: String(EN_OESTE.lng) });
    assert.equal(textCoords.id, f.A.id, "las coordenadas pueden venir como texto (numeric)");

    const noCoords = await shelves.shelfForDelivery(db, f.wid, { postalCodeNorm: CP });
    assert.equal(noCoords.id, f.C.id);
    assert.equal(noCoords.matched_by, "postal_code");

    const outside = await shelves.shelfForDelivery(db, f.wid, { postalCodeNorm: CP, ...AFUERA });
    assert.equal(outside.id, f.C.id, "fuera del polígono vuelve al CP");

    const nothing = await shelves.shelfForDelivery(db, f.wid, { postalCodeNorm: null, ...AFUERA });
    assert.equal(nothing.unclassified, true);
    assert.equal(nothing.matched_by, null);

    // una estantería desactivada no recibe por polígono
    await shelves.updateShelf(db, f.A.id, { active: false });
    const inactive = await shelves.shelfForDelivery(db, f.wid, { postalCodeNorm: CP, ...EN_OESTE });
    assert.equal(inactive.id, f.C.id);
  })
);

test("superposición: dentro de un depósito se rechaza; pegados por el borde, misma estantería u otro depósito, se permite", { skip }, () =>
  tx(async (db) => {
    const f = await prepare(db);
    const O = (await zones.createZone(db, { name: `Oeste ${uniq()}`, polygons: [OESTE] })).zone;
    const E = (await zones.createZone(db, { name: `Este ${uniq()}`, polygons: [ESTE] })).zone;
    await zones.setShelfZones(db, f.A.id, [O.id]);
    await zones.setShelfZones(db, f.B.id, [E.id]);
    assert.equal((await shelves.shelfForDelivery(db, f.wid, EN_ESTE)).id, f.B.id);

    // agrandar Este hasta meterse en Oeste: se rechaza y no se guarda nada
    const grande = rect(-41.15, -71.33, -41.10, -71.25);
    await rejectsHere(
      db,
      () => zones.updateZone(db, E.id, { polygons: [grande] }),
      (e) => e.statusCode === 409 && e.overlaps?.length === 1 && /cada punto va a una sola estantería/.test(e.message)
    );

    // vincular una zona que pisa a otra estantería del depósito: también
    const Pisa = (await zones.createZone(db, { name: `Pisa ${uniq()}`, polygons: [grande] })).zone;
    await rejectsHere(db, () => zones.setShelfZones(db, f.C.id, [Pisa.id]), (e) => e.statusCode === 409 && e.overlaps?.length >= 1);
    assert.deepEqual((await zones.getZone(db, E.id)).polygons, [ESTE], "el rechazo no dejó nada escrito");

    // en la MISMA estantería dos zonas que se pisan no molestan
    const SubEste = (await zones.createZone(db, { name: `SubEste ${uniq()}`, polygons: [rect(-41.14, -71.29, -41.11, -71.26)] })).zone;
    await zones.setShelfZones(db, f.B.id, [E.id, SubEste.id]);

    // otro depósito (un Dropoff) puede tener su polígono encima del central
    const w2 = (await db.query(`INSERT INTO public.warehouses (name) VALUES ($1) RETURNING id::int AS id`, [`Dropoff ${uniq()}`])).rows[0].id;
    const D = await shelves.createShelf(db, { warehouse_id: w2, code: `PD${uniq()}`, name: "Reparto propio" });
    await zones.setShelfZones(db, D.id, [O.id]);
    assert.equal((await shelves.shelfForDelivery(db, w2, EN_OESTE)).id, D.id);
    assert.equal((await shelves.shelfForDelivery(db, f.wid, EN_OESTE)).id, f.A.id);
  })
);

test("Sin clasificar no lleva polígonos (ni al vincular ni al dibujar después)", { skip }, () =>
  tx(async (db) => {
    const f = await prepare(db);
    const sin = await shelves.unclassifiedShelf(db, f.wid);
    const Z = (await zones.createZone(db, { name: `Oeste ${uniq()}`, polygons: [OESTE] })).zone;
    await rejectsHere(db, () => zones.setShelfZones(db, sin.id, [Z.id]), (e) => e.statusCode === 409 && /no lleva polígonos/.test(e.message));

    // una zona vacía sí se puede vincular, pero después no se le dibuja nada
    const vacia = (await zones.createZone(db, { name: `Vacía ${uniq()}` })).zone;
    await zones.setShelfZones(db, sin.id, [vacia.id]);
    await rejectsHere(db, () => zones.updateZone(db, vacia.id, { polygons: [OESTE] }), (e) => e.statusCode === 409 && /Sin clasificar/.test(e.message));
  })
);

test("Fuera de lugar y reclasificación usan la misma regla que el escáner", { skip }, () =>
  tx(async (db) => {
    const f = await prepare(db);
    const Z = (await zones.createZone(db, { name: `Oeste ${uniq()}`, polygons: [OESTE] })).zone;
    await zones.setShelfZones(db, f.A.id, [Z.id]);

    const enCPconPunto = await deliveryAt(db, { point: EN_OESTE, shelfId: f.C.id }); // le toca A por polígono
    const bienPorPoligono = await deliveryAt(db, { point: EN_OESTE, shelfId: f.A.id });
    const sinPunto = await deliveryAt(db, { point: null, shelfId: f.C.id });         // le toca C por CP
    const sinPuntoEnA = await deliveryAt(db, { point: null, shelfId: f.A.id });      // le toca C

    const tray = await shelves.misplacedTray(db, f.wid, { limit: 1000 });
    const byId = new Map(tray.map((r) => [r.id, r]));
    assert.equal(byId.get(enCPconPunto)?.expected_shelf_id, f.A.id);
    assert.equal(byId.get(enCPconPunto)?.expected_unclassified, false);
    assert.equal(byId.has(bienPorPoligono), false);
    assert.equal(byId.has(sinPunto), false);
    assert.equal(byId.get(sinPuntoEnA)?.expected_shelf_id, f.C.id);
    assert.equal("lat" in tray[0], false, "la bandeja no cambia de forma");

    const r = await shelves.reclassifyIfShelved(db, enCPconPunto);
    assert.equal(r.misplaced, true);
    assert.equal(r.expected_shelf.id, f.A.id);
    assert.equal((await shelves.reclassifyIfShelved(db, bienPorPoligono)).misplaced, false);
  })
);

// Esta prueba commitea de verdad (necesita dos transacciones reales) y limpia
// lo suyo al final. Lejos de todo: no se cruza con polígonos de la base.
test("dos admins guardando a la vez no dejan polígonos superpuestos (el segundo espera y choca)", { skip }, async () => {
  const LEJOS = rect(-54.90, -67.70, -54.85, -67.60);
  const made = { shelves: [], zones: [] };
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    const wid = await shelves.defaultWarehouseId(a);
    const S1 = await shelves.createShelf(a, { warehouse_id: wid, code: `LA${uniq()}`, name: "Lock A", sort_order: 90 });
    const S2 = await shelves.createShelf(a, { warehouse_id: wid, code: `LB${uniq()}`, name: "Lock B", sort_order: 91 });
    made.shelves.push(S1.id, S2.id);
    const X = (await zones.createZone(a, { name: `Lock X ${uniq()}` })).zone;
    const Y = (await zones.createZone(a, { name: `Lock Y ${uniq()}` })).zone;
    made.zones.push(X.id, Y.id);
    await zones.setShelfZones(a, S1.id, [X.id]);
    await zones.setShelfZones(a, S2.id, [Y.id]);

    await a.query("BEGIN");
    await zones.updateZone(a, X.id, { polygons: [LEJOS] });          // ya chequeó y tiene el lock
    await b.query("BEGIN");
    const second = zones.updateZone(b, Y.id, { polygons: [LEJOS] }).then(() => "pasó", (e) => e);
    await new Promise((r) => setTimeout(r, 300));
    await a.query("COMMIT");
    const res = await second;
    await b.query("ROLLBACK");
    assert.ok(res instanceof Error && res.statusCode === 409, `el segundo tenía que chocar, vino: ${res}`);
  } finally {
    try { await a.query("ROLLBACK"); } catch {}
    try { await b.query("ROLLBACK"); } catch {}
    if (made.shelves.length) await a.query(`DELETE FROM public.warehouse_shelves WHERE id = ANY($1::int[])`, [made.shelves]);
    if (made.zones.length) await a.query(`DELETE FROM public.zones WHERE id = ANY($1::int[])`, [made.zones]);
    a.release();
    b.release();
  }
});
