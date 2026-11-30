// Liquidaciones > Clientes contra Postgres real: semana WYN, fecha_colecta
// (nunca fecha_estado) y persistencia idempotente del seed piloto. Mismo
// patrón que lightdataPollerService.test.js: usa el pool de
// server/config/database.js, se saltea entero si no hay DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { seedPilot, TARIFFS_STORE } = require("../legacy/liquidaciones/seedPilot");
const service = require("../legacy/liquidaciones/liquidaciones.service");
const { resolvePeriod, addDaysToKey } = require("../legacy/performance/performance.periods");

const TEST_ID_MIN = 860000000;
const TEST_ID_MAX = 860001000;

let dbAvailable = true;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});

test.after(async () => {
  if (!dbAvailable) return;
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id BETWEEN $1 AND $2", [TEST_ID_MIN, TEST_ID_MAX]);
  await pool.end();
});

async function insertEnvio({ lightdata_id, nombre_fantasia, cp, fecha_colecta, fecha_estado = null, numero_tracking = null, total_cobranza = null, turbo = null }) {
  await pool.query(
    `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cp, fecha_colecta, fecha_estado, numero_tracking, total_cobranza, turbo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [lightdata_id, nombre_fantasia, cp, fecha_colecta, fecha_estado, numero_tracking, total_cobranza, turbo]
  );
}

test("seed piloto - tarifas BA/BF/BC/ST idempotentes y con valores exactos en DB real", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const report = await seedPilot(pool);
  assert.equal(report.conflicts.length, 0, `no debería haber conflictos: ${JSON.stringify(report.conflicts)}`);

  const { rows } = await pool.query(
    `SELECT name, price_caba, price_gba1, price_gba2, price_gba3 FROM public.tariffs WHERE type = 'STORE' ORDER BY name`
  );
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  for (const t of TARIFFS_STORE) {
    assert.ok(byName[t.name], `falta la tarifa ${t.name}`);
    assert.equal(Number(byName[t.name].price_caba), t.price_caba, `${t.name} CABA`);
    assert.equal(Number(byName[t.name].price_gba1), t.price_gba1, `${t.name} GBA1`);
    assert.equal(Number(byName[t.name].price_gba2), t.price_gba2, `${t.name} GBA2`);
    assert.equal(Number(byName[t.name].price_gba3), t.price_gba3, `${t.name} GBA3`);
  }
});

test("seed piloto - correrlo dos veces no duplica Stores ni mapeos (idempotencia real)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const before = await pool.query(`SELECT count(*) FROM public.legacy_store_map`);
  await seedPilot(pool);
  await seedPilot(pool);
  const after = await pool.query(`SELECT count(*) FROM public.legacy_store_map`);
  assert.equal(after.rows[0].count, before.rows[0].count, "correr el seed de nuevo no debe crear filas nuevas");
});

test("período - solo cuenta fecha_colecta, un fecha_estado dentro de la semana con fecha_colecta afuera NO entra", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  await seedPilot(pool);
  const period = resolvePeriod("current_week");

  const insideKey = period.from; // viernes de la semana actual
  const outsideKey = addDaysToKey(period.from, -10); // bien afuera, semana anterior

  const idInside = TEST_ID_MIN + 1;
  const idOutside = TEST_ID_MIN + 2;

  try {
    // fecha_colecta ADENTRO de la semana -> debe contar.
    await insertEnvio({
      lightdata_id: idInside,
      nombre_fantasia: "LOVE IS BACK",
      cp: "1000",
      fecha_colecta: `${insideKey}T12:00:00.000Z`,
      fecha_estado: `${outsideKey}T12:00:00.000Z`, // deliberadamente afuera: no debe importar
      numero_tracking: "TEST-INSIDE",
    });
    // fecha_colecta AFUERA de la semana, pero fecha_estado ADENTRO -> NO debe
    // contar: la fecha operativa de Liquidaciones es fecha_colecta, nunca
    // fecha_estado.
    await insertEnvio({
      lightdata_id: idOutside,
      nombre_fantasia: "LOVE IS BACK",
      cp: "1000",
      fecha_colecta: `${outsideKey}T12:00:00.000Z`,
      fecha_estado: `${insideKey}T12:00:00.000Z`,
      numero_tracking: "TEST-OUTSIDE",
    });

    const summary = await service.getClientesSummary();
    const love = summary.clients.find((c) => c.storeName === "Love Is Back");
    assert.ok(love, "Love Is Back debería aparecer en clients[]");

    const detail = await service.getClienteDetail(love.storeId);
    const trackings = detail.deliveries.map((d) => d.tracking);
    assert.ok(trackings.includes("TEST-INSIDE"), "el envío con fecha_colecta adentro de la semana debe contarse");
    assert.ok(!trackings.includes("TEST-OUTSIDE"), "el envío con fecha_colecta afuera de la semana NO debe contarse aunque fecha_estado esté adentro");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1::bigint[])", [[idInside, idOutside]]);
  }
});

test("período - la semana resuelta siempre es viernes->jueves", () => {
  const period = resolvePeriod("current_week");
  const [fy, fm, fd] = period.from.split("-").map(Number);
  const [ty, tm, td] = period.to.split("-").map(Number);
  const fromDow = new Date(Date.UTC(fy, fm - 1, fd)).getUTCDay();
  const toDow = new Date(Date.UTC(ty, tm - 1, td)).getUTCDay();
  assert.equal(fromDow, 5, "el inicio de la semana WYN debe ser viernes");
  assert.equal(toDow, 4, "el fin de la semana WYN debe ser jueves");
});

// --- Escalado a todos los Stores Legacy (ver scaleStoreMapping.js) --------

test("escalado - Love Is Back sigue con tarifa ST y descuento 0% (config comercial confirmada, sin tocar)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { rows } = await pool.query(
    `SELECT t.name AS tariff_name, COALESCE(fc.descuento, 0)::float AS descuento
       FROM public.store_data s
       LEFT JOIN public.tariffs t ON t.id = s.tarifa_id
       LEFT JOIN public.legacy_store_financial_config fc ON fc.store_id = s.id
      WHERE s.nombre_fantasia = 'Love Is Back'`
  );
  assert.equal(rows.length, 1, "Love Is Back debe existir como Store");
  assert.equal(rows[0].tariff_name, "ST");
  assert.equal(rows[0].descuento, 0);
});

test("escalado - Pensado por Bebés quedó en ST / 0% (COLECTA 3.0.xlsx corrigió el piloto BC/5% original, decisión humana confirmada)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { rows } = await pool.query(
    `SELECT t.name AS tariff_name, COALESCE(fc.descuento, 0)::float AS descuento
       FROM public.store_data s
       LEFT JOIN public.tariffs t ON t.id = s.tarifa_id
       LEFT JOIN public.legacy_store_financial_config fc ON fc.store_id = s.id
      WHERE s.nombre_fantasia = 'Pensado por Bebés'`
  );
  assert.equal(rows.length, 1, "Pensado por Bebés debe existir como Store");
  assert.equal(rows[0].tariff_name, "ST");
  assert.equal(rows[0].descuento, 0);
});

// Fixture aislada (nombres únicos por corrida) para no interferir con datos
// reales ni con otros tests: un Store SIN tarifa, uno CON tarifa+CP cargado,
// y un nombre legacy deliberadamente sin mapear.
async function withScaleFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const legacySinTarifa = `TEST SIN TARIFA ${stamp}`;
  const legacyConTarifa = `TEST CON TARIFA ${stamp}`;
  const legacyUnmapped = `TEST UNMAPPED ${stamp}`;
  const storeIds = [];
  const envioIds = [TEST_ID_MIN + 10, TEST_ID_MIN + 11, TEST_ID_MIN + 12];

  try {
    const sinTarifa = await pool.query(
      `INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, NULL) RETURNING id`,
      [legacySinTarifa]
    );
    storeIds.push(sinTarifa.rows[0].id);
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const conTarifa = await pool.query(
      `INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, $2) RETURNING id`,
      [legacyConTarifa, tariffRow.rows[0].id]
    );
    storeIds.push(conTarifa.rows[0].id);

    await pool.query(
      `INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1,$2), ($3,$4)`,
      [legacySinTarifa, sinTarifa.rows[0].id, legacyConTarifa, conTarifa.rows[0].id]
    );

    const period = resolvePeriod("current_week");
    const insideKey = period.from;
    // CP 1002 (no 1000): es el que realmente está cargado en
    // tariff_postal_codes para ST/CABA en este entorno — así TEST-CON-TARIFA
    // efectivamente prices, no queda en NO_TIER silencioso.
    await insertEnvio({ lightdata_id: envioIds[0], nombre_fantasia: legacySinTarifa, cp: "1002", fecha_colecta: `${insideKey}T10:00:00.000Z`, numero_tracking: "TEST-SIN-TARIFA" });
    await insertEnvio({ lightdata_id: envioIds[1], nombre_fantasia: legacyConTarifa, cp: "1002", fecha_colecta: `${insideKey}T10:00:00.000Z`, numero_tracking: "TEST-CON-TARIFA" });
    await insertEnvio({ lightdata_id: envioIds[2], nombre_fantasia: legacyUnmapped, cp: "1002", fecha_colecta: `${insideKey}T10:00:00.000Z`, numero_tracking: "TEST-UNMAPPED" });

    await fn({ legacySinTarifa, legacyConTarifa, legacyUnmapped, storeIdSinTarifa: sinTarifa.rows[0].id, storeIdConTarifa: conTarifa.rows[0].id });
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1::bigint[])", [envioIds]);
    if (storeIds.length) await pool.query("DELETE FROM public.store_data WHERE id = ANY($1::int[])", [storeIds]);
  }
}

test("escalado - un Store SIN tarifa igual aparece en clients[], nunca como $0", async (t) => {
  await withScaleFixture(t, async ({ legacySinTarifa }) => {
    const summary = await service.getClientesSummary();
    const store = summary.clients.find((c) => c.storeName === legacySinTarifa);
    assert.ok(store, "el Store sin tarifa debe aparecer en clients[]");
    assert.equal(store.tariff, null);
    assert.equal(store.configStatus, "SIN_TARIFA");
    assert.equal(store.pricedDeliveries, 0);
    assert.equal(store.unresolvedDeliveries, 1);
    assert.equal(store.total, 0, "total en 0 porque no hay nada priceado, no un precio inventado");
  });
});

test("escalado - un nombre sin mapeo aparece separado en unmapped, no en clients[]", async (t) => {
  await withScaleFixture(t, async ({ legacyUnmapped }) => {
    const summary = await service.getClientesSummary();
    assert.ok(
      !summary.clients.some((c) => c.legacyNames.includes(legacyUnmapped)),
      "un nombre sin mapear no debe aparecer disfrazado de cliente"
    );
    assert.ok(summary.unmapped.distinctLegacyNames.includes(legacyUnmapped), "debe listarse en unmapped");
  });
});

test("escalado - el detalle de un Store no mezcla envíos de otro Store", async (t) => {
  await withScaleFixture(t, async ({ storeIdSinTarifa, storeIdConTarifa }) => {
    const detailSinTarifa = await service.getClienteDetail(storeIdSinTarifa);
    const detailConTarifa = await service.getClienteDetail(storeIdConTarifa);

    assert.ok(detailSinTarifa.deliveries.some((d) => d.tracking === "TEST-SIN-TARIFA"));
    assert.ok(!detailSinTarifa.deliveries.some((d) => d.tracking === "TEST-CON-TARIFA"));

    assert.ok(detailConTarifa.deliveries.some((d) => d.tracking === "TEST-CON-TARIFA"));
    assert.ok(!detailConTarifa.deliveries.some((d) => d.tracking === "TEST-SIN-TARIFA"));
  });
});

// --- Cobranzas (ver informe "Nueva respuesta LightData") --------------------
// ST/CABA = $3.600 (ver seedPilot). Nunca se mezcla con el precio: el
// envío sigue valorizando $3.600 tenga o no cobranza.

test("cobranza - total_cobranza de LightData se expone en el detalle, sin tocar final_price", async (t) => {
  await withScaleFixture(t, async ({ storeIdConTarifa, legacyConTarifa }) => {
    const period = require("../legacy/performance/performance.periods").resolvePeriod("current_week");
    const id = TEST_ID_MIN + 20;
    await insertEnvio({ lightdata_id: id, nombre_fantasia: legacyConTarifa, cp: "1002", fecha_colecta: `${period.from}T10:00:00.000Z`, numero_tracking: "TEST-COBRANZA-1", total_cobranza: "1500" });
    try {
      const detail = await service.getClienteDetail(storeIdConTarifa);
      const row = detail.deliveries.find((d) => d.tracking === "TEST-COBRANZA-1");
      assert.ok(row);
      assert.equal(row.lightdata_cobranza, 1500);
      assert.equal(row.cobranza, 1500);
      assert.equal(row.has_cobranza_override, false);
      assert.equal(row.final_price, 3600, "la cobranza nunca modifica el precio del envío");
    } finally {
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [id]);
    }
  });
});

test("cobranza - override agrega/edita/elimina, mismo patrón que manual_price", async (t) => {
  await withScaleFixture(t, async ({ storeIdConTarifa, legacyConTarifa }) => {
    const period = require("../legacy/performance/performance.periods").resolvePeriod("current_week");
    const id = TEST_ID_MIN + 21;
    await insertEnvio({ lightdata_id: id, nombre_fantasia: legacyConTarifa, cp: "1002", fecha_colecta: `${period.from}T10:00:00.000Z`, numero_tracking: "TEST-COBRANZA-2", total_cobranza: "1000" });
    try {
      // Agregar/editar: el override (2000) reemplaza el de LightData (1000).
      const applied = await service.setDeliveryOverride({ storeId: storeIdConTarifa, lightdataId: id, manualPrice: null, forceTurbo: false, doublePrice: false, postalCodeOverride: null, cobranzaOverride: 2000, observation: null, actorId: null });
      assert.equal(applied.ok, true);
      let row = applied.detail.deliveries.find((d) => d.tracking === "TEST-COBRANZA-2");
      assert.equal(row.cobranza, 2000);
      assert.equal(row.lightdata_cobranza, 1000, "el valor crudo de LightData se conserva para auditoría");
      assert.equal(row.has_cobranza_override, true);
      assert.equal(row.has_override, true);

      // Eliminar: cobranzaOverride=null vuelve al valor de LightData.
      const removed = await service.setDeliveryOverride({ storeId: storeIdConTarifa, lightdataId: id, manualPrice: null, forceTurbo: false, doublePrice: false, postalCodeOverride: null, cobranzaOverride: null, observation: null, actorId: null });
      row = removed.detail.deliveries.find((d) => d.tracking === "TEST-COBRANZA-2");
      assert.equal(row.cobranza, 1000, "sin override, vuelve al total_cobranza de LightData");
      assert.equal(row.has_cobranza_override, false);
      assert.equal(row.has_override, false);
    } finally {
      await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [id]);
      await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [id]);
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [id]);
    }
  });
});

test("cobranza - resumen: Liquidación - Cobranzas = TOTAL A PAGAR cuando la liquidación alcanza", async (t) => {
  await withScaleFixture(t, async ({ storeIdConTarifa, legacyConTarifa }) => {
    const period = require("../legacy/performance/performance.periods").resolvePeriod("current_week");
    // Dos envíos ST/CABA ($3.600 c/u) = $7.200 de liquidación. Cobranzas $1.000 + $2.000 = $3.000.
    const idA = TEST_ID_MIN + 22;
    const idB = TEST_ID_MIN + 23;
    await insertEnvio({ lightdata_id: idA, nombre_fantasia: legacyConTarifa, cp: "1002", fecha_colecta: `${period.from}T10:00:00.000Z`, numero_tracking: "TEST-RESUMEN-A", total_cobranza: "1000" });
    await insertEnvio({ lightdata_id: idB, nombre_fantasia: legacyConTarifa, cp: "1002", fecha_colecta: `${period.from}T10:00:00.000Z`, numero_tracking: "TEST-RESUMEN-B", total_cobranza: "2000" });
    try {
      const detail = await service.getClienteDetail(storeIdConTarifa);
      // El fixture ya trae TEST-CON-TARIFA ($3.600, sin cobranza) — filtramos
      // solo lo que nos importa para no acoplar el test a ese envío extra.
      const cobranzaTotal = detail.deliveries.reduce((sum, d) => sum + (d.cobranza || 0), 0);
      assert.equal(cobranzaTotal, 3000);
      assert.equal(detail.summary.cobranzaTotal, 3000);
      assert.equal(detail.summary.total, 10800, "3 envíos ST/CABA x $3.600 = $10.800 de liquidación");
      assert.equal(detail.summary.settleType, "TOTAL_A_PAGAR");
      assert.equal(detail.summary.netAmount, 7800, "10800 - 3000");
    } finally {
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1::bigint[])", [[idA, idB]]);
    }
  });
});

test("cobranza - resumen: si las cobranzas superan la liquidación, es MONTO A RENDIR (nunca negativo)", async (t) => {
  await withScaleFixture(t, async ({ storeIdConTarifa, legacyConTarifa }) => {
    const period = require("../legacy/performance/performance.periods").resolvePeriod("current_week");
    // El fixture ya trae 1 envío ST/CABA = $3.600 de liquidación.
    // Una cobranza de $10.000 en ese mismo envío la supera ampliamente.
    await pool.query("UPDATE legacy.envios SET total_cobranza = '10000' WHERE numero_tracking = 'TEST-CON-TARIFA'");
    try {
      const detail = await service.getClienteDetail(storeIdConTarifa);
      assert.equal(detail.summary.total, 3600);
      assert.equal(detail.summary.cobranzaTotal, 10000);
      assert.equal(detail.summary.settleType, "MONTO_A_RENDIR");
      assert.equal(detail.summary.netAmount, 6400, "10000 - 3600, siempre positivo");
    } finally {
      await pool.query("UPDATE legacy.envios SET total_cobranza = NULL WHERE numero_tracking = 'TEST-CON-TARIFA'");
    }
  });
});

// --- Caja (ver informe "Sprint Operativo — cierre", Parte 5) ---------------

test("Caja - SOLO envíos con cobranza > 0; total_cobranza == 0 o NULL se descarta por completo", async (t) => {
  await withScaleFixture(t, async ({ storeIdConTarifa, legacyConTarifa }) => {
    const period = require("../legacy/performance/performance.periods").resolvePeriod("current_week");
    const idConCobranza = TEST_ID_MIN + 30;
    const idCobranzaCero = TEST_ID_MIN + 31;
    await insertEnvio({ lightdata_id: idConCobranza, nombre_fantasia: legacyConTarifa, cp: "1002", fecha_colecta: `${period.from}T10:00:00.000Z`, numero_tracking: "TEST-CAJA-CON", total_cobranza: "2500" });
    await insertEnvio({ lightdata_id: idCobranzaCero, nombre_fantasia: legacyConTarifa, cp: "1002", fecha_colecta: `${period.from}T10:00:00.000Z`, numero_tracking: "TEST-CAJA-CERO", total_cobranza: "0" });
    try {
      const caja = await service.getCajaEnvios();
      const trackings = caja.envios.map((e) => e.tracking);
      assert.ok(trackings.includes("TEST-CAJA-CON"), "el envío con cobranza > 0 debe aparecer en Caja");
      assert.ok(!trackings.includes("TEST-CAJA-CERO"), "total_cobranza == 0 se descarta por completo, no aparece ni en $0");
      assert.ok(!trackings.includes("TEST-CON-TARIFA"), "el envío del fixture sin cobranza tampoco aparece");

      const row = caja.envios.find((e) => e.tracking === "TEST-CAJA-CON");
      assert.equal(row.cobranza, 2500);
      assert.equal(row.store_name, legacyConTarifa, "Caja debe traer el nombre del Store, no solo el id");
      assert.equal(row.final_price, undefined, "Caja NUNCA expone precio — no es liquidación");
      assert.equal(row.discount, undefined, "Caja NUNCA expone descuento");
    } finally {
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1::bigint[])", [[idConCobranza, idCobranzaCero]]);
    }
  });
});
