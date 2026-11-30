// confirmed_postal_code: el CP que Lynx confirma operativamente, separado
// de deliveries.codigo_postal (el original tal cual llegó). Contra un
// Postgres REAL, cada prueba en una transacción que se deshace al final.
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

const geo = require("../current/delivery/geoService");
const shelves = require("../current/warehouse/shelfService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

async function deliveryCon(db, { codigoPostal, confirmedPostalCode = null, direccion = "Calle Falsa 123", opsStatus = "ENTERED", shelfId = null }) {
  const { rows } = await db.query(
    `INSERT INTO public.deliveries (method, origen, nombre_fantasia, nombre_destinatario, direccion, codigo_postal, confirmed_postal_code, tipo_envio)
     VALUES ('external','tienda','Tienda Prueba','Destinatario',$1,$2,$3,'otro') RETURNING id::int AS id`,
    [direccion, codigoPostal, confirmedPostalCode]
  );
  const id = rows[0].id;
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, updated_by, fecha_wynflex, ops_status, geo_status, shelf_id)
     VALUES ($1,'test',NOW(),$2,'pending',$3)`,
    [id, opsStatus, shelfId]
  );
  return id;
}

test("confirmed_postal_code NULL: se comporta exactamente como antes (postal_code_norm sale de codigo_postal)", { skip }, () =>
  tx(async (db) => {
    const id = await deliveryCon(db, { codigoPostal: "1704" });
    await geo.recompute(db, id, { source: "ml", actor: "test" });
    const row = (await db.query(`SELECT confirmed_postal_code, postal_code_norm FROM public.deliveries WHERE id = $1`, [id])).rows[0];
    assert.equal(row.confirmed_postal_code, null);
    assert.equal(row.postal_code_norm, "1704");
  })
);

test("confirmed_postal_code tiene prioridad sobre codigo_postal para postal_code_norm", { skip }, () =>
  tx(async (db) => {
    const id = await deliveryCon(db, { codigoPostal: "XXXXXXX", confirmedPostalCode: "9981" });
    await geo.recompute(db, id, { source: "ml", actor: "test" });
    const row = (await db.query(`SELECT codigo_postal, confirmed_postal_code, postal_code_norm FROM public.deliveries WHERE id = $1`, [id])).rows[0];
    assert.equal(row.codigo_postal, "XXXXXXX", "el original no se toca por tener un confirmado");
    assert.equal(row.confirmed_postal_code, "9981");
    assert.equal(row.postal_code_norm, "9981", "postal_code_norm usa el confirmado, no el ilegible");
  })
);

test("resolver geo con CP original ilegible + CP corregido: queda resuelto (el bug del 409 reportado)", { skip }, () =>
  tx(async (db) => {
    const id = await deliveryCon(db, { codigoPostal: "ILEGIBLE" });

    // Sin corregir el CP, colocar el pin no alcanza: sigue pendiente por CP.
    await assert.rejects(
      () => geo.resolveManually(db, id, { latitude: -34.6, longitude: -58.5, actor: "picker1" }),
      /Sigue pendiente por: postal/
    );

    // Con el CP corregido en la misma llamada, se resuelve del todo.
    const out = await geo.resolveManually(db, id, {
      latitude: -34.6, longitude: -58.5, confirmed_postal_code: "9982", actor: "picker1",
    });
    assert.equal(out.status, "resolved");

    const row = (await db.query(`SELECT codigo_postal, confirmed_postal_code, postal_code_norm FROM public.deliveries WHERE id = $1`, [id])).rows[0];
    assert.equal(row.codigo_postal, "ILEGIBLE", "el original sigue intacto");
    assert.equal(row.confirmed_postal_code, "9982");
    assert.equal(row.postal_code_norm, "9982");
  })
);

test("resolver geo sin corregir el CP sigue funcionando cuando el original ya es legible", { skip }, () =>
  tx(async (db) => {
    const id = await deliveryCon(db, { codigoPostal: "9983" });

    const out = await geo.resolveManually(db, id, { latitude: -34.6, longitude: -58.5, actor: "picker1" });
    assert.equal(out.status, "resolved");

    const row = (await db.query(`SELECT codigo_postal, confirmed_postal_code, postal_code_norm FROM public.deliveries WHERE id = $1`, [id])).rows[0];
    assert.equal(row.codigo_postal, "9983");
    assert.equal(row.confirmed_postal_code, null, "no se mandó corrección: no se crea una");
    assert.equal(row.postal_code_norm, "9983");
  })
);

test("shelfForPostalCode usa el CP operativo efectivo (confirmado), no el original ilegible", { skip }, () =>
  tx(async (db) => {
    const wid = await shelves.defaultWarehouseId(db);
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('9984') ON CONFLICT DO NOTHING`);
    const shelf = await shelves.createShelf(db, { code: "CPC-OK", name: "Le corresponde" });
    await shelves.replacePostalCodes(db, shelf.id, "9984");

    const id = await deliveryCon(db, { codigoPostal: "ILEGIBLE", confirmedPostalCode: "9984" });
    await geo.recompute(db, id, { source: "manual", actor: "test" });
    const row = (await db.query(`SELECT postal_code_norm FROM public.deliveries WHERE id = $1`, [id])).rows[0];

    const target = await shelves.shelfForPostalCode(db, wid, row.postal_code_norm);
    assert.equal(target.id, shelf.id, "usa el CP confirmado, no cae en Sin clasificar");
    assert.equal(target.unclassified, false);
  })
);

test("SHELVED en Sin clasificar por CP original ilegible: al confirmar el CP correcto, queda detectable como Fuera de lugar sin moverlo", { skip }, () =>
  tx(async (db) => {
    const wid = await shelves.defaultWarehouseId(db);
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('9985') ON CONFLICT DO NOTHING`);
    const correcta = await shelves.createShelf(db, { code: "CPC-DEST", name: "Le corresponde" });
    await shelves.replacePostalCodes(db, correcta.id, "9985");
    const sinClas = await shelves.unclassifiedShelf(db, wid);

    // Entra con CP ilegible: por eso hoy está en Sin clasificar.
    const id = await deliveryCon(db, {
      codigoPostal: "ILEGIBLE", opsStatus: "SHELVED", shelfId: sinClas.id,
    });

    const geoOut = await geo.resolveManually(db, id, {
      latitude: -34.6, longitude: -58.5, confirmed_postal_code: "9985", actor: "picker1",
    });
    assert.equal(geoOut.status, "resolved");

    const shelfOut = await shelves.reclassifyIfShelved(db, id);
    assert.equal(shelfOut.misplaced, true);
    assert.equal(shelfOut.current_shelf.id, sinClas.id, "sigue físicamente en Sin clasificar");
    assert.equal(shelfOut.expected_shelf.id, correcta.id);

    // no se movió nada
    const row = (await db.query(`SELECT shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
    assert.equal(row.shelf_id, sinClas.id);

    // y ya es detectable en la bandeja de Fuera de lugar, sin ningún paso extra
    const bandeja = await shelves.misplacedTray(db, wid);
    assert.ok(bandeja.some((d) => d.id === id));
  })
);
