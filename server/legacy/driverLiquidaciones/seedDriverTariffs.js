// Seed idempotente de las 3 tarifas DRIVER confirmadas (Moto/Auto/
// Utilitario) — ver informe "Liquidaciones -> Choferes". Mismo patrón que
// seedPilot.js (Liquidaciones -> Clientes): si ya existe una tarifa con el
// mismo name/type, se reutiliza; si existe con valores DISTINTOS a los
// confirmados acá, se reporta como conflicto y no se pisa nada
// automáticamente.
//
// premio_elite es informativo por ahora — no se calcula ni se suma a
// ningún total todavía (ver pricing.service.js / driverLiquidaciones.service.js).
//
// Ejecutable directo: node legacy/driverLiquidaciones/seedDriverTariffs.js
// También exporta `seedDriverTariffs(pool)` para reutilizar desde un test.

const TARIFFS_DRIVER = [
  { name: "Moto", type: "DRIVER", price_caba: 1500, price_gba1: 1900, price_gba2: 2300, price_gba3: 2500, premio_elite: 200 },
  { name: "Auto", type: "DRIVER", price_caba: 1800, price_gba1: 2100, price_gba2: 2600, price_gba3: 3100, premio_elite: 300 },
  { name: "Utilitario", type: "DRIVER", price_caba: 1900, price_gba1: 2200, price_gba2: 2700, price_gba3: 3200, premio_elite: 300 },
];

function numsMatch(a, b) {
  return Math.abs(Number(a) - Number(b)) < 0.005;
}

async function seedDriverTariffs(pool) {
  const report = { tariffs: [], conflicts: [] };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const t of TARIFFS_DRIVER) {
      const existing = await client.query(
        `SELECT id, price_caba, price_gba1, price_gba2, price_gba3, premio_elite
           FROM public.tariffs WHERE name = $1 AND type = $2`,
        [t.name, t.type]
      );
      if (existing.rows.length === 0) {
        const inserted = await client.query(
          `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, premio_elite)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [t.name, t.type, t.price_caba, t.price_gba1, t.price_gba2, t.price_gba3, t.premio_elite]
        );
        report.tariffs.push({ name: t.name, id: inserted.rows[0].id, action: "created" });
        continue;
      }
      const row = existing.rows[0];
      const matches =
        numsMatch(row.price_caba, t.price_caba) &&
        numsMatch(row.price_gba1, t.price_gba1) &&
        numsMatch(row.price_gba2, t.price_gba2) &&
        numsMatch(row.price_gba3, t.price_gba3) &&
        (row.premio_elite === null ? t.premio_elite === null : numsMatch(row.premio_elite, t.premio_elite));
      if (!matches) {
        report.conflicts.push({ type: "tariff_value_mismatch", name: t.name, existing: row, expected: t });
        continue;
      }
      report.tariffs.push({ name: t.name, id: row.id, action: "reused" });
    }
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
  seedDriverTariffs(pool)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (report.conflicts.length) {
        console.error(`⚠️  ${report.conflicts.length} conflicto(s) detectado(s) — revisar a mano, nada se pisó.`);
      }
    })
    .catch((err) => {
      console.error("❌ Error en seedDriverTariffs:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { seedDriverTariffs, TARIFFS_DRIVER };
