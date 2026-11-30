// Performance por Driver — Incidencias Flex vs Otras (ver auditoría "LYNX —
// Auditoría integral pre-liquidación", secciones 2/3). Mismo `incident` que
// ya calculaba performance.service.js (classifyEstado), partido por origen
// contra el MISMO set que ya excluye Directo/TN de Premio Elite — nunca una
// reclasificación nueva. Contra Postgres real (mismo patrón que el resto de
// la suite): inserta filas sintéticas de legacy.envios para un cadete único
// y verifica el desglose.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { getAdminPerformance } = require("../legacy/performance/performance.service");
const { argentinaTodayDate, formatDateKey } = require("../legacy/performance/performance.periods");

let dbAvailable = true;
test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});
test.after(async () => {
  await pool.end();
});

test("getAdminPerformance - driverRows separa incidentsFlex de incidentsOther (Directo/TN) sin tocar `incidents` combinado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const stamp = Date.now();
  const cadete = `testperfincidents${stamp}`;
  const todayKey = formatDateKey(argentinaTodayDate());
  const baseId = 899200001 + (stamp % 50000);
  const ids = [baseId, baseId + 1, baseId + 2];

  try {
    // Mismo cadete, mismo día, 3 incidencias ("Nadie en el domicilio" ->
    // absent -> incident=true vía classifyEstado): 1 MercadoLibre (Flex),
    // 1 Directo, 1 TN.
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_estado, estado, numero_tracking, origen, fecha_colecta)
       VALUES
       ($1,'TEST PERF STORE',$4,'1001','${todayKey} 10:00:00','Nadie en el domicilio','TEST-PERF-FLEX','MercadoLibre','${todayKey} 09:00:00'),
       ($2,'TEST PERF STORE',$4,'1001','${todayKey} 10:00:00','Nadie en el domicilio','TEST-PERF-DIRECTO','Directo','${todayKey} 09:00:00'),
       ($3,'TEST PERF STORE',$4,'1001','${todayKey} 10:00:00','Nadie en el domicilio','TEST-PERF-TN','TN','${todayKey} 09:00:00')`,
      [ids[0], ids[1], ids[2], cadete]
    );

    const result = await getAdminPerformance("custom", { from: todayKey, to: todayKey });
    const driverRow = result.drivers.find((r) => r.cadete === cadete);
    assert.ok(driverRow, "el cadete de prueba debe aparecer en drivers");
    assert.equal(driverRow.incidents, 3, "el total combinado sigue igual que siempre (compatibilidad)");
    assert.equal(driverRow.incidentsFlex, 1, "solo la fila MercadoLibre es Incidencia Flex");
    assert.equal(driverRow.incidentsOther, 2, "Directo + TN son 'Otras incidencias', nunca Flex");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
  }
});
