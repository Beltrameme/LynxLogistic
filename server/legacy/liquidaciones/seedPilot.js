// Seed idempotente del piloto de Liquidaciones -> Clientes: las 4 tarifas
// STORE confirmadas (BA/BF/BC/ST), los 2 Stores piloto (Love Is Back /
// Pensado por Bebés), su legacy_store_map y su legacy_store_financial_config.
//
// Reglas duras (pedidas explícitamente):
//   - Auditar antes de insertar: si ya existe una tarifa/Store/mapeo con el
//     mismo nombre, se reutiliza — nunca se duplica.
//   - Si existe una tarifa con el mismo name/type pero con precios
//     DISTINTOS a los confirmados acá, NO se pisa silenciosamente: se
//     reporta como conflicto y esa tarifa queda fuera de la asignación a
//     Stores (una decisión humana, no automática).
//   - Nada de esto es fuzzy: los nombres legacy y de Store son exactos.
//
// Ejecutable directo: node legacy/liquidaciones/seedPilot.js
// También exporta `seedPilot(pool)` para poder invocarse desde un test o
// desde otro script sin duplicar la lógica.

const TARIFFS_STORE = [
  { name: "BA", type: "STORE", price_caba: 4124, price_gba1: 5777, price_gba2: 7430, price_gba3: 8669 },
  { name: "BF", type: "STORE", price_caba: 4990, price_gba1: 6990, price_gba2: 8990, price_gba3: 10490 },
  { name: "BC", type: "STORE", price_caba: 4470, price_gba1: 6260, price_gba2: 8550, price_gba3: 9390 },
  { name: "ST", type: "STORE", price_caba: 3600, price_gba1: 5000, price_gba2: 6850, price_gba3: 7500 },
];

// Stores piloto: nombre_fantasia final (Lynx) + tarifa asignada (por name).
// PPB se confirmó originalmente como BC/5% (piloto manual); COLECTA
// 3.0.xlsx (fuente de verdad comercial posterior, ver colectaImport.js) lo
// corrigió a ST/0% — decisión humana explícita, no un valor inventado acá.
const STORES_PILOT = [
  { key: "LOVE", nombre_fantasia: "Love Is Back", tariffName: "ST" },
  { key: "PPB", nombre_fantasia: "Pensado por Bebés", tariffName: "ST" },
];

// nombre_fantasia CRUDO tal cual llega de Lightdata en legacy.envios ->
// Store piloto. Matching explícito, sin variantes no confirmadas.
const STORE_MAP_PILOT = [
  { legacy_nombre_fantasia: "LOVE IS BACK", storeKey: "LOVE" },
  { legacy_nombre_fantasia: "LOVE IS BACK 1", storeKey: "LOVE" },
  { legacy_nombre_fantasia: "LOVE IS BACK 2", storeKey: "LOVE" },
  { legacy_nombre_fantasia: "PPB", storeKey: "PPB" },
];

const FINANCIAL_CONFIG_PILOT = [
  { storeKey: "LOVE", descuento: 0 },
  { storeKey: "PPB", descuento: 0 },
];

function numsMatch(a, b) {
  return Math.abs(Number(a) - Number(b)) < 0.005;
}

async function seedTariffs(client, report) {
  const idByName = {};
  for (const t of TARIFFS_STORE) {
    const existing = await client.query(
      `SELECT id, price_caba, price_gba1, price_gba2, price_gba3
         FROM public.tariffs WHERE name = $1 AND type = $2`,
      [t.name, t.type]
    );
    if (existing.rows.length === 0) {
      const inserted = await client.query(
        `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [t.name, t.type, t.price_caba, t.price_gba1, t.price_gba2, t.price_gba3]
      );
      idByName[t.name] = inserted.rows[0].id;
      report.tariffs.push({ name: t.name, id: inserted.rows[0].id, action: "created" });
      continue;
    }
    const row = existing.rows[0];
    const matches =
      numsMatch(row.price_caba, t.price_caba) &&
      numsMatch(row.price_gba1, t.price_gba1) &&
      numsMatch(row.price_gba2, t.price_gba2) &&
      numsMatch(row.price_gba3, t.price_gba3);
    if (!matches) {
      report.conflicts.push({
        type: "tariff_value_mismatch",
        name: t.name,
        existing: row,
        expected: t,
      });
      continue; // no se asigna esta tarifa a ningún Store hasta resolverse a mano
    }
    idByName[t.name] = row.id;
    report.tariffs.push({ name: t.name, id: row.id, action: "reused" });
  }
  return idByName;
}

async function seedStores(client, tariffIdByName, report) {
  const idByKey = {};
  for (const s of STORES_PILOT) {
    const tariffId = tariffIdByName[s.tariffName] ?? null;
    const existing = await client.query(
      `SELECT id, tarifa_id FROM public.store_data WHERE nombre_fantasia = $1`,
      [s.nombre_fantasia]
    );
    if (existing.rows.length === 0) {
      const inserted = await client.query(
        `INSERT INTO public.store_data (nombre_fantasia, tarifa_id)
         VALUES ($1, $2) RETURNING id`,
        [s.nombre_fantasia, tariffId]
      );
      idByKey[s.key] = inserted.rows[0].id;
      report.stores.push({ key: s.key, nombre_fantasia: s.nombre_fantasia, id: inserted.rows[0].id, tarifa_id: tariffId, action: "created" });
      continue;
    }
    const row = existing.rows[0];
    idByKey[s.key] = row.id;
    if (row.tarifa_id === null && tariffId !== null) {
      await client.query(`UPDATE public.store_data SET tarifa_id = $2, updated_at = NOW() WHERE id = $1`, [row.id, tariffId]);
      report.stores.push({ key: s.key, nombre_fantasia: s.nombre_fantasia, id: row.id, tarifa_id: tariffId, action: "reused_tariff_assigned" });
    } else if (tariffId !== null && String(row.tarifa_id) !== String(tariffId)) {
      report.conflicts.push({
        type: "store_tariff_mismatch",
        store: s.nombre_fantasia,
        existingTarifaId: row.tarifa_id,
        expectedTarifaId: tariffId,
        expectedTariffName: s.tariffName,
      });
      report.stores.push({ key: s.key, nombre_fantasia: s.nombre_fantasia, id: row.id, tarifa_id: row.tarifa_id, action: "reused_conflict" });
    } else {
      report.stores.push({ key: s.key, nombre_fantasia: s.nombre_fantasia, id: row.id, tarifa_id: row.tarifa_id, action: "reused" });
    }
  }
  return idByKey;
}

async function seedStoreMap(client, storeIdByKey, report) {
  for (const m of STORE_MAP_PILOT) {
    const storeId = storeIdByKey[m.storeKey];
    if (!storeId) continue; // el Store no pudo resolverse (conflicto arriba)
    const existing = await client.query(
      `SELECT store_id FROM public.legacy_store_map WHERE legacy_nombre_fantasia = $1`,
      [m.legacy_nombre_fantasia]
    );
    if (existing.rows.length === 0) {
      await client.query(
        `INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`,
        [m.legacy_nombre_fantasia, storeId]
      );
      report.storeMap.push({ legacy_nombre_fantasia: m.legacy_nombre_fantasia, store_id: storeId, action: "created" });
      continue;
    }
    const row = existing.rows[0];
    if (String(row.store_id) !== String(storeId)) {
      report.conflicts.push({
        type: "store_map_mismatch",
        legacy_nombre_fantasia: m.legacy_nombre_fantasia,
        existingStoreId: row.store_id,
        expectedStoreId: storeId,
      });
      continue;
    }
    report.storeMap.push({ legacy_nombre_fantasia: m.legacy_nombre_fantasia, store_id: storeId, action: "reused" });
  }
}

async function seedFinancialConfig(client, storeIdByKey, report) {
  for (const f of FINANCIAL_CONFIG_PILOT) {
    const storeId = storeIdByKey[f.storeKey];
    if (!storeId) continue;
    const existing = await client.query(
      `SELECT descuento FROM public.legacy_store_financial_config WHERE store_id = $1`,
      [storeId]
    );
    if (existing.rows.length === 0) {
      await client.query(
        `INSERT INTO public.legacy_store_financial_config (store_id, descuento) VALUES ($1, $2)`,
        [storeId, f.descuento]
      );
      report.financialConfig.push({ store_id: storeId, descuento: f.descuento, action: "created" });
      continue;
    }
    const row = existing.rows[0];
    if (!numsMatch(row.descuento, f.descuento)) {
      report.conflicts.push({
        type: "financial_config_mismatch",
        store_id: storeId,
        existingDescuento: row.descuento,
        expectedDescuento: f.descuento,
      });
      continue;
    }
    report.financialConfig.push({ store_id: storeId, descuento: row.descuento, action: "reused" });
  }
}

async function seedPilot(pool) {
  const client = await pool.connect();
  const report = { tariffs: [], stores: [], storeMap: [], financialConfig: [], conflicts: [] };
  try {
    await client.query("BEGIN");
    const tariffIdByName = await seedTariffs(client, report);
    const storeIdByKey = await seedStores(client, tariffIdByName, report);
    await seedStoreMap(client, storeIdByKey, report);
    await seedFinancialConfig(client, storeIdByKey, report);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return report;
}

if (require.main === module) {
  require("dotenv").config();
  const { pool } = require("../../config/database");
  seedPilot(pool)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (report.conflicts.length) {
        console.error(`⚠️  ${report.conflicts.length} conflicto(s) detectado(s) — revisar a mano, nada se pisó.`);
      }
    })
    .catch((err) => {
      console.error("❌ Error en seedPilot:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { seedPilot, TARIFFS_STORE, STORES_PILOT, STORE_MAP_PILOT, FINANCIAL_CONFIG_PILOT };
