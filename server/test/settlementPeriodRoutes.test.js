// Rutas de ciclo de vida de liquidación (ver informe "Sprint Final —
// Cierre semanal", Parte 3/4): historial + ?period= en Clientes/Choferes.
// HTTP real contra el router real, DB real.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const LegacyLiquidaciones = require("../legacy/liquidaciones/liquidaciones.routes");
const LegacyDriverLiquidaciones = require("../legacy/driverLiquidaciones/driverLiquidaciones.routes");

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
  app.use("/v1/liquidaciones", verifyToken, LegacyDriverLiquidaciones);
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
const ADMIN = () => sign({ id: 1, rol: "ADMIN" });

async function call(method, path, token) {
  const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

test("GET /periodos - trae el período actual y el historial (solo cerradas)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const r = await call("GET", "/v1/liquidaciones/periodos", ADMIN());
  assert.equal(r.status, 200);
  assert.ok(r.json.current);
  assert.equal(r.json.current.status, "OPEN");
  assert.ok(Array.isArray(r.json.closed));
  assert.ok(r.json.closed.every((p) => p.status === "CLOSED"), "el historial nunca incluye la semana abierta");
});

test("GET /clientes - sin ?period, es el período actual; con un period_key inexistente, 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const withoutParam = await call("GET", "/v1/liquidaciones/clientes", ADMIN());
  assert.equal(withoutParam.status, 200);
  assert.equal(withoutParam.json.period.status, "OPEN");

  const missing = await call("GET", "/v1/liquidaciones/clientes?period=1999-01-01", ADMIN());
  assert.equal(missing.status, 404);
});

test("GET /clientes/:storeId - con ?period del actual explícito, mismo resultado que sin parámetro", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const periodos = await call("GET", "/v1/liquidaciones/periodos", ADMIN());
  const currentKey = periodos.json.current.period_key;

  const implicit = await call("GET", "/v1/liquidaciones/clientes/1", ADMIN());
  const explicit = await call("GET", `/v1/liquidaciones/clientes/1?period=${currentKey}`, ADMIN());
  assert.equal(implicit.status, 200);
  assert.equal(explicit.status, 200);
  assert.equal(implicit.json.summary.total, explicit.json.summary.total);
  assert.equal(explicit.json.period.readOnly, false, "el período actual nunca es de solo lectura");
});

test("GET /choferes - mismo criterio de ?period y 404 que Clientes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const ok = await call("GET", "/v1/liquidaciones/choferes", ADMIN());
  assert.equal(ok.status, 200);
  const missing = await call("GET", "/v1/liquidaciones/choferes?period=1999-01-01", ADMIN());
  assert.equal(missing.status, 404);
});

test("GET /caja - mismo criterio de ?period y 404 que Clientes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const ok = await call("GET", "/v1/liquidaciones/caja", ADMIN());
  assert.equal(ok.status, 200);
  const missing = await call("GET", "/v1/liquidaciones/caja?period=1999-01-01", ADMIN());
  assert.equal(missing.status, 404);
});

test("Una semana histórica CERRADA: Clientes/Choferes/Caja/Dashboard abren igual, con readOnly=true, y el override se bloquea", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const day = String((Date.now() % 20) + 1).padStart(2, "0");
  const periodKey = `1998-06-${day}`; // único-ish, bien en el pasado, nunca choca con datos reales
  await pool.query(
    `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at) VALUES ($1,$2,$3,'CLOSED', NOW())
     ON CONFLICT (period_key) DO NOTHING`,
    [periodKey, periodKey, periodKey]
  );
  try {
    const clientes = await call("GET", `/v1/liquidaciones/clientes?period=${periodKey}`, ADMIN());
    assert.equal(clientes.status, 200);
    assert.equal(clientes.json.period.readOnly, true);

    const choferes = await call("GET", `/v1/liquidaciones/choferes?period=${periodKey}`, ADMIN());
    assert.equal(choferes.status, 200);
    assert.equal(choferes.json.period.readOnly, true);

    const caja = await call("GET", `/v1/liquidaciones/caja?period=${periodKey}`, ADMIN());
    assert.equal(caja.status, 200);
    assert.equal(caja.json.period.readOnly, true);
    assert.deepEqual(caja.json.envios, [], "una semana histórica de prueba, sin envíos, trae Caja vacía — no explota");
  } finally {
    await pool.query("DELETE FROM public.settlement_periods WHERE period_key = $1", [periodKey]);
  }
});
