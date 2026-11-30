// Reconstrucción PUNTUAL de la semana WYN actual (ver informe "Liquidaciones
// — Cierre de la semana", Parte 2). Uso único: el poller normal solo mira
// "hoy" (+ "ayer" antes de las 03:00 AR) — no alcanza para traer turbo/
// total_cobranza de TODOS los envíos de la semana en curso, que empezaron a
// llegar recién con el nuevo contrato de LightData.
//
// Estrategia (ver análisis en el informe): un día a la vez, EXACTAMENTE con
// runSync() — la misma función que corre el poller cada 5 minutos — nunca
// una llamada de una sola vez con la semana entera. Motivos:
//   1. Nunca duplica: el UPSERT de siempre (ON CONFLICT lightdata_id) hace
//      que reconsultar un día ya sincronizado sea 100% seguro — no crea
//      filas nuevas, solo actualiza lo que cambió (ahora sí, turbo/cobranza).
//   2. Nunca rompe la sincronización futura: NO toca lightdataJob.js ni
//      datesToSync() — el poller recurrente sigue exactamente como estaba.
//      Mañana (25/09) ya cae dentro de "hoy" del ciclo normal, sin tocar
//      nada más. La semana que viene, día por día, como siempre.
//   3. Nunca arriesga un timeout/límite de la API: un pedido de 7 días de
//      una sola vez es una superficie nueva sin probar contra el contrato
//      real de LightData (límite de tamaño de respuesta, timeout de 25s del
//      cliente). Día por día es EXACTAMENTE la misma forma de pedido que ya
//      corre sin problemas cada 5 minutos, ampliada en cantidad de ticks,
//      no en tamaño de cada uno.
const { pool } = require("../../config/database");
const service = require("./lightdataPollerService");
const { todayInTZ, addDays, windowFor } = require("./lightdataJob");

// from/to en formato YYYY-MM-DD (ver informe: semana WYN actual, viernes a
// jueves). to es opcional — por defecto "hoy" en hora Argentina, así que
// corrido mañana automáticamente incluiría el 24 sin tocar el script
// (aunque en la práctica no hace falta: el poller normal ya cubre "hoy").
async function reconstructWeek({ from, to = todayInTZ(), log = console } = {}) {
  if (!from) throw new Error("reconstructWeek requiere 'from' (YYYY-MM-DD)");

  const dates = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);

  log.log(`[reconstruct] Reconstruyendo ${dates.length} día(s): ${dates[0]} a ${dates[dates.length - 1]}`);

  const results = [];
  for (const date of dates) {
    const { fechaDesde, fechaHasta } = windowFor(date);
    try {
      const r = await service.runSync(pool, { fechaDesde, fechaHasta });
      log.log(`[reconstruct] ${date}: recibidos=${r.received} insertados=${r.inserted} actualizados=${r.updated} sin_cambios=${r.unchanged} salteados=${r.skipped} (${r.durationMs}ms)`);
      results.push({ date, ...r });
    } catch (err) {
      log.error(`[reconstruct] ${date}: FALLÓ — ${err.message}`);
      results.push({ date, error: err.message });
    }
  }

  return results;
}

module.exports = { reconstructWeek };

if (require.main === module) {
  const from = process.argv[2];
  const to = process.argv[3];
  if (!from) {
    console.error("Uso: node reconstructCurrentWeek.js YYYY-MM-DD [YYYY-MM-DD hasta, default hoy]");
    process.exit(1);
  }
  reconstructWeek({ from, to })
    .then((results) => {
      const failed = results.filter((r) => r.error);
      console.log(`\n[reconstruct] Terminado: ${results.length - failed.length}/${results.length} día(s) OK`);
      if (failed.length) console.log("[reconstruct] Fallaron:", failed.map((f) => f.date).join(", "));
      return pool.end();
    })
    .catch((err) => {
      console.error("[reconstruct] Error fatal:", err);
      return pool.end().finally(() => process.exit(1));
    });
}
