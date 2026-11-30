// Ownership de SELLER sobre sus propias tiendas / su propio registro de
// seller, contra un Postgres REAL. Cubre la corrección de dos IDOR: antes,
// GET /v2/store-cutoffs/:storeId y GET /v2/sellers/:id/store no verificaban
// que el SELLER autenticado fuera realmente dueño del storeId/sellerId
// pedido — cualquier SELLER podía leer datos de cualquier tienda ajena.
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

const { sellerOwnsStore, sellerOwnsSeller } = require("../auth/roles");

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

let seq = 0;
async function usuario(db, rol = "SELLER") {
  seq += 1;
  const marca = `owner-test-${Date.now()}-${seq}`;
  const { rows } = await db.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id::int AS id`,
    [marca, `${marca}@test.local`, rol]
  );
  return rows[0].id;
}

async function sellerDe(db, userId) {
  const { rows } = await db.query(
    `INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id::int AS id`,
    [userId]
  );
  return rows[0].id;
}

async function tienda(db) {
  const { rows } = await db.query(
    `INSERT INTO public.store_data DEFAULT VALUES RETURNING id::int AS id`
  );
  return rows[0].id;
}

async function vincular(db, sellerId, storeId) {
  await db.query(
    `INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`,
    [sellerId, storeId]
  );
}

test("sellerOwnsStore: dueño real pasa, otro seller no", { skip }, () =>
  tx(async (db) => {
    const dueñoUserId = await usuario(db);
    const otroUserId = await usuario(db);
    const sellerId = await sellerDe(db, dueñoUserId);
    const storeId = await tienda(db);
    await vincular(db, sellerId, storeId);

    assert.equal(await sellerOwnsStore(db, dueñoUserId, storeId), true);
    assert.equal(await sellerOwnsStore(db, otroUserId, storeId), false);
  })
);

test("sellerOwnsStore: una tienda sin vincular no es de nadie", { skip }, () =>
  tx(async (db) => {
    const userId = await usuario(db);
    await sellerDe(db, userId);
    const storeId = await tienda(db); // sin seller_has_stores

    assert.equal(await sellerOwnsStore(db, userId, storeId), false);
  })
);

test("sellerOwnsSeller: el usuario dueño del registro de seller pasa, otro no", { skip }, () =>
  tx(async (db) => {
    const dueñoUserId = await usuario(db);
    const otroUserId = await usuario(db);
    const sellerId = await sellerDe(db, dueñoUserId);

    assert.equal(await sellerOwnsSeller(db, dueñoUserId, sellerId), true);
    assert.equal(await sellerOwnsSeller(db, otroUserId, sellerId), false);
  })
);

test("sellerOwnsSeller: un sellerId inexistente nunca pasa", { skip }, () =>
  tx(async (db) => {
    const userId = await usuario(db);
    assert.equal(await sellerOwnsSeller(db, userId, 999999999), false);
  })
);
