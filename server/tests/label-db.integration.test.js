// La etiqueta propia contra un Postgres REAL. Cada prueba corre en una
// transacción que se deshace al final: la base queda como estaba.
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

const labels = require("../current/delivery/labelService");
const recv = require("../current/warehouse/receiveService");
const shelves = require("../current/warehouse/shelfService");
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

// Un bulto como el que entra por la puerta de las tiendas: SIN tracking (ese
// número es de Mercado Libre) y con el CP ya normalizado.
async function bultoDeTienda(db, { cp = "1704", direccion = "Calle 1" } = {}) {
  const { rows } = await db.query(
    `INSERT INTO public.deliveries
       (method, origen, nombre_fantasia, nombre_destinatario, direccion, codigo_postal,
        postal_code_norm, delivery_latitude, delivery_longitude, tipo_envio)
     VALUES ('external','tienda','Tienda Uno','Ana Pérez',$1,$2::varchar,$2::char(4),-34.6,-58.4,'otro')
     RETURNING id::int AS id`,
    [direccion, cp]
  );
  const id = rows[0].id;
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, updated_by, fecha_wynflex, geo_status, geo_source)
     VALUES ($1,'store:1',NOW(),'resolved','store')`, [id]
  );
  return id;
}

test("el código se genera una vez y reimprimir devuelve el mismo", { skip }, () =>
  tx(async (db) => {
    const id = await bultoDeTienda(db);
    const primera = await labels.ensureCode(db, id);
    assert.match(primera, /^LP\d{9}$/);

    const segunda = await labels.ensureCode(db, id);
    assert.equal(segunda, primera, "reimprimir no puede darle una segunda identidad al bulto");

    const label = await labels.labelFor(db, id);
    assert.equal(label.code, primera);
    assert.equal(label.qr_payload, "LYNX:PKG:" + primera);
    assert.ok(label.svg.includes(primera));
  })
);

test("dos bultos nunca comparten código", { skip }, () =>
  tx(async (db) => {
    const a = await labels.ensureCode(db, await bultoDeTienda(db));
    const b = await labels.ensureCode(db, await bultoDeTienda(db));
    assert.notEqual(a, b);
  })
);

test("se busca por el código; uno mal tipeado no encuentra nada", { skip }, () =>
  tx(async (db) => {
    const id = await bultoDeTienda(db);
    const code = await labels.ensureCode(db, id);

    assert.equal((await labels.findByCode(db, code)).id, id);
    assert.equal((await labels.findByCode(db, labels.qrPayload(code))).id, id, "también desde el QR entero");

    const malo = code.slice(0, -1) + String((Number(code.slice(-1)) + 1) % 10);
    assert.equal(await labels.findByCode(db, malo), null, "el verificador lo corta antes de tocar la base");
  })
);

test("un bulto sin tracking entra a la planta por su etiqueta propia", { skip }, () =>
  tx(async (db) => {
    await db.query(`INSERT INTO public.postal_codes (code) VALUES ('1704') ON CONFLICT DO NOTHING`);
    const norte = await shelves.createShelf(db, { code: "LBL-N", name: "Norte etiquetas" });
    await shelves.replacePostalCodes(db, norte.id, "1704");

    const id = await bultoDeTienda(db, { cp: "1704" });
    const code = await labels.ensureCode(db, id);
    const encontrado = await labels.findByCode(db, labels.qrPayload(code));

    const r = await recv.receive(db, { deliveryId: encontrado.id, actor: "picker1" });
    assert.equal(r.delivery.id, id);
    assert.equal(r.delivery.tracking, null, "no tiene tracking: no es de Mercado Libre");
    assert.equal(r.shelf.code, "LBL-N");
    assert.equal(r.ops.to, "SHELVED");
    assert.equal(r.flex.checked, false, "no es Flex: no hay estado de ML que reclamar");
    assert.deepEqual(r.alerts, []);

    const ev = await ops.events(db, id);
    assert.deepEqual(ev.map((e) => e.to_status), ["ARRIVED_WAREHOUSE", "SHELVED"]);

    // y el reescaneo se comporta igual que con la etiqueta de ML
    const again = await recv.receive(db, { deliveryId: id, actor: "picker1" });
    assert.equal(again.ops.already_here, true);
    assert.deepEqual(again.ops.transitions, []);
  })
);

test("el envío que no existe no rompe: 404 con mensaje", { skip }, () =>
  tx(async (db) => {
    await assert.rejects(() => labels.ensureCode(db, 999999999), (e) => e.statusCode === 404);
  })
);
