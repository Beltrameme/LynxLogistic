// finance_access sobre los endpoints de descarga de Liquidaciones (Excel
// individual y masivo): HTTP real contra un Express mínimo montando el
// router real, mismo patrón usado para validar el resto de Liquidaciones
// (ver también tests/permits-db.integration.test.js para el middleware en
// sí). Se saltea entero sin DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const JSZip = require("jszip");
const { pool } = require("../config/database");
const { withRoleUser } = require("./helpers/roleUser");
const { verifyToken } = require("../auth/middleware");
const LegacyLiquidaciones = require("../legacy/liquidaciones/liquidaciones.routes");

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
  app.use("/v1/liquidaciones", verifyToken, LegacyLiquidaciones);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
  await pool.end();
});

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}

// Admin AISLADO propio (no el user_id=1 compartido): togglear finance_access
// del admin real de desarrollo es racy cuando node:test corre archivos en
// paralelo — otro archivo puede restaurarlo antes de que este request salga
// (causa real de "1 fail" intermitentes vistos en corridas anteriores).
async function withUnauthorizedAdmin(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `test-no-finance-export-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, FALSE, FALSE, FALSE, FALSE)`, [userId]);
  try {
    await fn(userId);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
}

test("export individual - sin finance_access, un ADMIN recibe 403 (no puede descargar)", async (t) => {
  await withUnauthorizedAdmin(t, async (userId) => {
    const token = sign({ id: userId, rol: "ADMIN" });
    const res = await fetch(`${base}/v1/liquidaciones/clientes/1/export`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403);
  });
});

test("export masivo - sin finance_access, un ADMIN recibe 403 (no puede descargar)", async (t) => {
  await withUnauthorizedAdmin(t, async (userId) => {
    const token = sign({ id: userId, rol: "ADMIN" });
    const res = await fetch(`${base}/v1/liquidaciones/clientes/export`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403);
  });
});

test("export individual - un DRIVER nunca puede descargar aunque adivine la URL", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  await withRoleUser("DRIVER", async (id) => {
    const res = await fetch(`${base}/v1/liquidaciones/clientes/1/export`, { headers: { Authorization: `Bearer ${sign({ id, rol: "DRIVER" })}` } });
    assert.equal(res.status, 403);
  });
});

test("export masivo - un DRIVER nunca puede descargar aunque adivine la URL", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  await withRoleUser("DRIVER", async (id) => {
    const res = await fetch(`${base}/v1/liquidaciones/clientes/export`, { headers: { Authorization: `Bearer ${sign({ id, rol: "DRIVER" })}` } });
    assert.equal(res.status, 403);
  });
});

test("export individual - un ADMIN CON finance_access sí puede descargar (xlsx real)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const token = sign({ id: 1, rol: "ADMIN" });

  const individual = await fetch(`${base}/v1/liquidaciones/clientes/1/export`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(individual.status, 200);
  assert.equal(individual.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(individual.headers.get("content-disposition") || "", /attachment; filename=/);
});

// Masivo = ZIP con un .xlsx por Store (ver informe "Sprint Operativo —
// cierre", Parte 3) — nunca más un único .xlsx multi-hoja.
test("export masivo - un ADMIN CON finance_access descarga un ZIP real, con un .xlsx por Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const token = sign({ id: 1, rol: "ADMIN" });

  const bulk = await fetch(`${base}/v1/liquidaciones/clientes/export`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.headers.get("content-type"), "application/zip");
  assert.match(bulk.headers.get("content-disposition") || "", /attachment; filename=.*\.zip/);

  const buf = Buffer.from(await bulk.arrayBuffer());
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files);
  assert.ok(names.length > 0, "el ZIP debe traer al menos un Store");
  assert.ok(names.every((n) => n.endsWith(".xlsx")), "cada entrada del ZIP es un .xlsx");
});

test("export masivo - una sola pasada de datos: no consulta legacy.envios una vez por Store (sin N+1)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  // repository.fetchEnviosForWindow es la consulta cara (trae toda la
  // ventana de legacy.envios). liquidaciones.service.js la llama siempre
  // como `repository.fetchEnviosForWindow(...)` (property access), así que
  // parchearla acá SÍ la intercepta — a diferencia de una función
  // desestructurada/local, que no se vería afectada por este parche.
  const repository = require("../legacy/liquidaciones/liquidaciones.repository");
  const original = repository.fetchEnviosForWindow;
  let calls = 0;
  repository.fetchEnviosForWindow = async (...args) => {
    calls += 1;
    return original(...args);
  };
  try {
    const token = sign({ id: 1, rol: "ADMIN" });
    const res = await fetch(`${base}/v1/liquidaciones/clientes/export`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    assert.equal(calls, 1, "el export masivo debe traer la ventana de legacy.envios UNA sola vez, sin importar cuántos Stores tenga (~186 hoy)");
  } finally {
    repository.fetchEnviosForWindow = original;
  }
});

// Descarga histórica masiva (ver informe "LYNX — Última ronda de
// Liquidaciones — descarga histórica masiva", Parte 2): para una semana
// YA CERRADA, el ZIP tiene que reconstruirse EXCLUSIVAMENTE desde
// settlement_period_snapshot.store_priced — nunca recalcular contra
// legacy.envios/tarifas/descuentos actuales. Contra un período real ya
// congelado: pedirlo dos veces no debe crear una segunda fila de snapshot
// ni cambiar su created_at, y el total de un Store dentro del ZIP tiene
// que coincidir exactamente con getClienteDetail para ese mismo período
// (mismo snapshot, mismo consumidor que el detalle individual).
test("export masivo - ?period=<semana cerrada> reconstruye el ZIP histórico exclusivamente desde settlement_period_snapshot, sin recalcular", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const periodRow = await pool.query(`SELECT period_key FROM public.settlement_periods WHERE status = 'CLOSED' ORDER BY starts_on DESC LIMIT 1`);
  if (periodRow.rows.length === 0) return t.skip("No hay ninguna semana cerrada en este entorno todavía");
  const periodKey = periodRow.rows[0].period_key;

  const before = await pool.query(`SELECT created_at FROM public.settlement_period_snapshot WHERE period_key = $1`, [periodKey]);
  if (before.rows.length === 0) return t.skip("Esta semana cerrada todavía no tiene snapshot (ningún consumidor la pidió todavía)");

  const token = sign({ id: 1, rol: "ADMIN" });
  const res = await fetch(`${base}/v1/liquidaciones/clientes/export?period=${encodeURIComponent(periodKey)}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files);
  assert.ok(names.length > 0, "el ZIP histórico debe traer al menos un Store");

  const after = await pool.query(`SELECT created_at FROM public.settlement_period_snapshot WHERE period_key = $1`, [periodKey]);
  assert.equal(after.rows[0].created_at.getTime(), before.rows[0].created_at.getTime(), "pedir el ZIP histórico no debe re-congelar el período (created_at intacto)");
  const countCheck = await pool.query(`SELECT count(*) FROM public.settlement_period_snapshot WHERE period_key = $1`, [periodKey]);
  assert.equal(countCheck.rows[0].count, "1", "nunca una segunda fila de snapshot para el mismo período");

  const service = require("../legacy/liquidaciones/liquidaciones.service");
  const { clients, detailByStoreId } = await service.getClientesWithDetails(periodKey);
  const someClient = clients.find((c) => detailByStoreId.get(String(c.storeId))?.deliveries.length > 0) || clients[0];
  const someDetail = detailByStoreId.get(String(someClient.storeId));
  const ExcelJS = require("exceljs");
  // buildClienteWorkbook nombra la única hoja como safeSheetName(storeName):
  // recorrer el ZIP hasta encontrar el workbook cuya hoja se llama así.
  let matchedTotal = null;
  for (const name of names) {
    const wbBuf = await zip.files[name].async("nodebuffer");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(wbBuf);
    const sheet = wb.worksheets.find((s) => s.name === someClient.storeName || s.name.startsWith(someClient.storeName.slice(0, 28)));
    if (!sheet) continue;
    const rows = [];
    sheet.eachRow((r) => rows.push(r.values.slice(1)));
    const totalRow = rows.find((r) => typeof r[0] === "string" && r[0].toUpperCase().includes("TOTAL"));
    matchedTotal = totalRow ? totalRow[1] : undefined;
    break;
  }
  assert.notEqual(matchedTotal, null, `el ZIP histórico debe incluir un .xlsx con la hoja de ${someClient.storeName}, leído del mismo snapshot que getClientesWithDetails`);
  assert.equal(Number(matchedTotal), Number(someDetail.summary.total ?? someDetail.summary.totalFinal ?? someClient.total), "el Total del ZIP histórico coincide con getClientesWithDetails para el mismo período (mismo snapshot)");
});

// --- Caja (ver informe "Sprint Operativo — cierre", Parte 5) ---------------

test("GET /caja - un ADMIN con finance_access ve la lista real, sin finance_access recibe 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const okToken = sign({ id: 1, rol: "ADMIN" });
  const ok = await fetch(`${base}/v1/liquidaciones/caja`, { headers: { Authorization: `Bearer ${okToken}` } });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.ok(Array.isArray(body.envios));
  assert.ok(body.envios.every((e) => e.cobranza > 0), "Caja nunca incluye un envío con cobranza <= 0");

  await withUnauthorizedAdmin(t, async (userId) => {
    const token = sign({ id: userId, rol: "ADMIN" });
    const res = await fetch(`${base}/v1/liquidaciones/caja`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403);
  });
});

test("GET /caja/export - descarga un xlsx real (nunca mezclado con el export de liquidaciones)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const token = sign({ id: 1, rol: "ADMIN" });
  const res = await fetch(`${base}/v1/liquidaciones/caja/export`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(res.headers.get("content-disposition") || "", /filename=caja_/);
});

// --- Dashboard: Excel resumen único, 2 hojas (ver informe "Liquidaciones — Cierre de la semana", Parte 4) ---

test("GET /dashboard/export - un único xlsx real con hojas Stores y Choferes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const ExcelJS = require("exceljs");
  const token = sign({ id: 1, rol: "ADMIN" });
  const res = await fetch(`${base}/v1/liquidaciones/dashboard/export`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(res.headers.get("content-disposition") || "", /filename=dashboard_liquidaciones_/);

  const buf = Buffer.from(await res.arrayBuffer());
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  assert.deepEqual(wb.worksheets.map((s) => s.name), ["Stores", "Choferes"]);
});

test("GET /dashboard/export - sin finance_access, 403", async (t) => {
  await withUnauthorizedAdmin(t, async (userId) => {
    const token = sign({ id: userId, rol: "ADMIN" });
    const res = await fetch(`${base}/v1/liquidaciones/dashboard/export`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403);
  });
});
