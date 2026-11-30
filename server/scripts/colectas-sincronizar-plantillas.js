// Corrida única (26-nov-2026): deja los recorridos futuros de TODAS las
// colectas habituales iguales a su plantilla, con la misma regla que al
// guardar una colecta (templateService.syncFutureRoutes, sin «force»: lo
// editado a mano para un día se respeta). Sirve para lo que quedó desfasado
// antes del arreglo: recorridos con tiendas u hora viejas, y recorridos de
// colectas o salidas ya dadas de baja.
//
//   PGHOST=... PGUSER=... PGPASSWORD=... PGDATABASE=... \
//     node scripts/colectas-sincronizar-plantillas.js            # prueba: muestra qué haría y no guarda nada
//     node scripts/colectas-sincronizar-plantillas.js --aplicar  # lo hace
//
// Cada colecta va en su propia transacción. No avisa a nadie: lo que cambió
// queda con la confirmación pendiente y sin aviso, y el job de rondas les
// avisa a los choferes de hoy y de mañana en su próxima pasada, como siempre.
// De lo eliminado que tenía chofer, la salida lo marca para avisarle a mano.

const { Pool } = require("pg");
const tpl = require("../current/routes/templateService");

const APLICAR = process.argv.includes("--aplicar");

(async () => {
  const pool = new Pool({ max: 2 });
  const total = { colectas: 0, actualizados: 0, eliminados: 0, sin_tocar: 0, a_reavisar: 0 };
  try {
    const { rows: templates } = await pool.query(
      `SELECT t.id::int AS id, t.name, t.active FROM public.route_templates t
        WHERE EXISTS (SELECT 1 FROM public.routes r WHERE r.template_id = t.id AND r.type = 'PICKUP'
                       AND r.status IN ('PLANNED','ASSIGNED') AND r.scheduled_date >= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)
        ORDER BY t.active DESC, t.name`
    );
    for (const t of templates) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const r = await tpl.syncFutureRoutes(client, t.id, { actor: "sincronizacion-26nov" });
        await client.query(APLICAR ? "COMMIT" : "ROLLBACK");
        if (!r.updated.length && !r.removed.length && !r.skipped.length) continue;
        total.colectas++;
        total.actualizados += r.updated.length;
        total.eliminados += r.removed.length;
        total.sin_tocar += r.skipped.length;
        total.a_reavisar += r.renotify.length;
        console.log(`\n#${t.id} «${t.name}»${t.active ? "" : " (inactiva)"}`);
        for (const u of r.updated) console.log(`  actualizado  ${u.scheduled_date} #${u.id}: ${u.changes.join(", ")}`);
        for (const x of r.removed) console.log(`  eliminado    ${x.scheduled_date} #${x.id}: ${x.reason}${x.driver_id ? ` · tenía chofer (driver_id ${x.driver_id}): avisarle` : ""}`);
        for (const x of r.skipped) console.log(`  sin tocar    ${x.scheduled_date} #${x.id}: ${x.reason}`);
      } catch (err) {
        try { await client.query("ROLLBACK"); } catch {}
        console.error(`\n#${t.id} «${t.name}»: ERROR ${err?.message ?? err} (no se cambió nada de esta colecta)`);
      } finally {
        client.release();
      }
    }
    console.log(`\n${APLICAR ? "APLICADO" : "PRUEBA (no se guardó nada; repetir con --aplicar)"}:`, total);
  } finally {
    await pool.end();
  }
})();
