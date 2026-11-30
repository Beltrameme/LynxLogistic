// Estanterías contra un Postgres REAL (el del ambiente de prueba, con la
// migración aplicada). Cada prueba corre dentro de una transacción que se
// deshace al final: la base queda como estaba.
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

const svc = require("../current/warehouse/shelfService");
const routes = require("../current/routes/routeService");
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

// Deja el catálogo con los CP que la prueba va a mapear.
async function catalogo(db, ...codes) {
  for (const c of codes) {
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ($1) ON CONFLICT DO NOTHING`, [c]);
  }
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

test("«Sin clasificar» existe en el depósito, no se renombra, no se desactiva y no se borra", { skip }, () =>
  tx(async (db) => {
    const wid = await svc.defaultWarehouseId(db);
    const sin = await svc.unclassifiedShelf(db, wid);
    assert.equal(sin.name, "Sin clasificar");

    await assert.rejects(() => svc.updateShelf(db, sin.id, { active: false }), /no se puede desactivar/);
    await assert.rejects(() => svc.updateShelf(db, sin.id, { name: "Otra cosa" }), /no se puede desactivar/);
    await assert.rejects(() => svc.deleteShelf(db, sin.id), /no se borra/);
    await assert.rejects(() => svc.replacePostalCodes(db, sin.id, "1704"), /no lleva mapa/);
  })
);

test("un CP va a una sola estantería por depósito: mapearlo en otra lo mueve, y se avisa", { skip }, () =>
  tx(async (db) => {
    const wid = await svc.defaultWarehouseId(db);
    await catalogo(db, "1704", "1706", "1708");
    await desmapear(db, "1704", "1706", "1708", "9997");
    const norte = await svc.createShelf(db, { code: "norte 2", name: "Norte 2" });
    const sur = await svc.createShelf(db, { code: "SUR-1", name: "Sur 1" });
    assert.equal(norte.code, "NORTE-2");

    let out = await svc.replacePostalCodes(db, norte.id, "1704 1706 XXXX");
    assert.deepEqual(out.codes, ["1704", "1706"]);
    assert.deepEqual(out.invalid, ["XXXX"], "lo que no se pudo leer se informa, no se traga");
    assert.deepEqual(out.moved, []);
    assert.deepEqual(await svc.postalCodesOf(db, norte.id), ["1704", "1706"]);

    // el mismo CP en otra estantería: se lo saca a la primera y se avisa
    out = await svc.replacePostalCodes(db, sur.id, ["1706", "1708"]);
    assert.deepEqual(out.moved, [{ postal_code: "1706", from: "NORTE-2" }]);
    assert.deepEqual(await svc.postalCodesOf(db, norte.id), ["1704"], "1706 ya no está en Norte");
    assert.deepEqual(await svc.postalCodesOf(db, sur.id), ["1706", "1708"]);

    // un CP que no está en el catálogo no entra por accidente
    await assert.rejects(() => svc.replacePostalCodes(db, norte.id, "1704 9997"), /no están en el catálogo/);
    out = await svc.replacePostalCodes(db, norte.id, "1704 9997", { addMissing: true });
    assert.deepEqual(out.unknown, ["9997"]);
    assert.deepEqual(await svc.postalCodesOf(db, norte.id), ["1704", "9997"]);
  })
);

test("sorteo: por CP normalizado, y lo que no mapea cae en «Sin clasificar»", { skip }, () =>
  tx(async (db) => {
    const wid = await svc.defaultWarehouseId(db);
    await catalogo(db, "1704");
    await desmapear(db, "1704", "1799");   // 1799 tiene que quedar sin mapear
    const norte = await svc.createShelf(db, { code: "NORTE-3", name: "Norte 3" });
    await svc.replacePostalCodes(db, norte.id, "1704");

    let shelf = await svc.shelfForPostalCode(db, wid, "1704");
    assert.equal(shelf.code, "NORTE-3");
    assert.equal(shelf.unclassified, false);

    shelf = await svc.shelfForPostalCode(db, wid, "1799");
    assert.equal(shelf.unclassified, true, "un CP sin mapear tiene lugar físico igual");
    shelf = await svc.shelfForPostalCode(db, wid, null);
    assert.equal(shelf.unclassified, true, "y uno ilegible también");

    // una estantería desactivada deja de recibir: lo suyo cae en Sin clasificar
    await svc.updateShelf(db, norte.id, { active: false });
    shelf = await svc.shelfForPostalCode(db, wid, "1704");
    assert.equal(shelf.unclassified, true);
  })
);

test("cambiar el mapa no mueve lo ya estanteado: informa cuántos quedaron descolocados", { skip }, () =>
  tx(async (db) => {
    // Un CP que no usa ningún otro envío: si se usara uno del conurbano, el
    // «cuántos quedaron descolocados» contaría también los bultos del ambiente.
    await catalogo(db, "9996");
    await desmapear(db, "9996");
    const norte = await svc.createShelf(db, { code: "NORTE-4", name: "Norte 4" });
    const sur = await svc.createShelf(db, { code: "SUR-4", name: "Sur 4" });
    await svc.replacePostalCodes(db, norte.id, "9996");

    // un envío con CP 1704, estanteado en Norte
    const { rows } = await db.query(
      `SELECT d.id::int AS id FROM public.deliveries d
         JOIN public.delivery_status ds ON ds.delivery_id = d.id
        WHERE ds.ops_status = 'ENTERED' ORDER BY d.id DESC LIMIT 1`
    );
    const deliveryId = rows[0].id;
    await db.query(`UPDATE public.deliveries SET postal_code_norm = '9996' WHERE id = $1`, [deliveryId]);
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [deliveryId, norte.id]);

    const contenido = await svc.shelfContents(db, norte.id);
    assert.ok(contenido.some((d) => d.id === deliveryId));

    // el CP pasa a Sur: el bulto sigue físicamente en Norte y hay que ir a buscarlo
    const out = await svc.replacePostalCodes(db, sur.id, "9996");
    assert.equal(out.affected, 1, "avisa cuántos paquetes quedaron en la estantería vieja");
    const sigue = await svc.shelfContents(db, norte.id);
    assert.ok(sigue.some((d) => d.id === deliveryId), "nada se mueve solo");

    // y no se puede borrar una estantería con paquetes adentro
    await assert.rejects(() => svc.deleteShelf(db, norte.id), /Todavía hay 1 paquete/);
  })
);

test("armar el reparto desde una estantería: attachable filtra por lo que está ahí", { skip }, () =>
  tx(async (db) => {
    const shelf = await svc.createShelf(db, { code: "NORTE-5", name: "Norte 5" });
    const { rows } = await db.query(
      `SELECT d.id::int AS id FROM public.deliveries d
         JOIN public.delivery_status ds ON ds.delivery_id = d.id
        WHERE ds.ops_status = 'ENTERED' ORDER BY d.id DESC LIMIT 2`
    );
    const [a, b] = rows.map((r) => r.id);
    for (const idd of [a, b]) await ops.transition(db, idd, "ARRIVED_WAREHOUSE", { source: "scanner" });
    await ops.transition(db, a, "SHELVED", { source: "scanner" });
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [a, shelf.id]);

    const enLaEstanteria = await routes.attachableDeliveries(db, "DELIVERY", { shelfId: shelf.id });
    assert.deepEqual(enLaEstanteria.map((d) => d.id), [a]);
    assert.equal(enLaEstanteria[0].shelf_code, "NORTE-5");

    // Sin filtro la lista ordena por código postal y corta en 1000 filas: con el
    // ambiente lleno, `b` quedaba afuera por volumen. Se le pone un CP que
    // ordena primero para que la prueba mida la regla y no el tamaño de la base.
    await db.query(`UPDATE public.deliveries SET postal_code_norm = '0001' WHERE id = $1`, [b]);
    const todos = await routes.attachableDeliveries(db, "DELIVERY", { limit: 1000 });
    assert.ok(todos.some((d) => d.id === b), "sin filtro entra también lo que no está estanteado");
  })
);

test("la etiqueta sale con el código, el QR y su token", { skip }, () =>
  tx(async (db) => {
    const shelf = await svc.createShelf(db, { code: "NORTE-6", name: "Norte 6" });
    const label = await svc.shelfLabel(db, shelf.id);
    assert.equal(label.code, "NORTE-6");
    assert.equal(label.qr_payload, "LYNX:SHELF:" + shelf.qr_token);
    assert.equal(svc.parseShelfQr(label.qr_payload), shelf.qr_token);
    assert.match(label.svg, /NORTE-6/);

    // dos estanterías nunca comparten QR
    const otra = await svc.createShelf(db, { code: "NORTE-7", name: "Norte 7" });
    assert.notEqual(otra.qr_token, shelf.qr_token);
  })
);
