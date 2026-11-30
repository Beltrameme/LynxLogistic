// Consultas de legacy.envios del chofer y del vendedor (tanda 7, 19-nov-2026;
// auditoría SEC-02). /v2/legacy arma los nombres desde la sesión: el chofer ve
// lo de su usuario de LightData y sus alias; el vendedor, lo de sus tiendas.
// /v1/data sigue abierto para ellos hasta forzar la versión mínima de la app,
// pero al administrador le pide liquidaciones. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `ld${Date.now().toString(36)}`;
const users = {};
let server, base, dbOk = true, storeA, storeB;
const CAD_A = `${TAG}-cadete-a`, CAD_ALIAS = `${TAG}-alias-a`, CAD_B = `${TAG}-cadete-b`;
const TIENDA_A = `${TAG} Tienda A`, TIENDA_A_LD = `${TAG} TIENDA A LD`, TIENDA_B = `${TAG} Tienda B`;

async function user(name, rol) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', $3, TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, rol]
  );
  users[name] = Number(rows[0].id);
  return users[name];
}
let seq = 0;
async function envio(tracking, cadete, fantasia) {
  seq += 1;
  // lightdata_id: lo exige el historial de estados (trigger de legacy.envios).
  const lightdataId = 990000000 + (Date.now() % 1000000) * 10 + seq;
  await pool.query(
    `INSERT INTO legacy.envios (lightdata_id, numero_tracking, cadete, nombre_fantasia, fecha_colecta, precio_chofer, precio_cliente) VALUES ($1, $2, $3, $4, '2026-11-18', '1000', '2000')`,
    [lightdataId, tracking, cadete, fantasia]
  );
}
async function post(path, who, body = {}) {
  const rol = { choferA: "DRIVER", choferB: "DRIVER", vendedorA: "SELLER", picker: "ADMIN", liq: "ADMIN" }[who];
  const token = jwt.sign({ id: users[who], username: `${TAG}-${who}`, rol }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, trackings: (json.result ?? []).map((r) => r.numero_tracking).sort() };
}

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  const a = await user("choferA", "DRIVER");
  await user("choferB", "DRIVER");
  const { rows: [dA] } = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1, $2) RETURNING id`, [a, CAD_A]);
  await pool.query(`INSERT INTO public.driver_legacy_alias (driver_id, lightdata_username) VALUES ($1, $2)`, [dA.id, CAD_ALIAS]);
  await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1, $2)`, [users.choferB, CAD_B]);
  const v = await user("vendedorA", "SELLER");
  const { rows: [s] } = await pool.query(`INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`, [v]);
  storeA = Number((await pool.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ($1) RETURNING id`, [TIENDA_A])).rows[0].id);
  storeB = Number((await pool.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ($1) RETURNING id`, [TIENDA_B])).rows[0].id);
  await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [s.id, storeA]);
  await pool.query(`INSERT INTO public.legacy_store_map (store_id, legacy_nombre_fantasia) VALUES ($1, $2)`, [storeA, TIENDA_A_LD]);
  await envio(`${TAG}-1`, CAD_A, TIENDA_A);
  await envio(`${TAG}-2`, CAD_ALIAS, TIENDA_A_LD);
  await envio(`${TAG}-3`, CAD_B, TIENDA_B);
  const p = await user("picker", "ADMIN");
  await pool.query(`INSERT INTO public.admin_data (user_id, warehouse_access, profile, active) VALUES ($1, TRUE, 'PICKER', TRUE)`, [p]);
  const l = await user("liq", "ADMIN");
  await pool.query(`INSERT INTO public.admin_data (user_id, finance_access, active) VALUES ($1, TRUE, TRUE)`, [l]);
  const app = express();
  app.use(express.json());
  app.use("/v1/data", verifyToken, require("../legacy/data"));
  app.use("/v2/legacy", verifyToken, require("../legacy/data").me);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM legacy.envios_estado_historial WHERE lightdata_id IN (SELECT lightdata_id FROM legacy.envios WHERE numero_tracking LIKE $1)`, [`${TAG}-%`]).catch(() => {});
    await pool.query(`DELETE FROM legacy.envios WHERE numero_tracking LIKE $1`, [`${TAG}-%`]);
    await pool.query(`DELETE FROM public.legacy_store_map WHERE store_id = ANY($1::bigint[])`, [[storeA, storeB]]);
    await pool.query(`DELETE FROM public.seller_has_stores WHERE store_id = ANY($1::bigint[])`, [[storeA, storeB]]);
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::bigint[])`, [[storeA, storeB]]);
    await pool.query(`DELETE FROM public.driver_legacy_alias WHERE lightdata_username = $1`, [CAD_ALIAS]);
    await pool.query(`DELETE FROM public.seller_data WHERE user_id = $1`, [users.vendedorA]);
    await pool.query(`DELETE FROM public.driver_data WHERE user_id = ANY($1::bigint[])`, [[users.choferA, users.choferB]]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const skip = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return true; } return false; };

test("/v2: el chofer ve lo de su usuario de LightData y sus alias, nunca lo de otro, mande lo que mande", async (t) => {
  if (skip(t)) return;
  const r = await post("/v2/legacy/driver/me", "choferA", { username: CAD_B });
  assert.equal(r.status, 200);
  assert.deepEqual(r.trackings, [`${TAG}-1`, `${TAG}-2`]);
  assert.equal(r.json.totales.totalEnvios, 2);
});

test("/v2: el vendedor ve lo de sus tiendas (también con su nombre en LightData); una tienda ajena da 403", async (t) => {
  if (skip(t)) return;
  const todas = await post("/v2/legacy/client/me", "vendedorA", { username: TIENDA_B });
  assert.equal(todas.status, 200);
  assert.deepEqual(todas.trackings, [`${TAG}-1`, `${TAG}-2`]);
  const una = await post("/v2/legacy/client/me", "vendedorA", { store_id: storeA });
  assert.deepEqual(una.trackings, [`${TAG}-1`, `${TAG}-2`]);
  assert.equal((await post("/v2/legacy/client/me", "vendedorA", { store_id: storeB })).status, 403);
});

test("/v2 es solo para chofer y vendedor de lo propio", async (t) => {
  if (skip(t)) return;
  assert.equal((await post("/v2/legacy/driver/me", "vendedorA")).status, 403);
  assert.equal((await post("/v2/legacy/client/me", "choferA")).status, 403);
  assert.equal((await post("/v2/legacy/driver/me", "liq")).status, 403);
});

test("/v1: el administrador necesita liquidaciones; el picker ya no entra", async (t) => {
  if (skip(t)) return;
  assert.equal((await post("/v1/data/driver/me", "picker", { username: CAD_A })).status, 403);
  assert.equal((await post("/v1/data/client/me", "picker", { username: TIENDA_A })).status, 403);
  const liq = await post("/v1/data/driver/me", "liq", { username: CAD_A });
  assert.equal(liq.status, 200);
  assert.deepEqual(liq.trackings, [`${TAG}-1`]);
});
