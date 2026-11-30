// La bandeja «estanteado fuera de lugar» contra un Postgres REAL. Cada prueba
// corre en una transacción que se deshace al final.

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

const svc = require("../current/warehouse/shelfService");
const recv = require("../current/warehouse/receiveService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

// Las pruebas se paran sobre lo que ellas crean: un CP propio, desmapeado, y un
// bulto propio. Nada del estado previo de la base cuenta.
async function preparar(db) {
  await db.query(`INSERT INTO public.postal_codes (code) VALUES ('9995') ON CONFLICT DO NOTHING`);
  await db.query(`DELETE FROM public.warehouse_shelf_postal_codes WHERE postal_code = '9995'`);
  const { rows } = await db.query(
    `INSERT INTO public.deliveries (method, origen, nombre_fantasia, nombre_destinatario, direccion, codigo_postal, postal_code_norm, tipo_envio)
     VALUES ('external','tienda','Tienda Prueba','Destinatario','Calle 1','9995','9995','otro') RETURNING id::int AS id`
  );
  const id = rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, updated_by, fecha_wynflex, ops_status, geo_status) VALUES ($1,'test',NOW(),'SHELVED','resolved')`, [id]);
  return id;
}

test("un bulto apoyado en la estantería equivocada aparece en la bandeja, con la que le toca", { skip }, () =>
  tx(async (db) => {
    const wid = await svc.defaultWarehouseId(db);
    const id = await preparar(db);
    const bien = await svc.createShelf(db, { code: "MP-BIEN", name: "La que le toca" });
    const mal = await svc.createShelf(db, { code: "MP-MAL", name: "Donde lo apoyaron" });
    await svc.replacePostalCodes(db, bien.id, "9995");

    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [id, mal.id]);

    const bandeja = await svc.misplacedTray(db, wid);
    const fila = bandeja.find((d) => d.id === id);
    assert.ok(fila, "está en la bandeja");
    assert.equal(fila.shelf_code, "MP-MAL");
    assert.equal(fila.expected_shelf_code, "MP-BIEN");
    assert.equal(fila.expected_unclassified, false);

    // se mueve a donde le toca y desaparece
    await recv.moveToShelf(db, id, { shelfId: bien.id, actor: "picker1" });
    assert.ok(!(await svc.misplacedTray(db, wid)).some((d) => d.id === id), "ya no está fuera de lugar");
  })
);

test("si el CP se remapea después de estantear, el bulto queda fuera de lugar sin que nadie lo toque", { skip }, () =>
  tx(async (db) => {
    const wid = await svc.defaultWarehouseId(db);
    const id = await preparar(db);
    const a = await svc.createShelf(db, { code: "MP-A", name: "A" });
    const b = await svc.createShelf(db, { code: "MP-B", name: "B" });
    await svc.replacePostalCodes(db, a.id, "9995");
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [id, a.id]);
    assert.ok(!(await svc.misplacedTray(db, wid)).some((d) => d.id === id), "bien estanteado, no aparece");

    // el mapa cambia: 9995 pasa a B
    await svc.replacePostalCodes(db, b.id, "9995");
    const fila = (await svc.misplacedTray(db, wid)).find((d) => d.id === id);
    assert.ok(fila, "ahora sí está fuera de lugar");
    assert.equal(fila.shelf_code, "MP-A");
    assert.equal(fila.expected_shelf_code, "MP-B");
  })
);

test("un bulto en una zona cuyo CP ya no mapea a nada tiene que ir a «Sin clasificar»", { skip }, () =>
  tx(async (db) => {
    const wid = await svc.defaultWarehouseId(db);
    const id = await preparar(db);
    const zona = await svc.createShelf(db, { code: "MP-Z", name: "Zona" });
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [id, zona.id]);
    const fila = (await svc.misplacedTray(db, wid)).find((d) => d.id === id);
    assert.ok(fila);
    assert.equal(fila.expected_unclassified, true);
    assert.equal(fila.expected_shelf_code, "SIN-CLAS");
  })
);

test("lo que ya salió a la calle no es «fuera de lugar»", { skip }, () =>
  tx(async (db) => {
    const wid = await svc.defaultWarehouseId(db);
    const id = await preparar(db);
    const zona = await svc.createShelf(db, { code: "MP-C", name: "C" });
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, ops_status = 'OUT_FOR_DELIVERY' WHERE delivery_id = $1`, [id, zona.id]);
    assert.ok(!(await svc.misplacedTray(db, wid)).some((d) => d.id === id));
  })
);
