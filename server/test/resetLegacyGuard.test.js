// «Reiniciar base» (POST /v1/utils/reset-db) endurecido (tanda 5, 19-nov-2026):
// solo el Administrador total con la casilla de datos (liquidaciones.reiniciar)
// y escribiendo BORRAR. Antes alcanzaba la casilla de datos y no pedía nada.
// No se prueba el borrado en sí: vaciaría legacy.envios de la base de prueba
// que usan las demás suites. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { legacyPermissions } = require("../auth/permissions");

const TAG = `rs${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};

const admin = (over) => ({ rol: "ADMIN", admin: { db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: null, active: true, ...over } });

test("el permiso de reiniciar solo lo tiene el Administrador total con la casilla de datos", () => {
  assert.ok(legacyPermissions(admin({ db_access: true, profile: "ADMIN_TOTAL" })).includes("liquidaciones.reiniciar"));
  for (const over of [{ db_access: true }, { db_access: true, profile: "COORDINADOR" }, { profile: "ADMIN_TOTAL" }, { finance_access: true, db_access: true, user_access: true, warehouse_access: true }]) {
    assert.ok(!legacyPermissions(admin(over)).includes("liquidaciones.reiniciar"), JSON.stringify(over));
  }
});

async function createAdmin(name, flags) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Rst', $2, 'x', 'ADMIN', TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]
  );
  users[name] = Number(rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
     VALUES ($1, $2, $3, $4, $5, TRUE, $6)`,
    [users[name], flags.db === true, flags.us === true, flags.wh === true, flags.fi === true, flags.profile ?? null]
  );
}
async function reset(user, body) {
  const token = jwt.sign({ id: users[user], username: `${TAG}-${user}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}/v1/utils/reset-db`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

test.before(async () => {
  try {
    await pool.query("SELECT 1 FROM public.access_roles LIMIT 1");
  } catch {
    dbOk = false;
    return;
  }
  await createAdmin("total", { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" });
  await createAdmin("coord", { db: true, us: true, wh: true, fi: true, profile: "COORDINADOR" });
  await createAdmin("datos", { db: true, us: true, wh: true });
  const app = express();
  app.use(express.json());
  app.use("/v1/utils", verifyToken, require("../legacy/utils"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  await pool.end();
});

test("sin ser Administrador total: 403, aunque escriba BORRAR", async (t) => {
  if (!dbOk) return t.skip("sin base de datos disponible");
  for (const user of ["coord", "datos"]) {
    assert.equal((await reset(user, { confirmacion: "BORRAR" })).status, 403, user);
  }
});

test("el Administrador total sin la palabra exacta: 400 y no borra nada", async (t) => {
  if (!dbOk) return t.skip("sin base de datos disponible");
  const { rows: [antes] } = await pool.query(`SELECT count(*)::int AS n FROM legacy.envios`);
  for (const body of [{}, { confirmacion: "borrar" }, { confirmacion: "SI" }]) {
    const r = await reset("total", body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, /BORRAR/);
  }
  const { rows: [despues] } = await pool.query(`SELECT count(*)::int AS n FROM legacy.envios`);
  assert.equal(despues.n, antes.n);
});
