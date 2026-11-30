// Un proveedor ve solo su ficha (auditoría de permisos 19-nov-2026, RUT-13).
// Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `pv${Date.now().toString(36)}`;
const ids = {}, fichas = {};
let server, base, dbOk = true;

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.provider_data LIMIT 1"); } catch { dbOk = false; return; }
  for (const name of ["uno", "otro"]) {
    const { rows } = await pool.query(`INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', 'PROVIDER', TRUE) RETURNING id`, [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]);
    ids[name] = Number(rows[0].id);
    const f = await pool.query(`INSERT INTO public.provider_data (user_id) VALUES ($1) RETURNING id`, [ids[name]]);
    fichas[name] = Number(f.rows[0].id);
  }
  const app = express();
  app.use(express.json());
  app.use("/v2/providers", verifyToken, require("../current/provider"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.provider_data WHERE user_id = ANY($1::int[])`, [Object.values(ids)]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

test("la propia sí, la de otro proveedor no", async (t) => {
  if (!dbOk) return t.skip("sin base de datos disponible");
  const token = jwt.sign({ id: ids.uno, username: `${TAG}-uno`, rol: "PROVIDER" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const get = (id) => fetch(`${base}/v2/providers/${id}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);
  assert.equal(await get(fichas.uno), 200);
  assert.equal(await get(fichas.otro), 403);
});
