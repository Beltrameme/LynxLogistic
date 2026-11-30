// Etapa B por HTTP: el permiso envios.estado (Coordinador y Administrador
// total), las tres rutas de /v2/deliveries/states, y que PUT /:id/status ya
// no acepta envíos nativos.

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const deliveryRoutes = require("../current/delivery/delivery");

let dbAvailable = true;
let server;
let base;
const created = { users: [], deliveries: [], stores: [] };

async function usuario(rol, admin) {
  const username = `test-etapa-b-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id, token_version`,
    [username, `${username}@test.local`, rol]
  );
  const id = rows[0].id;
  created.users.push(id);
  if (admin) {
    const d = { db_access: false, profile: null, ...admin };
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, active) VALUES ($1,$2,false,false,false,$3,true)`,
      [id, d.db_access, d.profile]
    );
  }
  return jwt.sign({ id, username, rol, active: true, ver: rows[0].token_version ?? 0 }, process.env.JWT_SECRET, { expiresIn: "5m" });
}

async function envio(store, { method = "external", tracking = null } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (store_id, method, nombre_destinatario, direccion, codigo_postal, cantidad_bultos, tracking)
     VALUES ($1, $2, 'Ana Pérez', 'Corrientes 1234', '1405', 1, $3) RETURNING id::int AS id`, [store, method, tracking]);
  created.deliveries.push(rows[0].id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, ops_status, status) VALUES ($1, NOW(), 'ENTERED', 'Pendiente')`, [rows[0].id]);
  return rows[0].id;
}

const call = (method, path, token, body) => fetch(`${base}${path}`, {
  method,
  headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

let store, coord, total, sinPerfil, conDatos, seller;

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }
  const app = express();
  app.use(express.json());
  app.use("/v2/deliveries", verifyToken, deliveryRoutes);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;

  store = (await pool.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [`ETAPA-B-HTTP ${Date.now()}`])).rows[0].id;
  created.stores.push(store);
  coord = await usuario("ADMIN", { profile: "COORDINADOR" });
  total = await usuario("ADMIN", { profile: "ADMIN_TOTAL", db_access: true });
  sinPerfil = await usuario("ADMIN", { profile: null });
  conDatos = await usuario("ADMIN", { db_access: true });
  seller = await usuario("SELLER", null);
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (dbAvailable) {
    if (created.deliveries.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveries]);
    if (created.users.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.users]);
    if (created.stores.length) await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.stores]);
  }
  await pool.end();
});

test("permiso: Coordinador y Administrador total entran; admin sin perfil, con solo la casilla de datos o vendedor no", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const tk of [coord, total]) {
    const r = await call("GET", `/v2/deliveries/states?store_id=${store}`, tk);
    assert.equal(r.status, 200, await r.text());
  }
  for (const tk of [sinPerfil, conDatos, seller]) {
    const r = await call("GET", `/v2/deliveries/states`, tk);
    assert.equal(r.status, 403);
    const p = await call("POST", `/v2/deliveries/states/transition`, tk, { ids: [1], to: "COLLECTED", reason: "x x x" });
    assert.equal(p.status, 403);
  }
});

test("listar, previsualizar y aplicar por HTTP", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await envio(store);
  const l = await (await call("GET", `/v2/deliveries/states?store_id=${store}`, coord)).json();
  assert.ok(l.deliveries.some((d) => d.id === id));

  const pv = await (await call("POST", `/v2/deliveries/states/preview`, coord, { ids: [id], to: "OUT_FOR_DELIVERY" })).json();
  assert.deepEqual(pv.items[0].steps, ["COLLECTED", "OUT_FOR_DELIVERY"]);

  const bad = await call("POST", `/v2/deliveries/states/transition`, coord, { ids: [id], to: "OUT_FOR_DELIVERY" });
  assert.equal(bad.status, 400, "sin motivo");

  const ap = await (await call("POST", `/v2/deliveries/states/transition`, coord, { ids: [id], to: "OUT_FOR_DELIVERY", reason: "Lo lleva un flete externo" })).json();
  assert.equal(ap.applied, 1, JSON.stringify(ap));
  const { rows } = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id]);
  assert.equal(rows[0].ops_status, "OUT_FOR_DELIVERY");
});

test("desvincular: sin vínculo da 404; sin permiso, 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await envio(store);
  const r = await call("POST", `/v2/deliveries/states/unlink`, coord, { id, reason: "prueba de permiso" });
  assert.equal(r.status, 404);
  const f = await call("POST", `/v2/deliveries/states/unlink`, sinPerfil, { id, reason: "prueba de permiso" });
  assert.equal(f.status, 403);
});

test("PUT /:id/status: rechaza un nativo; a los demás los deja pasar", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const nativo = await envio(store);
  const ml = await envio(store, { method: "flex", tracking: `4810${Date.now().toString().slice(-7)}` });
  const r1 = await call("PUT", `/v2/deliveries/${nativo}/status`, total, { status: "Entregado" });
  assert.equal(r1.status, 409);
  const { rows } = await pool.query(`SELECT status FROM public.delivery_status WHERE delivery_id = $1`, [nativo]);
  assert.equal(rows[0].status, "Pendiente");
  // El que no es nativo pasa y se actualiza (B15: la consulta usaba $6..$8
  // con 6 parámetros y fallaba siempre).
  const r2 = await call("PUT", `/v2/deliveries/${ml}/status`, total, { status: "Entregado" });
  assert.equal(r2.status, 200, await r2.text());
  const st = await pool.query(`SELECT status FROM public.delivery_status WHERE delivery_id = $1`, [ml]);
  assert.equal(st.rows[0].status, "Entregado");
});

test("el Coordinador también puede ver la lista de tiendas que usa el filtro (envios.estado incluye envios.ver)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const r = await call("GET", `/v2/deliveries/options`, coord);
  assert.equal(r.status, 200);
});
