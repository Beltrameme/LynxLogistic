// Reset DB (ver informe "LYNX — Fase 1.2.9"): deleteLegacyData() debe
// vaciar ÚNICAMENTE legacy.envios — nunca legacy.driver_status/devices/
// users. A propósito NO se ejecuta la función acá (TRUNCATE real sobre
// legacy.envios, ~21k filas reales en este entorno — el usuario pidió
// explícitamente no correr Reset DB durante esta auditoría): se verifica
// el alcance exacto leyendo el texto de la sentencia SQL real que
// deleteLegacyData() ejecuta, tomado directamente del código fuente.
const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("fs");
const path = require("path");

test("deleteLegacyData - el TRUNCATE alcanza únicamente legacy.envios (lectura del código fuente, sin ejecutar nada)", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "config", "database.js"), "utf8");
  const fnStart = source.indexOf("const deleteLegacyData");
  assert.ok(fnStart !== -1, "deleteLegacyData debe existir en config/database.js");
  const fnBody = source.slice(fnStart, fnStart + 800);

  const truncateMatch = fnBody.match(/TRUNCATE TABLE\s+([^;]+);/);
  assert.ok(truncateMatch, "deleteLegacyData debe ejecutar un TRUNCATE TABLE");
  const tables = truncateMatch[1].split(",").map((t) => t.trim());

  assert.deepEqual(tables, ["legacy.envios"], "el TRUNCATE debe alcanzar únicamente legacy.envios — nunca driver_status/devices/users ni ninguna otra tabla");
});
