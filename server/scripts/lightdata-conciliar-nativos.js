// Conciliación de envíos nativos (External API / panel) con su gemelo de
// LightData, desde la línea de comandos. Es la misma pasada que corre sola
// cada 5 minutos con la de estados (integrations/lightdata/nativeTwin.js);
// esto sirve para ver qué haría y para ponerse al día con los envíos viejos.
//
//   PGHOST=... PGUSER=... PGPASSWORD=... PGDATABASE=... \
//     node scripts/lightdata-conciliar-nativos.js [--dias 15] [--aplicar]
//
// Sin --aplicar SOLO LEE (sesión de solo lectura): lista los vínculos que
// crearía, los ambiguos, los que no tienen gemelo y qué estado tomaría cada
// nativo. Con --aplicar vincula y copia los estados.

const { Pool } = require("pg");
const twins = require("../integrations/lightdata/nativeTwin");

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const APPLY = process.argv.includes("--aplicar");
const DAYS = Number(arg("dias")) || twins.DEFAULT_LOOKBACK_DAYS;

async function ensayo(pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const hasTable = (await client.query(`SELECT to_regclass('public.native_lightdata_links') IS NOT NULL AS ok`)).rows[0].ok;
    if (!hasTable) console.log("(la tabla native_lightdata_links todavía no existe: falta correr la migración; el ensayo sigue igual)");
    const plan = await twins.planLinks(client, { lookbackDays: DAYS, links: hasTable });
    console.log(`nativos abiertos sin vínculo (últimos ${DAYS} días): ${plan.natives}`);
    console.log(`\nvincularía (${plan.matches.length}):`);
    for (const m of plan.matches) console.log(`  ${m.deliveryId} ↔ gemelo ${m.twinId} (LightData ${m.lightdataId}) por ${m.rule}`);
    console.log(`\nambiguos, para revisar (${plan.ambiguous.length}):`);
    for (const a of plan.ambiguous) console.log(`  ${a.deliveryId}: candidatos ${a.candidates.join(", ")}`);
    console.log(`\nsin gemelo todavía (${plan.unmatched.length}): ${plan.unmatched.join(", ")}`);

    // Estado que tomaría cada nativo: los vínculos que ya existen más los nuevos.
    const existing = hasTable ? await twins.openLinks(client, { limit: 5000 }) : [];
    const fresh = plan.matches.length ? (await client.query(
      `SELECT m.delivery_id::int AS delivery_id, m.lightdata_id::text AS lightdata_id,
              ds.ops_status, ds.shelf_id, ds.status,
              EXISTS (SELECT 1 FROM public.route_stop_deliveries x WHERE x.delivery_id = m.delivery_id) AS has_route,
              e.lightdata_id AS legacy_id, e.estado, e.estado_ml, e.fecha_colecta
         FROM UNNEST($1::bigint[], $2::bigint[]) AS m(delivery_id, lightdata_id)
         JOIN public.delivery_status ds ON ds.delivery_id = m.delivery_id
         LEFT JOIN legacy.envios e ON e.lightdata_id = m.lightdata_id`,
      [plan.matches.map((m) => m.deliveryId), plan.matches.map((m) => m.lightdataId)]
    )).rows : [];
    const all = [...existing, ...fresh].sort((a, b) => a.delivery_id - b.delivery_id);
    console.log(`\nestado (${all.length} vinculados o por vincular):`);
    for (const l of all) {
      const p = twins.mirrorPlan(l);
      const what = p.steps.length ? `${l.ops_status} → ${p.steps.join(" → ")}` : `${l.ops_status} (${p.reason})`;
      console.log(`  ${l.delivery_id}  LightData «${l.estado ?? "-"}»  ${what}`);
    }
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
  console.log("\nensayo: no se escribió nada. Para aplicar: --aplicar");
}

(async () => {
  const pool = new Pool({ max: 2 });
  try {
    if (!APPLY) { await ensayo(pool); return; }
    const link = await twins.linkPass(pool, { lookbackDays: DAYS });
    const mirror = await twins.mirrorPass(pool);
    console.log(JSON.stringify({ link, mirror }, null, 2));
  } finally {
    await pool.end();
  }
})().catch((err) => { console.error(err); process.exit(1); });
