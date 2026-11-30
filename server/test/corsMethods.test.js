// Bug real (Sistema → Sugerencias y errores, reportado 2026-10-25): marcar
// revisado/resuelto/descartado fallaba con «Sin conexión con el servidor».
// Causa: PATCH /v2/feedback/:id no estaba en corsOptions.methods (index.js)
// — el navegador manda preflight para PATCH+Content-Type:application/json,
// ve que PATCH no está en Access-Control-Allow-Methods, bloquea la
// respuesta real y fetch() tira un TypeError (que el frontend interpreta
// como error de conexión, no como un error de permisos o de servidor).
// GET funcionaba porque una request simple no dispara preflight.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

test("CORS: corsOptions.methods incluye PATCH (lo usa /v2/feedback/:id para cambiar estado)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  const m = src.match(/const corsOptions = \{[\s\S]*?methods:\s*\[([^\]]*)\]/);
  assert.ok(m, "no se encontró corsOptions.methods en index.js");
  const methods = m[1].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, ""));
  assert.ok(methods.includes("PATCH"), `corsOptions.methods debe incluir PATCH, tiene: ${methods.join(", ")}`);
});
