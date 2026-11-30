// Restricciones de las columnas agregadas con ADD COLUMN IF NOT EXISTS,
// contra un Postgres REAL con la migración aplicada. En PostgreSQL 10 (prod)
// un REFERENCES/CHECK escrito en el ADD COLUMN IF NOT EXISTS se volvía a
// crear en cada corrida (_fkey1, _check1…); la copia vieja de
// route_offers_source_check (solo STORE/NEAREST) rechazaba las ofertas ADMIN
// y SHELF. Cada prueba corre en una transacción que se deshace al final.
//
// Se saltea si no hay TEST_PG_* en el ambiente.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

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

test.after(async () => { await pool?.end(); });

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

const MIGRATION = fs.readFileSync(path.join(__dirname, "../migration"), "utf8");

// Lo que la migración usa para dejar UNA restricción por columna: la función
// de pg_temp, cada llamada y el bloque de route_offers.source.
function cleanupStatements() {
  const fn = MIGRATION.match(/CREATE OR REPLACE FUNCTION pg_temp\.lynx_unique_constraint[\s\S]*?\$\$ LANGUAGE plpgsql;/);
  assert.ok(fn, "la migración define pg_temp.lynx_unique_constraint");
  const calls = MIGRATION.match(/^SELECT pg_temp\.lynx_unique_constraint\([\s\S]*?\);$/gm) ?? [];
  const at = MIGRATION.indexOf("'^route_offers_source_check[0-9]*$'");
  assert.ok(at > 0, "la migración borra todos los route_offers_source_check*");
  const source = MIGRATION.slice(MIGRATION.lastIndexOf("DO $$", at), MIGRATION.indexOf("END $$;", at) + "END $$;".length);
  return [fn[0], ...calls, source];
}

const insertOffer = (db, source) => db.query(
  `INSERT INTO public.route_offers (route_id, driver_id, ring, expires_at, source)
   SELECT r.id, d.id, 1, NOW() + interval '1 minute', $1
     FROM public.routes r CROSS JOIN public.driver_data d
    WHERE NOT EXISTS (SELECT 1 FROM public.route_offers o WHERE o.route_id = r.id AND o.driver_id = d.id)
    LIMIT 1`, [source]
);

test("migración: ninguna restricción duplicada (_fkeyN / _checkN) en el esquema public", { skip }, async () => {
  const { rows } = await pool.query(
    `SELECT conrelid::regclass::text AS tabla, conname FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace AND conname ~ '_(check|fkey)[0-9]+$' ORDER BY 1, 2`
  );
  assert.deepEqual(rows, []);
});

test("migración: route_offers acepta ofertas ADMIN y SHELF (un solo CHECK de source)", { skip }, () =>
  tx(async (db) => {
    for (const source of ["ADMIN", "SHELF", "STORE", "NEAREST"]) {
      await db.query("SAVEPOINT s");
      await insertOffer(db, source);
      await db.query("RELEASE SAVEPOINT s");
    }
    await assert.rejects(() => insertOffer(db, "OTRO"), (e) => e.code === "23514");
  })
);

test("migración: limpia las copias que dejaron corridas viejas en PG10 y deja una sola de nombre fijo", { skip }, () =>
  tx(async (db) => {
    // Como quedó prod: copias numeradas al lado de la buena.
    await db.query(`ALTER TABLE public.route_offers ADD CONSTRAINT route_offers_source_check1 CHECK (source IN ('STORE','NEAREST')) NOT VALID`);
    await db.query(`ALTER TABLE public.delivery_status ADD CONSTRAINT delivery_status_shelf_id_fkey2 FOREIGN KEY (shelf_id) REFERENCES public.warehouse_shelves(id) NOT VALID`);
    await db.query(`ALTER TABLE public.routes ADD CONSTRAINT routes_driver_confirmation_check3 CHECK (driver_confirmation IS NULL OR driver_confirmation IN ('ACCEPTED','DECLINED')) NOT VALID`);
    // Y una base a la que le falta la de nombre fijo.
    await db.query(`ALTER TABLE public.lynxpack_orders DROP CONSTRAINT IF EXISTS lynxpack_orders_carrier_check`);

    for (const sql of cleanupStatements()) await db.query(sql);
    // Dos veces: correrla de nuevo no crea nada.
    for (const sql of cleanupStatements()) await db.query(sql);

    const { rows } = await db.query(
      `SELECT conrelid::regclass::text AS tabla, conname FROM pg_constraint
        WHERE connamespace = 'public'::regnamespace
          AND conname ~ '^(route_offers_source_check|delivery_status_shelf_id_fkey|routes_driver_confirmation_check|lynxpack_orders_carrier_check)[0-9]*$'
        ORDER BY 1, 2`
    );
    assert.deepEqual(rows.map((r) => r.conname), [
      "delivery_status_shelf_id_fkey", "lynxpack_orders_carrier_check", "route_offers_source_check", "routes_driver_confirmation_check",
    ]);
    await insertOffer(db, "ADMIN");
  })
);

// Los índices de las auditorías van al final de `migration` y en `sql`. Se
// corren las sentencias de `migration` que los crean como lo haría psql:
// una por una, sin comentarios ni comandos de psql, cortando en `;` fuera de
// los bloques $$. Quedan creados en la base de la prueba, igual que en
// producción.
function psqlStatements(text) {
  const body = text.split("\n").filter((l) => !/^\s*(--|\\)/.test(l)).join("\n");
  const out = [];
  let cur = "", dollar = false;
  for (let i = 0; i < body.length; i++) {
    if (body.startsWith("$$", i)) { dollar = !dollar; cur += "$$"; i++; continue; }
    if (body[i] === ";" && !dollar) { if (cur.trim()) out.push(cur.trim()); cur = ""; continue; }
    cur += body[i];
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function migrationStatements(...names) {
  const statements = psqlStatements(MIGRATION).filter((s) => names.some((n) => s.includes(n)));
  for (const n of names) assert.ok(statements.some((s) => s.includes(n)), `la migración crea ${n}`);
  assert.ok(!statements.some((s) => /CONCURRENTLY/.test(s)), "sin CONCURRENTLY: la migración puede correr en una transacción");
  return statements;
}

test("delivery_status: índice único por delivery_id (en `migration` y en `sql`)", { skip }, async () => {
  const statements = migrationStatements("ux_delivery_status_delivery");
  // Dos veces: la segunda no hace nada.
  for (const sql of statements) await pool.query(sql);
  for (const sql of statements) await pool.query(sql);

  const { rows } = await pool.query(
    `SELECT i.indisunique AS unico, i.indisvalid AS valido, pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i WHERE i.indexrelid = to_regclass('public.ux_delivery_status_delivery')`
  );
  assert.equal(rows.length, 1, "el índice existe");
  assert.equal(rows[0].unico, true);
  assert.equal(rows[0].valido, true);
  assert.match(rows[0].def, /ON public\.delivery_status USING btree \(delivery_id\)$/);

  await tx(async (db) => {
    const { rows: [ds] } = await db.query(`SELECT delivery_id FROM public.delivery_status LIMIT 1`);
    await assert.rejects(
      () => db.query(`INSERT INTO public.delivery_status (delivery_id, updated_by) VALUES ($1, 'prueba')`, [ds.delivery_id]),
      (e) => e.code === "23505"
    );
  });

  const schema = fs.readFileSync(path.join(__dirname, "../sql"), "utf8");
  assert.match(schema, /CREATE UNIQUE INDEX IF NOT EXISTS ux_delivery_status_delivery\s+ON public\.delivery_status \(delivery_id\);/);
});

const INDICES = {
  idx_delivery_ops_events_at: /ON public\.delivery_ops_events USING btree \(at\)$/,
  idx_deliveries_turbo: /ON public\.deliveries USING btree \(id\) WHERE \(is_turbo = true\)$/,
  idx_delivery_ops_events_actor_at: /ON public\.delivery_ops_events USING btree \(actor, at\) WHERE \(actor IS NOT NULL\)$/,
  idx_delivery_ops_events_route: /ON public\.delivery_ops_events USING btree \(route_id\) WHERE \(route_id IS NOT NULL\)$/,
};

test("delivery_ops_events por `at` y los de Turbo · En vivo (en `migration` y en `sql`)", { skip }, async () => {
  const statements = migrationStatements(...Object.keys(INDICES));
  // Dos veces: la segunda no hace nada.
  for (const sql of statements) await pool.query(sql);
  for (const sql of statements) await pool.query(sql);

  const schema = fs.readFileSync(path.join(__dirname, "../sql"), "utf8");
  for (const [name, def] of Object.entries(INDICES)) {
    const { rows } = await pool.query(
      `SELECT i.indisvalid AS valido, pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i WHERE i.indexrelid = to_regclass($1)`, [`public.${name}`]
    );
    assert.equal(rows.length, 1, `${name} existe`);
    assert.equal(rows[0].valido, true);
    assert.match(rows[0].def, def);
    assert.match(schema, new RegExp(`CREATE INDEX IF NOT EXISTS ${name}\\s+ON `));
  }
});

// N-ml-1: el congelado diario de Liquidaciones inserta estado_ml y origen. En
// `sql` van en el CREATE TABLE; a una tabla creada antes se las agrega el delta.
const SNAPSHOT_COLS = `SELECT column_name, data_type FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'driver_daily_snapshot' AND column_name IN ('estado_ml', 'origen') ORDER BY 1`;
const SNAPSHOT_TEXT = [{ column_name: "estado_ml", data_type: "text" }, { column_name: "origen", data_type: "text" }];

test("driver_daily_snapshot: la base migrada tiene estado_ml y origen", { skip }, async () => {
  assert.deepEqual((await pool.query(SNAPSHOT_COLS)).rows, SNAPSHOT_TEXT);
});

test("migración: una driver_daily_snapshot creada sin estado_ml/origen las recibe, y corrida dos veces no cambia nada", { skip }, () =>
  tx(async (db) => {
    const stmt = MIGRATION.match(/^ALTER TABLE public\.driver_daily_snapshot ADD COLUMN IF NOT EXISTS estado_ml[^;]*;$/m);
    assert.ok(stmt, "la migración agrega estado_ml y origen a driver_daily_snapshot");
    await db.query(`ALTER TABLE public.driver_daily_snapshot DROP COLUMN IF EXISTS estado_ml, DROP COLUMN IF EXISTS origen`);
    await db.query(stmt[0]);
    await db.query(stmt[0]);
    assert.deepEqual((await db.query(SNAPSHOT_COLS)).rows, SNAPSHOT_TEXT);
    // El INSERT del congelado ya se puede planificar.
    await db.query(
      `EXPLAIN INSERT INTO public.driver_daily_snapshot (driver_id, fecha, lightdata_id, elite_status, estado_ml, origen)
       VALUES (1, '2026-10-30', 1, 'x', NULL, NULL) ON CONFLICT (driver_id, fecha, lightdata_id) DO NOTHING`);
  })
);
