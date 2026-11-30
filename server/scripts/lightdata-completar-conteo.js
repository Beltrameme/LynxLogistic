// Cuántos envíos completaría la pasada de estados de LightData con los datos
// que LightData informó después del alta (integrations/lightdata/fillMissing.js),
// contra cualquier base (prod con un usuario de solo lectura, o una copia).
//
//   PGHOST=... PGUSER=... PGPASSWORD=... PGDATABASE=... \
//     node scripts/lightdata-completar-conteo.js [--ids 814199,814004]
//
// Recorre el mismo universo que la pasada (repo.openImportedWithLegacy:
// cuenta «LightData», sin cuenta de ML, sin entregar ni cancelar, de los
// últimos 30 días). Solo lee. Imprime totales e ids, nunca datos del comprador.

const { Pool } = require("pg");
const repo = require("../integrations/lightdata/repository");
const { fillableFields, TEXT_FIELDS } = require("../integrations/lightdata/fillMissing");

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };

(async () => {
  const pool = new Pool({ max: 2 });
  const watch = new Set(String(arg("ids") ?? "").split(",").map(Number).filter(Boolean));
  const out = { vistos: 0, a_completar: 0, por_campo: {}, con_direccion_y_coordenadas: 0, ids: [] };
  try {
    let afterId = 0;
    for (;;) {
      const rows = await repo.openImportedWithLegacy(pool, { afterId, limit: 500 });
      if (!rows.length) break;
      const { rows: cur } = await pool.query(
        `SELECT id::int AS id, ${TEXT_FIELDS.join(", ")}, delivery_latitude, delivery_longitude
           FROM public.deliveries WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.delivery_id)]);
      const byId = new Map(cur.map((c) => [c.id, c]));
      for (const row of rows) {
        out.vistos++;
        const fields = fillableFields(byId.get(row.delivery_id) ?? {}, row);
        if (!fields.length) continue;
        out.a_completar++;
        out.ids.push(row.delivery_id);
        for (const f of fields) out.por_campo[f] = (out.por_campo[f] ?? 0) + 1;
        if (fields.includes("direccion") && fields.includes("delivery_latitude")) out.con_direccion_y_coordenadas++;
      }
      afterId = rows[rows.length - 1].delivery_id;
      if (rows.length < 500) break;
    }
    const { ids, ...summary } = out;
    console.log(JSON.stringify(summary, null, 2));
    if (watch.size) {
      const fill = new Set(ids);
      for (const id of watch) console.log(`${id}: ${fill.has(id) ? "se completa" : "no entra (completo, cerrado, fuera de la ventana o no es de LightData)"}`);
    } else {
      console.log(`ids: ${ids.join(",")}`);
    }
  } finally {
    await pool.end();
  }
})().catch((err) => { console.error(err.message); process.exit(1); });
