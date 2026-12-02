#!/usr/bin/env node
// Arma el formulario y la línea base de un día ya trabajado y los guarda
// como JSON (solo lectura sobre la base). Sirve para las pruebas del
// planificador y para alimentar al motor de R2.
//
//   node scripts/planning-dia.js 2026-11-25 [carpeta]   (por defecto ./planning-dias)
//
// Escribe <fecha>.problem.json, <fecha>.real.json y <fecha>.real-eval.json
// (el corrector sobre lo real, sin matriz: cumplimiento, carga, sin km).
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { pool } = require("../config/database");
const { buildFromSnapshot, evaluate } = require("../current/planning");

async function main() {
  const [fecha, carpeta = "planning-dias"] = process.argv.slice(2);
  if (!fecha) throw new Error("Uso: node scripts/planning-dia.js AAAA-MM-DD [carpeta]");
  const { problem, baseline, avisos } = await buildFromSnapshot(pool, fecha);
  fs.mkdirSync(carpeta, { recursive: true });
  const out = (n, v) => fs.writeFileSync(path.join(carpeta, `${fecha}.${n}.json`), JSON.stringify(v, null, 1));
  out("problem", problem);
  out("real", baseline);
  const ev = evaluate(problem, baseline);
  out("real-eval", ev);
  console.log(JSON.stringify({ fecha, envios: problem.envios.length, choferes: problem.choferes.length, avisos, real: ev.real, carga: ev.carga }));
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => pool.end());
