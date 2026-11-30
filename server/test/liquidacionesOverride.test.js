// Override financiero manual: auditoría, validación de Store y permisos —
// contra Postgres real, con un envío/Store sintéticos propios (mismo patrón
// dbAvailable que el resto de server/test/liquidaciones*).
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const service = require("../legacy/liquidaciones/liquidaciones.service");
const repository = require("../legacy/liquidaciones/liquidaciones.repository");
const { resolvePeriod } = require("../legacy/performance/performance.periods");

const TEST_ID_MIN = 880000000;

let dbAvailable = true;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});

test.after(async () => {
  await pool.end();
});

// Fixture aislada: un Store propio + tarifa ST existente + un envío dentro
// de la semana actual, para no tocar datos reales.
async function withFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const legacyName = `TEST OVERRIDE ${stamp}`;
  const envioId = TEST_ID_MIN + (stamp % 100000);
  let storeId;

  try {
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, $2) RETURNING id`, [legacyName, tariffRow.rows[0].id]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [legacyName, storeId]);

    const period = resolvePeriod("current_week");
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cp, fecha_colecta, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, legacyName, "1000", `${period.from}T12:00:00.000Z`, "TEST-OVERRIDE-TRACKING", "MercadoLibre"]
    );

    await fn({ storeId, envioId, legacyName });
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
  }
}

// user_id=1 es el admin de desarrollo usado en todo este proyecto (existe
// realmente en lynx_dev) — created_by/updated_by tienen FK a public.users,
// así que la auditoría necesita un actor real, no un id inventado.
const REAL_ACTOR_ID = 1;

test("override - crear precio manual: aparece en el detalle, con auditoría (quién/cuándo)", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    const result = await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: 3500, forceTurbo: false, observation: "Saglietti combo", actorId: REAL_ACTOR_ID });
    assert.equal(result.ok, true);
    const row = result.detail.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(row.manual_price, 3500);
    assert.equal(row.final_price, 3500);
    assert.equal(row.has_override, true);
    assert.equal(row.override_observation, "Saglietti combo");

    const raw = await pool.query(`SELECT created_by, updated_by, created_at, updated_at FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1`, [envioId]);
    assert.equal(raw.rows[0].created_by, String(REAL_ACTOR_ID));
    assert.equal(raw.rows[0].updated_by, String(REAL_ACTOR_ID));
    assert.ok(raw.rows[0].created_at);
  });
});

test("override - actualizar un override existente actualiza updated_by/updated_at, no crea una segunda fila", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: 3500, forceTurbo: false, observation: "primero", actorId: REAL_ACTOR_ID });
    await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: 4000, forceTurbo: false, observation: "corregido", actorId: REAL_ACTOR_ID });

    const raw = await pool.query(`SELECT count(*) FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1`, [envioId]);
    assert.equal(raw.rows[0].count, "1", "no debe duplicar la fila al actualizar");

    const detail = await service.getClienteDetail(storeId);
    const row = detail.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(row.manual_price, 4000);
    assert.equal(row.override_observation, "corregido");
  });
});

test("override - marcar Turbo manual y luego quitarlo vuelve exactamente al cálculo CP/tier", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    // CP 1000 no tiene tier cargado para esta tarifa sintética -> NO_TIER sin turbo.
    const before = await service.getClienteDetail(storeId);
    const beforeRow = before.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(beforeRow.pricing_status, "NO_TIER");

    await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: null, forceTurbo: true, observation: null, actorId: 1 });
    const withTurbo = await service.getClienteDetail(storeId);
    const turboRow = withTurbo.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(turboRow.is_turbo, true);
    assert.equal(turboRow.turbo_source, "MANUAL");

    // Quitar el override: manual_price null Y force_turbo false -> se borra la fila.
    await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: null, forceTurbo: false, observation: null, actorId: 1 });
    const raw = await pool.query(`SELECT count(*) FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1`, [envioId]);
    assert.equal(raw.rows[0].count, "0", "sin manual_price ni force_turbo, la fila se borra");

    const after = await service.getClienteDetail(storeId);
    const afterRow = after.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(afterRow.is_turbo, false);
    assert.equal(afterRow.pricing_status, "NO_TIER", "vuelve exactamente al estado original (CP/tier), sin rastro del override");
  });
});

// Tarifa/CP propios (no la ST compartida real): ×2 Doble necesita un CP con
// tier cargado para ver el precio duplicado, y tariff_postal_codes de la
// tarifa ST real no se toca nunca en un test.
test("override - ×2 Doble persiste y se refleja en el detalle real (contra DB)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const tariffName = `TESTDOUBLE${stamp}`.slice(0, 20);
  const legacyName = `TEST DOUBLE ${stamp}`;
  const envioId = TEST_ID_MIN + 2 + (stamp % 80000);
  let tariffId, storeId;

  try {
    const tariff = await pool.query(
      `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
       VALUES ($1,'STORE',3600,5000,6850,7500) RETURNING id`,
      [tariffName]
    );
    tariffId = tariff.rows[0].id;
    // '1001' ya existe en public.postal_codes (catálogo real cargado) — se
    // reutiliza para no tener que insertar un CP nuevo en un test.
    await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`, [tariffId]);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1,$2) RETURNING id`, [legacyName, tariffId]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1,$2)`, [legacyName, storeId]);
    const period = resolvePeriod("current_week");
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, legacyName, "1001", `${period.from}T12:00:00.000Z`, "TEST-DOUBLE", "MercadoLibre"]
    );

    const result = await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: null, forceTurbo: false, doublePrice: true, observation: null, actorId: 1 });
    const row = result.detail.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(row.is_double, true);
    assert.equal(row.pricing_status, "PRICED");
    assert.equal(row.calculated_base_price, 3600, "el precio de tarifa base (sin ×2) se conserva para auditoría");
    assert.equal(row.calculated_price, 7200, "calculated_price ya refleja el ×2 (regla determinística, no manual)");
    assert.equal(row.final_price, 7200, "sin manual_price, final = calculated (3600 x 2)");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
    if (tariffId) await pool.query("DELETE FROM public.tariffs WHERE id = $1", [tariffId]);
  }
});

test("override - un lightdata_id inexistente devuelve ENVIO_NOT_FOUND, no escribe nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const result = await service.setDeliveryOverride({ storeId: 1, lightdataId: 999999999, manualPrice: 100, forceTurbo: false, observation: null, actorId: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.error, "ENVIO_NOT_FOUND");
});

test("override - storeId que no coincide con el Store real del envío se rechaza (STORE_MISMATCH)", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    const otroStoreId = storeId + 1; // casi seguro no es el Store real de este envío
    const result = await service.setDeliveryOverride({ storeId: otroStoreId, lightdataId: envioId, manualPrice: 100, forceTurbo: false, observation: null, actorId: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.error, "STORE_MISMATCH");

    const raw = await pool.query(`SELECT count(*) FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1`, [envioId]);
    assert.equal(raw.rows[0].count, "0", "un mismatch de Store no debe escribir ningún override");
  });
});

test("repository.fetchOverrides trae la fila recién creada (batch, sin N+1)", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: 100, forceTurbo: false, observation: null, actorId: 1 });
    const all = await repository.fetchOverrides();
    assert.ok(all.some((r) => String(r.lightdata_id) === String(envioId)));
  });
});

// Regresión: fetchStoreTariffs() tiene que traer price_turbo de la DB real
// (se detectó con datos reales de Dress que la columna no se estaba
// seleccionando — Turbo manual caía en TURBO_PRICE_NOT_CONFIGURED aunque la
// tarifa SÍ tuviera price_turbo cargado). Tarifa/Store propios, no se toca
// ninguna tarifa compartida real.
test("Turbo manual usa price_turbo real de la DB (regresión: fetchStoreTariffs debe traer esa columna)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const tariffName = `TESTTARIFA${stamp}`.slice(0, 20);
  const legacyName = `TEST TURBO REGRESION ${stamp}`;
  const envioId = TEST_ID_MIN + 1 + (stamp % 90000);
  let tariffId, storeId;

  try {
    const tariff = await pool.query(
      `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo)
       VALUES ($1,'STORE',1000,1000,1000,1000,7777) RETURNING id`,
      [tariffName]
    );
    tariffId = tariff.rows[0].id;
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1,$2) RETURNING id`, [legacyName, tariffId]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1,$2)`, [legacyName, storeId]);
    const period = resolvePeriod("current_week");
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, legacyName, "1000", `${period.from}T12:00:00.000Z`, "TEST-TURBO-REGRESION", "MercadoLibre"]
    );

    await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: null, forceTurbo: true, observation: null, actorId: 1 });
    const detail = await service.getClienteDetail(storeId);
    const row = detail.deliveries.find((d) => String(d.lightdata_id) === String(envioId));

    assert.equal(row.is_turbo, true);
    assert.equal(row.pricing_status, "PRICED");
    assert.equal(row.calculated_price, 7777, "price_turbo real de la DB, no TURBO_PRICE_NOT_CONFIGURED");
    assert.equal(row.final_price, 7777);
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
    if (tariffId) await pool.query("DELETE FROM public.tariffs WHERE id = $1", [tariffId]);
  }
});

// Caso real: AMERICARS tenía envíos con cp NULL, financieramente pendientes
// aunque el CP correcto se conociera a mano. Tarifa/CP propios (no la ST
// compartida real), CP '1002' ya existe en public.postal_codes.
test("override - corrección de CP (caso AMERICARS): cp NULL se corrige y recalcula SIN tocar legacy.envios.cp", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const tariffName = `TESTCP${stamp}`.slice(0, 20);
  const legacyName = `TEST CP OVERRIDE ${stamp}`;
  const envioId = TEST_ID_MIN + 3 + (stamp % 70000);
  let tariffId, storeId;

  try {
    const tariff = await pool.query(
      `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
       VALUES ($1,'STORE',3600,5000,6850,7500) RETURNING id`,
      [tariffName]
    );
    tariffId = tariff.rows[0].id;
    await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1002','CABA')`, [tariffId]);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1,$2) RETURNING id`, [legacyName, tariffId]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1,$2)`, [legacyName, storeId]);
    const period = resolvePeriod("current_week");
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, legacyName, null, `${period.from}T12:00:00.000Z`, "TEST-CP-AMERICARS", "MercadoLibre"]
    );

    const before = await service.getClienteDetail(storeId);
    const beforeRow = before.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(beforeRow.pricing_status, "UNKNOWN_POSTAL_CODE", "sin CP, pendiente financiero aunque el envío exista");
    assert.equal(beforeRow.original_cp, null);

    const result = await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: null, forceTurbo: false, doublePrice: false, postalCodeOverride: "1002", observation: null, actorId: 1 });
    const row = result.detail.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(row.original_cp, null, "el CP original (ausente) se conserva para auditoría");
    assert.equal(row.cp, "1002", "el efectivo usado para pricing es el corregido");
    assert.equal(row.has_postal_code_override, true);
    assert.equal(row.pricing_status, "PRICED");
    assert.equal(row.final_price, 3600);

    const envioCheck = await pool.query("SELECT cp FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    assert.equal(envioCheck.rows[0].cp, null, "legacy.envios.cp NUNCA se modifica");

    // Quitar la corrección: vuelve a pendiente, cp original intacto.
    await service.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: null, forceTurbo: false, doublePrice: false, postalCodeOverride: null, observation: null, actorId: 1 });
    const after = await service.getClienteDetail(storeId);
    const afterRow = after.deliveries.find((d) => d.lightdata_id == envioId);
    assert.equal(afterRow.has_postal_code_override, false);
    assert.equal(afterRow.pricing_status, "UNKNOWN_POSTAL_CODE");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
    if (tariffId) await pool.query("DELETE FROM public.tariffs WHERE id = $1", [tariffId]);
  }
});
