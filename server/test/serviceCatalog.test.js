// Fase 1.1 ("LYNX — Master Plan: External API 2.0", Service Catalog).
// Contra Postgres real, mismo arnés que el resto de server/test.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { listServicesForStore, resolveEnabledService } = require("../current/delivery/serviceCatalog");

let dbAvailable = true;
const created = { storeIds: [] };

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; }
});

test.after(async () => {
  if (!dbAvailable) return;
  if (created.storeIds.length) {
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  }
  await pool.end();
});

async function crearStoreConServicios(codes) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id`,
    [`Store CatalogTest ${Date.now()}-${Math.random()}`]
  );
  const storeId = rows[0].id;
  created.storeIds.push(storeId);
  for (const code of codes) {
    await pool.query(
      `INSERT INTO public.store_services (store_id, service_id, enabled)
       SELECT $1, id, TRUE FROM public.delivery_services WHERE code = $2`,
      [storeId, code]
    );
  }
  return storeId;
}

test("listServicesForStore: una Store recién creada a mano sin ninguna fila en store_services no lista nada (ella misma no tiene backfill -- store.js sí lo garantiza)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreConServicios([]);
  const services = await listServicesForStore(pool, storeId);
  assert.deepEqual(services, []);
});

test("listServicesForStore: STANDARD habilitado aparece listado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreConServicios(["STANDARD"]);
  const services = await listServicesForStore(pool, storeId);
  assert.equal(services.length, 1);
  assert.equal(services[0].code, "STANDARD");
  assert.equal(services[0].requires_promise, false);
});

test("listServicesForStore: un servicio futuro (SAME_DAY) habilitado por error en store_services NO aparece -- dispatch_ready=false lo bloquea igual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // TURBO quedó dispatch_ready=TRUE desde el cierre de Fase 3 -- SAME_DAY
  // sigue siendo el ejemplo real de "catálogo sembrado, todavía no listo".
  const storeId = await crearStoreConServicios(["STANDARD", "SAME_DAY"]);
  const services = await listServicesForStore(pool, storeId);
  assert.deepEqual(services.map((s) => s.code), ["STANDARD"], "SAME_DAY no es dispatch_ready todavía, no debe listarse aunque esté 'enabled'");
});

test("listServicesForStore: un servicio deshabilitado (enabled=false) no aparece aunque sea dispatch_ready", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreConServicios(["STANDARD"]);
  await pool.query(
    `UPDATE public.store_services SET enabled = FALSE WHERE store_id = $1`,
    [storeId]
  );
  const services = await listServicesForStore(pool, storeId);
  assert.deepEqual(services, []);
});

test("resolveEnabledService: código inexistente devuelve null", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreConServicios(["STANDARD"]);
  const result = await resolveEnabledService(pool, storeId, "NO_EXISTE");
  assert.equal(result, null);
});

test("resolveEnabledService: STANDARD habilitado resuelve la fila con requires_promise", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreConServicios(["STANDARD"]);
  const result = await resolveEnabledService(pool, storeId, "STANDARD");
  assert.ok(result);
  assert.equal(result.code, "STANDARD");
  assert.equal(result.requires_promise, false);
});

test("resolveEnabledService: SAME_DAY existe en el catálogo pero dispatch_ready=false -> null, aunque la Store lo tenga 'enabled'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreConServicios(["SAME_DAY"]);
  const result = await resolveEnabledService(pool, storeId, "SAME_DAY");
  assert.equal(result, null);
});

test("resolveEnabledService: STANDARD existe y es dispatch_ready, pero esta Store no lo tiene habilitado -> null", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreConServicios([]); // sin ningún servicio habilitado
  const result = await resolveEnabledService(pool, storeId, "STANDARD");
  assert.equal(result, null);
});

test("resolveEnabledService: cross-check -- otra Store con STANDARD habilitado no afecta a esta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeA = await crearStoreConServicios(["STANDARD"]);
  const storeB = await crearStoreConServicios([]);
  assert.ok(await resolveEnabledService(pool, storeA, "STANDARD"));
  assert.equal(await resolveEnabledService(pool, storeB, "STANDARD"), null);
});
