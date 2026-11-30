// Fase 2: relación geo -> estantería contra un Postgres REAL. Resolver una
// ubicación NUNCA mueve un paquete de estantería solo: si ya está SHELVED,
// se informa si quedó "fuera de lugar" (misplacedTray ya lo detecta sin
// tocar nada más). Cada prueba corre en una transacción que se deshace al
// final.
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

const shelves = require("../current/warehouse/shelfService");
const geo = require("../current/delivery/geoService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

// Un envío propio de la prueba, con dirección y CP legibles (para que
// resolveManually pueda dejarlo resuelto con solo lat/lng), en el estado que
// pida el caso. postalCode ya debe estar en el catálogo y mapeado si hace
// falta un shelf, eso lo arma cada prueba con replacePostalCodes.
async function deliveryCon(db, { postalCode, opsStatus, shelfId = null }) {
  const { rows } = await db.query(
    `INSERT INTO public.deliveries (method, origen, nombre_fantasia, nombre_destinatario, direccion, codigo_postal, postal_code_norm, tipo_envio)
     VALUES ('external','tienda','Tienda Prueba','Destinatario','Calle Falsa 123', $1, $2, 'otro') RETURNING id::int AS id`,
    [postalCode, postalCode]
  );
  const id = rows[0].id;
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, updated_by, fecha_wynflex, ops_status, geo_status, shelf_id)
     VALUES ($1,'test',NOW(),$2,'pending',$3)`,
    [id, opsStatus, shelfId]
  );
  return id;
}

test("no SHELVED: reclassifyIfShelved no toca nada y avisa que no hay estantería que revisar", { skip }, () =>
  tx(async (db) => {
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('9970') ON CONFLICT DO NOTHING`);
    const id = await deliveryCon(db, { postalCode: "9970", opsStatus: "ENTERED" });

    const out = await shelves.reclassifyIfShelved(db, id);
    assert.equal(out.shelved, false);
    assert.equal(out.misplaced, false);

    const row = (await db.query(`SELECT shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
    assert.equal(row.shelf_id, null, "sigue sin estantería: no se le asignó una");
  })
);

test("SHELVED en la estantería correcta: no cambia nada", { skip }, () =>
  tx(async (db) => {
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('9971') ON CONFLICT DO NOTHING`);
    const correcta = await shelves.createShelf(db, { code: "RC-OK", name: "La que corresponde" });
    await shelves.replacePostalCodes(db, correcta.id, "9971");
    const id = await deliveryCon(db, { postalCode: "9971", opsStatus: "SHELVED", shelfId: correcta.id });

    const out = await shelves.reclassifyIfShelved(db, id);
    assert.equal(out.shelved, true);
    assert.equal(out.misplaced, false);
    assert.equal(out.current_shelf.code, "RC-OK");
    assert.equal(out.expected_shelf.code, "RC-OK");

    const row = (await db.query(`SELECT shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
    assert.equal(row.shelf_id, correcta.id, "el shelf_id no se tocó");
  })
);

test("SHELVED en una estantería distinta a la esperada: NO se mueve, y queda detectable como fuera de lugar", { skip }, () =>
  tx(async (db) => {
    const wid = await shelves.defaultWarehouseId(db);
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('9972') ON CONFLICT DO NOTHING`);
    const correcta = await shelves.createShelf(db, { code: "RC-DEST", name: "Le corresponde" });
    const actual = await shelves.createShelf(db, { code: "RC-ACTUAL", name: "Donde está apoyado" });
    await shelves.replacePostalCodes(db, correcta.id, "9972");
    const id = await deliveryCon(db, { postalCode: "9972", opsStatus: "SHELVED", shelfId: actual.id });

    const out = await shelves.reclassifyIfShelved(db, id);
    assert.equal(out.shelved, true);
    assert.equal(out.misplaced, true);
    assert.equal(out.current_shelf.code, "RC-ACTUAL");
    assert.equal(out.expected_shelf.code, "RC-DEST");

    // no se movió nada
    const row = (await db.query(`SELECT shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
    assert.equal(row.shelf_id, actual.id, "el paquete sigue físicamente donde estaba");

    // y misplacedTray ya lo detecta solo, sin ningún cambio adicional
    const bandeja = await shelves.misplacedTray(db, wid);
    const fila = bandeja.find((d) => d.id === id);
    assert.ok(fila, "aparece en Fuera de lugar");
    assert.equal(fila.shelf_code, "RC-ACTUAL");
    assert.equal(fila.expected_shelf_code, "RC-DEST");
  })
);

test("resolución manual: sigue persistiendo geo_status/geo_source/geo_resolved_at/geo_resolved_by, identificado como manual", { skip }, () =>
  tx(async (db) => {
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('9973') ON CONFLICT DO NOTHING`);
    const id = await deliveryCon(db, { postalCode: "9973", opsStatus: "ENTERED" });

    const out = await geo.resolveManually(db, id, { latitude: -34.65, longitude: -58.62, actor: "picker1" });
    assert.equal(out.status, "resolved");

    const fila = (await db.query(
      `SELECT geo_status, geo_source, geo_resolved_at, geo_resolved_by FROM public.delivery_status WHERE delivery_id = $1`, [id]
    )).rows[0];
    assert.equal(fila.geo_status, "resolved");
    assert.equal(fila.geo_source, "manual");
    assert.equal(fila.geo_resolved_by, "picker1");
    assert.ok(fila.geo_resolved_at, "quedó la fecha de resolución");

    const cp = (await db.query(`SELECT codigo_postal FROM public.deliveries WHERE id = $1`, [id])).rows[0];
    assert.equal(cp.codigo_postal, "9973", "el codigo_postal original no se tocó: no se mandó postal_code");
  })
);

test("resolución manual + reclassify combinados: confirmar geo de un SHELVED distinto lo deja fuera de lugar sin moverlo", { skip }, () =>
  tx(async (db) => {
    const wid = await shelves.defaultWarehouseId(db);
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('9974') ON CONFLICT DO NOTHING`);
    const correcta = await shelves.createShelf(db, { code: "RC-CMB-DEST", name: "Le corresponde" });
    const actual = await shelves.createShelf(db, { code: "RC-CMB-ACT", name: "Donde está" });
    await shelves.replacePostalCodes(db, correcta.id, "9974");
    const id = await deliveryCon(db, { postalCode: "9974", opsStatus: "SHELVED", shelfId: actual.id });

    // simula exactamente lo que hace el endpoint PUT /:id/geo
    const geoOut = await geo.resolveManually(db, id, { latitude: -34.6, longitude: -58.5, actor: "picker1" });
    assert.equal(geoOut.status, "resolved");
    const shelfOut = await shelves.reclassifyIfShelved(db, id);
    assert.equal(shelfOut.misplaced, true);

    const row = (await db.query(`SELECT shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
    assert.equal(row.shelf_id, actual.id, "confirmar la ubicación no movió el paquete de estantería");

    const bandeja = await shelves.misplacedTray(db, wid);
    assert.ok(bandeja.some((d) => d.id === id), "queda visible en Fuera de lugar para que un operario lo mueva");
  })
);
