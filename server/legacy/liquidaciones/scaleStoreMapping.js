// Escala legacy_store_map a TODOS los nombre_fantasia de legacy.envios, no
// solo el piloto Love Is Back / PPB (ver seedPilot.js, que sigue siendo la
// fuente de la config COMERCIAL confirmada de esos dos — esto no la toca).
//
// Reglas duras (pedidas explícitamente):
//   - Matching EXACTO, nunca fuzzy: cada nombre_fantasia (TRIM) se audita
//     por separado.
//   - Un nombre que representa "claramente" un cliente independiente (sin
//     variantes candidatas) se resuelve solo: se crea (o reutiliza) un
//     Store con ese mismo nombre y se crea el mapeo 1:1. Sin tarifa, sin
//     descuento, sin CUIT/dirección/seller — nada de eso se inventa.
//   - Un nombre que comparte "base" con otro nombre NO mapeado todavía
//     (mismo texto + sufijo " <número>", el patrón ya confirmado para Love
//     Is Back: "X", "X 1", "X 2") es AMBIGUO: ninguno de los miembros del
//     grupo se mapea ni se crea Store acá. Quedan reportados como
//     REQUIERE_CONFIRMACION_MAPPING y siguen apareciendo como "sin mapear"
//     hasta que un humano confirme si son el mismo cliente o no.
//   - Nada de esto toca Love Is Back ni PPB: sus nombres ya están mapeados
//     (legacy_store_map los excluye de este proceso automáticamente).
//
// Ejecutable directo: node legacy/liquidaciones/scaleStoreMapping.js
// También exporta las piezas para poder usarse desde un test.

function computeBase(name) {
  return name.replace(/\s+\d+$/, "").trim();
}

// Solo lectura: arma el panorama completo (para el reporte) sin escribir
// nada. Acepta pool o un client ya abierto (misma conexión que un run
// transaccional, si corresponde).
async function auditLegacyNames(queryable) {
  const distinct = await queryable.query(
    `SELECT TRIM(nombre_fantasia) AS name, count(*)::int AS envios
       FROM legacy.envios
      WHERE nombre_fantasia IS NOT NULL AND TRIM(nombre_fantasia) <> ''
      GROUP BY TRIM(nombre_fantasia)
      ORDER BY 1`
  );
  const mappedRows = await queryable.query(`SELECT legacy_nombre_fantasia FROM public.legacy_store_map`);
  const mappedSet = new Set(mappedRows.rows.map((r) => r.legacy_nombre_fantasia));

  const unmapped = distinct.rows.filter((r) => !mappedSet.has(r.name));

  // Colisión de mayúsculas/minúsculas: dos strings crudos distintos que
  // normalizan al mismo nombre en upper-case. Tratarlas como ambiguas
  // también (no se auto-mapea ninguna) — el matching es EXACTO, así que dos
  // capitalizaciones del "mismo" nombre no se asumen iguales sin confirmar.
  const byUpper = new Map();
  for (const r of unmapped) {
    const key = r.name.toUpperCase();
    if (!byUpper.has(key)) byUpper.set(key, []);
    byUpper.get(key).push(r.name);
  }
  const caseCollisionNames = new Set(
    [...byUpper.values()].filter((names) => new Set(names).size > 1).flat()
  );

  const baseGroups = new Map();
  for (const r of unmapped) {
    if (caseCollisionNames.has(r.name)) continue; // ya va a REQUIERE_CONFIRMACION por otra vía
    const base = computeBase(r.name);
    if (!baseGroups.has(base)) baseGroups.set(base, []);
    baseGroups.get(base).push(r.name);
  }
  const ambiguousGroups = [...baseGroups.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([base, names]) => ({ base, names: names.sort() }));
  const ambiguousNames = new Set(ambiguousGroups.flatMap((g) => g.names));

  const unambiguous = unmapped.filter((r) => !caseCollisionNames.has(r.name) && !ambiguousNames.has(r.name));

  return {
    totalDistinct: distinct.rows.length,
    alreadyMapped: mappedSet.size,
    unmappedCount: unmapped.length,
    ambiguousGroups,
    caseCollisions: [...byUpper.values()].filter((names) => new Set(names).size > 1),
    unambiguous, // [{ name, envios }] -> se resuelven solos
  };
}

// Crea (o reutiliza) un Store 1:1 por cada nombre "unambiguous" y su
// mapeo. Transaccional. Devuelve el mismo shape de reporte que seedPilot.js
// para poder combinarlos en el reporte final.
async function scaleStoreMapping(pool, { actor = null } = {}) {
  const client = await pool.connect();
  const report = { stores: [], storeMap: [], ambiguousGroups: [], skipped: [] };
  try {
    await client.query("BEGIN");
    const audit = await auditLegacyNames(client);
    report.ambiguousGroups = audit.ambiguousGroups;

    for (const { name } of audit.unambiguous) {
      const existingStore = await client.query(
        `SELECT id, tarifa_id FROM public.store_data WHERE nombre_fantasia = $1`,
        [name]
      );

      let storeId;
      if (existingStore.rows.length === 0) {
        const inserted = await client.query(
          `INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, NULL) RETURNING id`,
          [name]
        );
        storeId = inserted.rows[0].id;
        report.stores.push({ nombre_fantasia: name, id: storeId, action: "created" });
      } else {
        storeId = existingStore.rows[0].id;
        report.stores.push({ nombre_fantasia: name, id: storeId, action: "reused" });
      }

      const existingMap = await client.query(
        `SELECT store_id FROM public.legacy_store_map WHERE legacy_nombre_fantasia = $1`,
        [name]
      );
      if (existingMap.rows.length === 0) {
        await client.query(
          `INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id, mapped_by, mapped_at)
           VALUES ($1, $2, $3, NOW())`,
          [name, storeId, actor]
        );
        report.storeMap.push({ legacy_nombre_fantasia: name, store_id: storeId, action: "created" });
      } else {
        report.storeMap.push({ legacy_nombre_fantasia: name, store_id: storeId, action: "reused" });
      }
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
  (async () => {
    const before = await auditLegacyNames(pool);
    console.log("=== ANTES ===");
    console.log(JSON.stringify(before, null, 2));

    const report = await scaleStoreMapping(pool);
    console.log("=== RESULTADO ===");
    console.log(JSON.stringify(report, null, 2));

    const after = await auditLegacyNames(pool);
    console.log("=== DESPUÉS ===");
    console.log({
      totalDistinct: after.totalDistinct,
      alreadyMapped: after.alreadyMapped,
      unmappedCount: after.unmappedCount,
      ambiguousGroupsCount: after.ambiguousGroups.length,
    });
  })()
    .catch((err) => {
      console.error("❌ Error en scaleStoreMapping:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { auditLegacyNames, scaleStoreMapping, computeBase };
