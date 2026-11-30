// Instalación desde cero (X1). `sql` tiene que armar la base ENTERA en una
// base vacía, esquema `legacy` incluido, y el delta (`server/migration`)
// tiene que correr encima sin errores, sin agregar nada que `sql` no tenga y
// dos veces seguidas igual. Hasta el 31-oct `sql` ni siquiera corría en una
// base vacía (índices sobre tablas que solo creaba la migración completa) y
// le faltaban tablas, columnas, índices y restricciones de producción.
//
// Usa las funciones reales de config/database.js: createDBcurrent y
// runMigration corren cada archivo en UNA transacción, así que cualquier
// error deshace todo. Compara el catálogo de scripts/catalogo-esquema.sql.
//
// Crea una base temporal en el servidor de TEST_PG_* (hace falta permiso
// CREATEDB) y la borra al final. Se saltea si no hay TEST_PG_HOST. Corre
// igual contra Postgres 10 (TEST_PG_HOST de un postgres:10.23-alpine); la
// misma verificación sin node, y contra otra base: scripts/verificar-esquema.sh.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HAS_DB = !!process.env.TEST_PG_HOST;
// config/database.js se conecta siempre al 5432.
const PORT_OK = Number(process.env.TEST_PG_PORT ?? 5432) === 5432;
const skip = !HAS_DB ? "sin TEST_PG_HOST: prueba de integración salteada"
  : !PORT_OK ? "config/database.js usa el puerto 5432: prueba salteada"
  : false;

const TEMP_DB = `lynx_schema_install_${process.pid}`;

const CATALOG = fs.readFileSync(path.join(__dirname, "../scripts/catalogo-esquema.sql"), "utf8")
  .split("\n").filter((l) => !/^\s*(--|\\)/.test(l)).join("\n");

let admin = null;
let database = null;

async function catalog() {
  const { rows } = await database.pool.query(CATALOG);
  return rows.map((r) => Object.values(r)[0]);
}

function diff(before, after) {
  const a = new Set(before), b = new Set(after);
  return { faltan: before.filter((x) => !b.has(x)), sobran: after.filter((x) => !a.has(x)) };
}

test.after(async () => {
  await database?.pool.end();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS ${TEMP_DB}`);
    await admin.end();
  }
});

test("esquema: `sql` arma la base entera desde cero y el delta corre encima sin cambiar nada", { skip }, async (t) => {
  const { Pool } = require("pg");
  admin = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: 5432, max: 1,
  });
  await admin.query(`DROP DATABASE IF EXISTS ${TEMP_DB}`);
  await admin.query(`CREATE DATABASE ${TEMP_DB}`);
  // config/database.js arma su pool con estas variables al cargarse.
  Object.assign(process.env, {
    HOST: process.env.TEST_PG_HOST, POSTGRE_USERNAME: process.env.TEST_PG_USER,
    POSTGRE_PASSWORD: process.env.TEST_PG_PASSWORD, POSTGRE_DB: TEMP_DB,
  });
  database = require("../config/database");

  let installed;
  await t.test("`sql` corre en una base vacía, en una transacción y sin errores", async () => {
    await database.createDBcurrent();
    installed = await catalog();
  });

  await t.test("trae lo de producción que faltaba: esquema legacy, tablas, índices y tipos", () => {
    const has = (line) => installed.includes(line);
    const tables = [
      "legacy.envios", "legacy.users", "legacy.devices", "legacy.driver_status",
      "legacy.lightdata_sync_runs", "legacy.envios_estado_historial",
      "public.baul_config", "public.baul_movements", "public.delivery_external_refs",
      "public.integration_exceptions", "public.integration_sync_state", "public.lightdata_current_sync",
      "public.lightdata_reconciliation_runs", "public.route_confirmation_prep_log",
      "public.route_confirmation_requests", "public.route_stop_pickup_declarations",
      "public.route_stop_pickup_reconciliation_history",
    ];
    assert.deepEqual(tables.filter((x) => !has(`TABLE ${x}`)), []);
    const indexes = [
      "public.idx_deliveries_store_account_idempotency_key", "public.idx_deliveries_store_account_external_reference",
      "public.ux_lynxpack_orders_idem", "public.ux_lynxpack_payments_abierto", "public.ux_lynxpack_payments_aprobado",
      "public.ux_lynxpack_payments_mp", "public.ux_baul_movements_money", "public.idx_integration_exceptions_open",
      "legacy.idx_legacy_envios_lightdata_id", "legacy.idx_envios_estado_historial_observed_at",
    ];
    assert.deepEqual(indexes.filter((x) => !installed.some((l) => l.startsWith(`INDEX ${x} ::`))), []);
    for (const line of [
      "COL public.deliveries.telefono_destinatario varchar(40) null=YES def=",
      "COL public.deliveries.cantidad_bultos smallint null=NO def=1",
      "COL public.route_stop_pickups.store_id bigint null=YES def=",
      "COL legacy.driver_status.turbo_active boolean null=NO def=false",
      "TRIG legacy.envios trg_envios_estado_historial UPDATE AFTER",
    ]) assert.ok(has(line), line);
    for (const name of ["route_stop_pickups_origin_chk", "deliveries_cantidad_bultos_chk", "route_stop_deliveries_baul_chk"]) {
      assert.ok(installed.some((l) => l.startsWith("CONS ") && l.includes(` ${name} :: `)), name);
    }
  });

  await t.test("createDBlegacy después de `sql` no cambia el esquema", async () => {
    await database.createDBlegacy();
    assert.deepEqual(diff(installed, await catalog()), { faltan: [], sobran: [] });
  });

  let migrated;
  await t.test("el delta corre encima sin errores y no agrega nada que `sql` no tenga", async () => {
    await database.runMigration();
    migrated = await catalog();
    assert.deepEqual(diff(installed, migrated), { faltan: [], sobran: [] });
  });

  await t.test("el delta es idempotente: correrlo otra vez no cambia nada", async () => {
    await database.runMigration();
    assert.deepEqual(diff(migrated, await catalog()), { faltan: [], sobran: [] });
  });

  await t.test("ninguna restricción duplicada (_fkeyN / _checkN)", async () => {
    assert.deepEqual((await catalog()).filter((l) => /^CONS \S+ \S+_(fkey|check)[0-9]+ ::/.test(l)), []);
  });
});
