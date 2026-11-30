// Fase 7.2 (simplificación definitiva de Store Tokens, 11-nov) -- script
// PREPARADO para la activación productiva, NO ejecutado todavía contra
// ninguna base real. auth/middleware.js ya no lee `external_token` para
// nada (sin fallback legacy) -- este script es la limpieza de los datos
// viejos que quedaron ahí, una vez que cada integrador real recibió su
// credencial nueva (ver informe de Fase 7.2, sección I: "Activación
// productiva").
//
// NO borra la columna `external_token` (eso queda para una fase
// posterior, una vez confirmado que nada la necesita). Solo pone en NULL
// el valor viejo -- ya inerte para autenticar, esto es higiene de datos,
// no un cambio de comportamiento.
//
//   node scripts/invalidate-legacy-store-tokens.js [--apply] [--only-without-hash]
//
// Sin --apply: dry-run, solo reporta cuántas filas afectaría.
// --only-without-hash: limita la limpieza a Stores que NUNCA llegaron a
//   autenticar bajo el esquema de hash (external_token_hash IS NULL) --
//   útil si se quiere conservar, por las dudas, el texto plano de Stores
//   que SÍ ya tienen una credencial nueva vigente, durante una primera
//   corrida más conservadora. Sin esta bandera, limpia TODO lo que haya
//   en `external_token`, sin importar si ya tiene hash o no (el objetivo
//   final: la columna legacy queda enteramente vacía).
//
// Nunca imprime ningún valor de token, solo conteos y ids de Store.
require("dotenv").config();
const { pool } = require("../config/database");

const APPLY = process.argv.includes("--apply");
const ONLY_WITHOUT_HASH = process.argv.includes("--only-without-hash");

(async () => {
  try {
    const where = ONLY_WITHOUT_HASH
      ? "external_token IS NOT NULL AND external_token_hash IS NULL"
      : "external_token IS NOT NULL";
    const pending = await pool.query(`SELECT id, active FROM public.store_data WHERE ${where}`);

    if (!APPLY) {
      console.log(JSON.stringify({
        ok: true, dry_run: true, pending: pending.rows.length,
        pending_activas: pending.rows.filter((r) => r.active).length,
        message: "pasá --apply para escribir de verdad",
      }, null, 2));
      return;
    }

    const result = await pool.query(`UPDATE public.store_data SET external_token = NULL WHERE ${where}`);
    console.log(JSON.stringify({ ok: true, invalidated: result.rowCount }, null, 2));
  } finally {
    await pool.end();
  }
})().catch((err) => { console.error(err); process.exit(1); });
