// PUT /v2/tariffs/:id/premio-elite (ver informe "LYNX — Producción:
// aplicar Premio Elite a toda la semana 18-24/09"): ruta angosta que
// actualiza EXCLUSIVAMENTE premio_elite — nunca toca name/type/price_*/
// postal_codes. Fixture propia (tarifa DRIVER sintética + una STORE para
// probar el rechazo), nunca se toca una tarifa real.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { router: TariffRouter } = require("../current/tariff");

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
  app.use("/v2/tariffs", verifyToken, TariffRouter);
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

async function withDriverTariffFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const name = `TEST-PREMIO-${stamp}`;
  let tariffId, storeTariffId;
  try {
    const driverTariff = await pool.query(
      `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo, premio_elite)
       VALUES ($1,'DRIVER',1000,1200,1400,1600,1100,NULL) RETURNING *`,
      [name]
    );
    tariffId = driverTariff.rows[0].id;

    const storeTariff = await pool.query(
      `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
       VALUES ($1,'STORE',1000,1200,1400,1600) RETURNING *`,
      [`${name}-STORE`]
    );
    storeTariffId = storeTariff.rows[0].id;

    await fn({ tariffId, storeTariffId, original: driverTariff.rows[0] });
  } finally {
    if (tariffId) await pool.query("DELETE FROM public.tariffs WHERE id = $1", [tariffId]);
    if (storeTariffId) await pool.query("DELETE FROM public.tariffs WHERE id = $1", [storeTariffId]);
  }
}

test("PUT /:id/premio-elite - actualiza SOLO premio_elite, deja precios/nombre/tipo intactos", async (t) => {
  await withDriverTariffFixture(t, async ({ tariffId, original }) => {
    const res = await call("PUT", `/v2/tariffs/${tariffId}/premio-elite`, ADMIN(), { premio_elite: 300 });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(Number(res.json.tariff.premio_elite), 300);

    // Ningún otro campo cambió respecto al original.
    assert.equal(res.json.tariff.name, original.name);
    assert.equal(res.json.tariff.type, original.type);
    assert.equal(Number(res.json.tariff.price_caba), Number(original.price_caba));
    assert.equal(Number(res.json.tariff.price_gba1), Number(original.price_gba1));
    assert.equal(Number(res.json.tariff.price_gba2), Number(original.price_gba2));
    assert.equal(Number(res.json.tariff.price_gba3), Number(original.price_gba3));
    assert.equal(Number(res.json.tariff.price_turbo), Number(original.price_turbo));

    const getRes = await call("GET", `/v2/tariffs/${tariffId}`, ADMIN());
    assert.equal(Number(getRes.json.tariff.premio_elite), 300);
  });
});

test("PUT /:id/premio-elite - vacío/null limpia el valor", async (t) => {
  await withDriverTariffFixture(t, async ({ tariffId }) => {
    await call("PUT", `/v2/tariffs/${tariffId}/premio-elite`, ADMIN(), { premio_elite: 300 });
    const res = await call("PUT", `/v2/tariffs/${tariffId}/premio-elite`, ADMIN(), { premio_elite: null });
    assert.equal(res.status, 200);
    assert.equal(res.json.tariff.premio_elite, null);
  });
});

test("PUT /:id/premio-elite - valor negativo o no numérico se rechaza (400)", async (t) => {
  await withDriverTariffFixture(t, async ({ tariffId }) => {
    const negative = await call("PUT", `/v2/tariffs/${tariffId}/premio-elite`, ADMIN(), { premio_elite: -50 });
    assert.equal(negative.status, 400);
    const nan = await call("PUT", `/v2/tariffs/${tariffId}/premio-elite`, ADMIN(), { premio_elite: "abc" });
    assert.equal(nan.status, 400);
  });
});

test("PUT /:id/premio-elite - sobre una tarifa STORE se rechaza (400), nunca escribe", async (t) => {
  await withDriverTariffFixture(t, async ({ storeTariffId }) => {
    const res = await call("PUT", `/v2/tariffs/${storeTariffId}/premio-elite`, ADMIN(), { premio_elite: 300 });
    assert.equal(res.status, 400);
    const getRes = await call("GET", `/v2/tariffs/${storeTariffId}`, ADMIN());
    assert.equal(getRes.json.tariff.premio_elite, null);
  });
});

test("PUT /:id/premio-elite - tarifa inexistente responde 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const res = await call("PUT", `/v2/tariffs/99999999/premio-elite`, ADMIN(), { premio_elite: 300 });
  assert.equal(res.status, 404);
});

test("PUT /:id/premio-elite - sin ninguna capacidad, 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `test-no-caps-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  const userId = user.rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, FALSE, FALSE, FALSE, FALSE)`, [userId]);
  try {
    const res = await call("PUT", `/v2/tariffs/1/premio-elite`, sign({ id: userId, rol: "ADMIN" }), { premio_elite: 300 });
    assert.equal(res.status, 403);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
});

// Ver informe "LYNX — Fase 1.2A": este endpoint pasó de exigir db_access a
// exigir finance_access — este test prueba exactamente el caso que
// motivó el cambio (un admin con db_access pero SIN finance_access ya no
// puede tocar el bono de Choferes).
test("PUT /:id/premio-elite - con db_access pero SIN finance_access, 403 (exige finance_access, no db_access)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `test-dbaccess-no-finance-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  const userId = user.rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, TRUE, FALSE, FALSE, FALSE)`, [userId]);
  try {
    const res = await call("PUT", `/v2/tariffs/1/premio-elite`, sign({ id: userId, rol: "ADMIN" }), { premio_elite: 300 });
    assert.equal(res.status, 403);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
});

test("PUT /:id/premio-elite - con finance_access pero SIN db_access, funciona (200)", async (t) => {
  await withDriverTariffFixture(t, async ({ tariffId }) => {
    const stamp = Date.now();
    const username = `test-finance-no-db-${stamp}`;
    const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`, [username, `${username}@test.local`]);
    const userId = user.rows[0].id;
    await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, FALSE, FALSE, FALSE, TRUE)`, [userId]);
    try {
      const res = await call("PUT", `/v2/tariffs/${tariffId}/premio-elite`, sign({ id: userId, rol: "ADMIN" }), { premio_elite: 250 });
      assert.equal(res.status, 200);
      assert.equal(Number(res.json.tariff.premio_elite), 250);
    } finally {
      await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
    }
  });
});
