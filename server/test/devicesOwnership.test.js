// Test de integración HTTP de los dispositivos y su token de push (auditoría
// del 31-oct, S4): antes un DRIVER ponía su token de Expo en el dispositivo
// de un coordinador o de otro chofer (PUT /v2/devices/:id/token sin dueño) y
// recibía sus avisos; los tokens de cualquiera se leían por
// GET /v2/devices/:id y /v2/users/:id/devices; y POST /v2/devices creaba el
// dispositivo para el `userID` del body. Ahora:
// - POST crea siempre el del usuario logueado;
// - PUT /:id/token solo el dueño;
// - GET /:id el dueño o un admin con db_access; /v2/users/:id/devices uno
//   mismo o un admin con user_access; nunca con push_token.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const deviceRoutes = require("../current/driver/devices");
const userRoutes = require("../current/users");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { userIds: [] };
let ids = {};
let tokens = {};
let deviceVictima;
const TOKEN_VICTIMA = `ExponentPushToken[victima-${Date.now()}]`;

let seq = 0;
async function crearUsuario(rol) {
  seq += 1;
  const marca = `devices-owner-test-${Date.now()}-${seq}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  created.userIds.push(rows[0].id);
  return rows[0].id;
}

const tokenDe = (userId, rol) => jwt.sign({ id: userId, username: `test-${userId}`, rol, active: true }, JWT_SECRET);

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  ids.victima = await crearUsuario("ADMIN");
  ids.atacante = await crearUsuario("DRIVER");
  ids.adminUsers = await crearUsuario("ADMIN");
  await pool.query(`INSERT INTO public.admin_data (user_id, user_access, db_access) VALUES ($1, true, true)`, [ids.adminUsers]);
  for (const [k, rol] of [["victima", "ADMIN"], ["atacante", "DRIVER"], ["adminUsers", "ADMIN"]]) tokens[k] = tokenDe(ids[k], rol);

  const { rows } = await pool.query(
    `INSERT INTO public.devices (user_id, push_token, platform) VALUES ($1, $2, 'android') RETURNING id`,
    [ids.victima, TOKEN_VICTIMA]
  );
  deviceVictima = rows[0].id;

  const app = express();
  app.use(express.json());
  app.use("/v2/devices", verifyToken, deviceRoutes);
  app.use("/v2/users", verifyToken, userRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (!dbAvailable) return;
  await pool.query(`DELETE FROM public.devices WHERE user_id = ANY($1::int[])`, [created.userIds]);
  await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
  await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
});

async function call(method, path, token, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

test("PUT /v2/devices/:id/token sobre el dispositivo de otro: 403 y el token de la víctima queda igual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const r = await call("PUT", `/v2/devices/${deviceVictima}/token`, tokens.atacante, { token: "ExponentPushToken[atacante]", platform: "android" });
  assert.equal(r.status, 403);
  const { rows } = await pool.query(`SELECT push_token FROM public.devices WHERE id = $1`, [deviceVictima]);
  assert.equal(rows[0].push_token, TOKEN_VICTIMA);
});

test("POST /v2/devices con el userID de otro crea el dispositivo del logueado; ahí sí anota su token", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const r = await call("POST", `/v2/devices`, tokens.atacante, { userID: ids.victima });
  assert.equal(r.status, 201);
  const { rows } = await pool.query(`SELECT user_id::int AS user_id FROM public.devices WHERE id = $1`, [r.body.deviceID]);
  assert.equal(rows[0].user_id, ids.atacante);

  const put = await call("PUT", `/v2/devices/${r.body.deviceID}/token`, tokens.atacante, { token: "ExponentPushToken[atacante]", platform: "android" });
  assert.equal(put.status, 200);
});

test("PUT /v2/devices/:id/token de un dispositivo inexistente da 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  assert.equal((await call("PUT", `/v2/devices/2147483000/token`, tokens.atacante, { token: "x" })).status, 404);
});

test("GET /v2/devices/:id y /v2/users/:id/devices de otro: 403; el dueño y el admin lo ven sin push_token", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  assert.equal((await call("GET", `/v2/devices/${deviceVictima}`, tokens.atacante)).status, 403);
  assert.equal((await call("GET", `/v2/users/${ids.victima}/devices`, tokens.atacante)).status, 403);

  for (const [path, token, campo] of [
    [`/v2/devices/${deviceVictima}`, tokens.victima, "device"],
    [`/v2/devices/${deviceVictima}`, tokens.adminUsers, "device"],
    [`/v2/users/${ids.victima}/devices`, tokens.victima, "devices"],
    [`/v2/users/${ids.victima}/devices`, tokens.adminUsers, "devices"],
  ]) {
    const r = await call("GET", path, token);
    assert.equal(r.status, 200, path);
    assert.equal(r.body[campo].id, deviceVictima, path);
    assert.equal("push_token" in r.body[campo], false, path);
    assert.equal(r.text.includes(TOKEN_VICTIMA), false, path);
  }
});

// Auditoría de permisos 19-nov-2026, RUT-03: el listado no muestra los tokens
// y la edición del dispositivo no los cambia.
test("GET /v2/devices no muestra tokens; PUT /v2/devices/:id no los cambia", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await pool.query(`UPDATE public.devices SET web_push_subscription = $2 WHERE id = $1`, [deviceVictima, JSON.stringify({ endpoint: "https://push.example/victima" })]);
  const list = await call("GET", "/v2/devices", tokens.adminUsers);
  assert.equal(list.status, 200);
  assert.equal(list.text.includes(TOKEN_VICTIMA), false);
  assert.equal(list.text.includes("push.example/victima"), false);
  assert.equal(list.body.devices.some((d) => "push_token" in d || "web_push_subscription" in d), false);

  const put = await call("PUT", `/v2/devices/${deviceVictima}`, tokens.adminUsers, {
    device: { device_name: "Moto", platform: "android", push_token: "ExponentPushToken[atacante]", web_push_subscription: { endpoint: "https://push.example/atacante" }, latitude: null, longitude: null },
  });
  assert.equal(put.status, 200);
  const { rows } = await pool.query(`SELECT device_name, push_token, web_push_subscription::text AS wp FROM public.devices WHERE id = $1`, [deviceVictima]);
  assert.equal(rows[0].device_name, "Moto");
  assert.equal(rows[0].push_token, TOKEN_VICTIMA);
  assert.match(rows[0].wp, /victima/);
});
