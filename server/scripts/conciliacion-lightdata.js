// Conciliación Legacy -> Current desde la línea de comandos, contra
// cualquier base (por ejemplo, una copia de prod restaurada aparte).
//
//   PGHOST=... PGUSER=... PGPASSWORD=... PGDATABASE=... \
//     node scripts/conciliacion-lightdata.js [--from ISO] [--to ISO] [--csv archivo.csv] [--all]
//
// Sin --from arranca en la activación del sincronizador. Solo lee.

const { Pool } = require("pg");
const fs = require("fs");
const rec = require("../integrations/lightdata/reconciliation");

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };

(async () => {
  const pool = new Pool({ max: 2 });
  try {
    const out = await rec.reconcile(pool, { from: arg("from"), to: arg("to"), all: process.argv.includes("--all") });
    const csv = arg("csv");
    if (csv) fs.writeFileSync(csv, rec.toCsv(out.rows), { mode: 0o600 });
    const { rows, ...summary } = out;
    console.log(JSON.stringify(summary, null, 2));
    if (csv) console.log(`detalle: ${rows.length} filas en ${csv}`);
  } finally {
    await pool.end();
  }
})().catch((err) => { console.error(err); process.exit(1); });
