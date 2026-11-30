// Envíos > Lista legacy: filtro de rango de fechas (ver "LYNX — Bloque
// final: limpieza fixtures + filtro fechas Legacy + ranking Choferes", y
// la corrección posterior en "LYNX — LightData vs Lista Legacy, 05/10").
// Usa fecha_colecta (timezone-aware vía parseFechaEstado/toOperationalParts
// en performance.periods.js) — el mismo campo que consultamos al pedirle
// a Lightdata por "Fecha Colecta" (GET /externa/envios-colectados). ANTES
// filtraba por fecha_estado — eso era la causa raíz real de una
// discrepancia confirmada contra producción: un envío Directo/TN
// colectado días antes y recién resuelto hoy aparecía en "Hoy" de Lista
// Legacy, aunque Lightdata nunca lo cuente bajo Fecha Colecta de hoy.
// Inserta envíos sintéticos reales en legacy.envios (misma tabla, sin
// mocks) para probar el filtro end-to-end contra Postgres.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const repo = require("../legacy/enviosList.repository");
const enviosListRoutes = require("../legacy/enviosList.routes");

let dbAvailable = true;
let server;
let base;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.headers.authorization = `Bearer ${jwt.sign({ id: 1, rol: "ADMIN" }, process.env.JWT_SECRET || "dev-secret-change-me")}`;
    next();
  });
  app.use(verifyToken);
  app.use("/v1/envios-legacy", enviosListRoutes);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
});

function authFetch(path) {
  const token = jwt.sign({ id: 1, rol: "ADMIN" }, process.env.JWT_SECRET || "dev-secret-change-me");
  return fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
}

test("listEnvios - rango from/to inclusivo filtra por fecha_colecta operativa, no por fecha_estado/fecha_venta/last_synced_at", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const storeName = `TEST RANGE STORE ${stamp}`;
  const base9025 = 899000000 + (stamp % 90000);
  const ids = [base9025, base9025 + 1, base9025 + 2];
  try {
    // 25/09 23:00 ART = 26/09 02:00Z; 01/10 12:00 ART = 01/10 15:00Z; 02/10 12:00 ART = 02/10 15:00Z.
    // fecha_estado se deja igual para los 3 (una fecha cualquiera, lejana)
    // para probar explícitamente que el filtro YA NO mira esa columna.
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_colecta, fecha_estado, fecha_venta, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9), ($10,$2,$3,$4,$11,$6,$7,$12,$9), ($13,$2,$3,$4,$14,$6,$7,$15,$9)`,
      [
        ids[0], storeName, `testrangecadete${stamp}`, "1002", "2026-09-26T02:00:00.000Z", "2099-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", `TEST-RANGE-${ids[0]}`, "MercadoLibre",
        ids[1], "2026-10-01T15:00:00.000Z", `TEST-RANGE-${ids[1]}`,
        ids[2], "2026-10-02T15:00:00.000Z", `TEST-RANGE-${ids[2]}`,
      ]
    );

    // Rango 25/09 -> 01/10 (como pide el ejemplo del pedido): incluye los
    // dos primeros (25/09 y 01/10, límites inclusivos), excluye el 02/10.
    const inRange = await repo.listEnvios({ cliente: storeName, from: "2026-09-25", to: "2026-10-01", pageSize: 50 });
    const trackingsInRange = inRange.items.map((i) => i.numero_tracking);
    assert.ok(trackingsInRange.includes(`TEST-RANGE-${ids[0]}`), "25/09 (fecha_colecta) debe entrar (límite 'from' inclusivo)");
    assert.ok(trackingsInRange.includes(`TEST-RANGE-${ids[1]}`), "01/10 (fecha_colecta) debe entrar (límite 'to' inclusivo)");
    assert.ok(!trackingsInRange.includes(`TEST-RANGE-${ids[2]}`), "02/10 (fecha_colecta) debe quedar afuera del rango 25/09-01/10");

    // Sin rango: deben aparecer los 3 (comportamiento actual preservado).
    const noRange = await repo.listEnvios({ cliente: storeName, pageSize: 50 });
    assert.equal(noRange.items.length, 3, "sin from/to, el comportamiento actual no cambia");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
  }
});

test("listEnvios - combina rango de fechas (fecha_colecta) + filtro de estado existente con AND", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const storeName = `TEST RANGE AND STORE ${stamp}`;
  const base9026 = 899100000 + (stamp % 90000);
  const ids = [base9026, base9026 + 1];
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_colecta, estado, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,'Entregado',$6,$7), ($8,$2,$3,$4,$5,'Cancelado',$9,$7)`,
      [ids[0], storeName, `testrangeandcadete${stamp}`, "1002", "2026-09-26T02:00:00.000Z", `TEST-RANGE-AND-${ids[0]}`, "MercadoLibre", ids[1], `TEST-RANGE-AND-${ids[1]}`]
    );

    // "estado" ahora es la categoría canónica (ítem 8b: multiselect por
    // classifyOperationalStatus, no texto crudo) — ver
    // enviosListEstadoAndOrder.test.js para la cobertura dedicada del
    // multiselect y del fix del bug ILIKE.
    const result = await repo.listEnvios({ cliente: storeName, from: "2026-09-25", to: "2026-09-30", estado: "DELIVERED", pageSize: 50 });
    const trackings = result.items.map((i) => i.numero_tracking);
    assert.ok(trackings.includes(`TEST-RANGE-AND-${ids[0]}`), "Entregado dentro del rango debe aparecer");
    assert.ok(!trackings.includes(`TEST-RANGE-AND-${ids[1]}`), "Cancelado debe quedar afuera por el filtro de estado (AND), aunque esté en el rango");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
  }
});

test("listEnvios - un envío colectado un día y resuelto (fecha_estado) días después NO entra en el filtro del día de resolución (caso real Directo/TN confirmado en producción)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const storeName = `TEST SPILLOVER STORE ${stamp}`;
  const id = 899200000 + (stamp % 90000);
  try {
    // Colectado 02/10 (16:23 ART = 19:23Z), resuelto ("Entregado") 05/10
    // (09:40 ART = 12:40Z) — el patrón real encontrado en la auditoría:
    // origen TN, fecha_colecta muy anterior a fecha_estado.
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_colecta, fecha_estado, estado, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,$6,'Entregado',$7,'TN')`,
      [id, storeName, `testspillovercadete${stamp}`, "1002", "2026-10-02T19:23:00.000Z", "2026-10-05T12:40:00.000Z", `TEST-SPILLOVER-${id}`]
    );

    const filtradoPorColecta = await repo.listEnvios({ cliente: storeName, from: "2026-10-05", to: "2026-10-05", pageSize: 50 });
    assert.equal(
      filtradoPorColecta.items.length,
      0,
      "NO debe aparecer bajo el filtro '05/10' aunque su fecha_estado sea 05/10 — no fue colectado ese día"
    );

    const filtradoPorColectaReal = await repo.listEnvios({ cliente: storeName, from: "2026-10-02", to: "2026-10-02", pageSize: 50 });
    assert.equal(
      filtradoPorColectaReal.items.length,
      1,
      "SÍ debe aparecer bajo el filtro '02/10' — es su verdadera fecha_colecta"
    );
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [id]);
  }
});

test("GET /v1/envios-legacy - rechaza from/to con formato inválido y from > to", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const resBadFrom = await authFetch("/v1/envios-legacy?from=2026-13-40&to=2026-10-01");
  assert.equal(resBadFrom.status, 400);

  const resInverted = await authFetch("/v1/envios-legacy?from=2026-10-01&to=2026-09-25");
  assert.equal(resInverted.status, 400);

  const resOk = await authFetch("/v1/envios-legacy?from=2026-09-25&to=2026-10-01&pageSize=1");
  assert.equal(resOk.status, 200);
});
