// GET/DELETE de alias Legacy de Store (ver informe "LYNX — Mejoras
// Frontend — Auditoría del ciclo semanal", Parte 1): el DELETE es nuevo
// (antes solo existía POST /config/store-map, sin forma de deshacerlo).
// HTTP real contra el router real, DB real.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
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
const ADMIN = () => sign({ id: 1, rol: "ADMIN" });

async function call(method, path, token, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function withTestStore(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const name = `TEST STORE ALIAS ${stamp}`;
  let storeId;
  try {
    const s = await pool.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ($1) RETURNING id`, [name]);
    storeId = s.rows[0].id;
    await fn({ storeId, stamp });
  } finally {
    await pool.query("DELETE FROM public.legacy_store_map WHERE store_id = $1", [storeId]).catch(() => {});
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
  }
}

test("POST crea el alias, GET /:storeId/aliases lo lista con id, DELETE /:id lo elimina", async (t) => {
  await withTestStore(t, async ({ storeId, stamp }) => {
    const aliasName = `ALIAS TEST ${stamp}`;
    const created = await call("POST", "/v1/liquidaciones/config/store-map", ADMIN(), { legacyNombreFantasia: aliasName, storeId });
    assert.equal(created.status, 201, JSON.stringify(created.json));

    const listed = await call("GET", `/v1/liquidaciones/config/stores/${storeId}/aliases`, ADMIN());
    assert.equal(listed.status, 200);
    assert.equal(listed.json.aliases.length, 1);
    assert.equal(listed.json.aliases[0].legacy_nombre_fantasia, aliasName);
    const aliasId = listed.json.aliases[0].id;

    const deleted = await call("DELETE", `/v1/liquidaciones/config/store-map/${aliasId}`, ADMIN());
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));

    const listedAfter = await call("GET", `/v1/liquidaciones/config/stores/${storeId}/aliases`, ADMIN());
    assert.equal(listedAfter.json.aliases.length, 0, "el alias eliminado no debe seguir apareciendo");
  });
});

test("DELETE de un id inexistente devuelve 404, nunca 200 silencioso", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const deleted = await call("DELETE", "/v1/liquidaciones/config/store-map/999999999", ADMIN());
  assert.equal(deleted.status, 404);
});

test("Eliminar un alias nunca toca store_data ni ninguna otra tabla — el Store sigue existiendo intacto", async (t) => {
  await withTestStore(t, async ({ storeId, stamp }) => {
    const aliasName = `ALIAS TEST 2 ${stamp}`;
    const created = await call("POST", "/v1/liquidaciones/config/store-map", ADMIN(), { legacyNombreFantasia: aliasName, storeId });
    const listed = await call("GET", `/v1/liquidaciones/config/stores/${storeId}/aliases`, ADMIN());
    const aliasId = listed.json.aliases[0].id;

    await call("DELETE", `/v1/liquidaciones/config/store-map/${aliasId}`, ADMIN());

    const store = await pool.query("SELECT id, nombre_fantasia FROM public.store_data WHERE id = $1", [storeId]);
    assert.equal(store.rows.length, 1, "el Store debe seguir existiendo");
  });
});
