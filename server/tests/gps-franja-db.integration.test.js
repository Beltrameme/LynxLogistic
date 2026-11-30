// Franja horaria del GPS (A3) contra un Postgres REAL: la tabla y su fila
// salen de server/migration, y la excepción (un recorrido cargado o en curso,
// o un Turbo asignado) se busca en `routes`. El router real recibe como pool
// un cliente dentro de una transacción que se deshace al final. Se saltea si
// no hay TEST_PG_* en el ambiente.

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2 });
}
test.after(async () => { await pool?.end(); });

const gps = require("../current/driver/gpsPolicy");
const { createRouter } = require("../current/driver/locations");
const { hhmmssAr, todayAr } = require("../current/utils/argentina");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

async function withServer(db, fn) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (req.headers["x-test-user"]) req.user = JSON.parse(req.headers["x-test-user"]); next(); });
  app.use("/v2/driver-locations", createRouter({ pool: db, minIntervalS: "0" }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/v2/driver-locations`;
  const call = (method, path, user, body) => fetch(base + path, {
    method, headers: { "Content-Type": "application/json", "x-test-user": JSON.stringify(user) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try { await fn(call); } finally { await new Promise((r) => server.close(r)); }
}

const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

test("la migración deja la franja prendida de 07:00 a 22:00", { skip }, async () => {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM public.driver_tracking_config`);
  assert.equal(rows[0].n, 1);
  const config = await gps.getConfig(pool);
  assert.deepEqual([config.activo, config.desde, config.hasta], [true, "07:00", "22:00"]);
});

test("fuera de la franja: sin recorrido se descarta; con uno en curso o un Turbo asignado se guarda", { skip }, () =>
  tx(async (db) => {
    // Un chofer activo sin recorridos abiertos.
    const { rows: [d] } = await db.query(
      `SELECT d.id::int AS id, u.id AS user_id, u.username FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
        WHERE d.active IS DISTINCT FROM false
          AND NOT EXISTS (SELECT 1 FROM public.routes r WHERE r.driver_id = d.id
                           AND (r.status IN ('LOADED','IN_PROGRESS') OR (r.type = 'TURBO' AND r.status = 'ASSIGNED')))
        ORDER BY d.id LIMIT 1`);
    assert.ok(d, "hace falta un chofer en la base");
    const user = { id: d.user_id, username: d.username, rol: "DRIVER" };

    // Una franja que empieza dentro de una hora: ahora (y hace un rato) queda fuera.
    const [h, m] = hhmmssAr(new Date()).split(":").map(Number);
    const ahora = h * 60 + m;
    const desde = hhmm((ahora + 60) % 1440);
    await db.query(`UPDATE public.driver_tracking_config SET active = TRUE, starts_at = $1, ends_at = $2 WHERE id = 1`, [desde, hhmm((ahora + 120) % 1440)]);

    const lote = (seg) => ({ positions: [1, 2].map((min) => ({ latitude: -34.6, longitude: -58.4, recorded_at: new Date(Date.now() - min * 60_000 - seg * 1000).toISOString(), source: "background" })) });
    const guardadas = async () => (await db.query(
      `SELECT count(*)::int AS n FROM public.driver_positions WHERE driver_id = $1 AND recorded_at > NOW() - INTERVAL '10 minutes'`, [d.id])).rows[0].n;
    const antes = await guardadas();

    await withServer(db, async (call) => {
      const fuera = await call("POST", "/", user, lote(1));
      assert.equal(fuera.status, 200, JSON.stringify(fuera.json));
      assert.deepEqual([fuera.json.accepted, fuera.json.duplicated], [0, 2]);
      assert.deepEqual(fuera.json.tracking, { activo: false, motivo: "fuera_de_franja", reanuda_a: desde });
      assert.equal(await guardadas(), antes);
      assert.deepEqual((await call("GET", "/me/policy", user)).json.tracking, { activo: false, motivo: "fuera_de_franja", reanuda_a: desde });

      const { rows: [r] } = await db.query(
        `INSERT INTO public.routes (type, status, driver_id, scheduled_date) VALUES ('DELIVERY', 'IN_PROGRESS', $1, CURRENT_DATE) RETURNING id`, [d.id]);
      const enCurso = await call("POST", "/", user, lote(2));
      assert.equal(enCurso.status, 200, JSON.stringify(enCurso.json));
      assert.deepEqual([enCurso.json.accepted, enCurso.json.tracking], [2, undefined]);
      assert.equal(await guardadas(), antes + 2);

      await db.query(`UPDATE public.routes SET type = 'TURBO', status = 'ASSIGNED' WHERE id = $1`, [r.id]);
      assert.deepEqual((await call("GET", "/me/policy", user)).json.tracking, { activo: true, motivo: "recorrido_en_curso", hasta: null });

      // Un recorrido de reparto solo asignado (todavía sin cargar) no alcanza.
      await db.query(`UPDATE public.routes SET type = 'DELIVERY' WHERE id = $1`, [r.id]);
      assert.equal((await call("GET", "/me/policy", user)).json.tracking.activo, false);

      await db.query(`UPDATE public.routes SET status = 'COMPLETED' WHERE id = $1`, [r.id]);
      const terminado = await call("POST", "/", user, lote(3));
      assert.deepEqual([terminado.json.accepted, terminado.json.tracking?.activo], [0, false]);
    });
  })
);

// Un chofer sin recorridos abiertos y la franja empezando dentro de una hora:
// ahora (y hace unos minutos) queda fuera.
async function choferFueraDeFranja(db) {
  const { rows: [d] } = await db.query(
    `SELECT d.id::int AS id, u.id AS user_id, u.username FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
      WHERE d.active IS DISTINCT FROM false
        AND NOT EXISTS (SELECT 1 FROM public.routes r WHERE r.driver_id = d.id
                         AND (r.status IN ('LOADED','IN_PROGRESS') OR (r.type = 'TURBO' AND r.status = 'ASSIGNED')))
      ORDER BY d.id LIMIT 1`);
  assert.ok(d, "hace falta un chofer en la base");
  const [h, m] = hhmmssAr(new Date()).split(":").map(Number);
  const ahora = h * 60 + m;
  await db.query(`UPDATE public.driver_tracking_config SET active = TRUE, starts_at = $1, ends_at = $2 WHERE id = 1`, [hhmm((ahora + 60) % 1440), hhmm((ahora + 120) % 1440)]);
  return { d, user: { id: d.user_id, username: d.username, rol: "DRIVER" } };
}
// Posiciones grabadas hace `minutos` minutos.
const haceMin = (...minutos) => ({ positions: minutos.map((min) => ({ latitude: -34.6, longitude: -58.4, recorded_at: new Date(Date.now() - min * 60_000).toISOString(), source: "buffer" })) });

test("fuera de la franja, un recorrido colgado de hace días (en curso o un Turbo asignado) no deja el GPS prendido; uno de ayer, sí", { skip }, () =>
  tx(async (db) => {
    const { d, user } = await choferFueraDeFranja(db);
    const { rows: [r] } = await db.query(
      `INSERT INTO public.routes (type, status, driver_id, scheduled_date, started_at)
       VALUES ('DELIVERY', 'IN_PROGRESS', $1, $2::date - 5, NOW() - INTERVAL '5 days') RETURNING id`, [d.id, todayAr()]);
    await withServer(db, async (call) => {
      assert.equal((await call("GET", "/me/policy", user)).json.tracking.motivo, "fuera_de_franja", "en curso desde hace 5 días");
      const post = (await call("POST", "/", user, haceMin(1, 2))).json;
      assert.deepEqual([post.accepted, post.tracking?.activo], [0, false]);

      await db.query(`UPDATE public.routes SET type = 'TURBO', status = 'ASSIGNED' WHERE id = $1`, [r.id]);
      assert.equal((await call("GET", "/me/policy", user)).json.tracking.motivo, "fuera_de_franja", "Turbo asignado hace 5 días");

      // Uno de ayer que sigue en curso (cruza la medianoche) mantiene el GPS.
      await db.query(`UPDATE public.routes SET type = 'DELIVERY', status = 'IN_PROGRESS', scheduled_date = $2::date - 1 WHERE id = $1`, [r.id, todayAr()]);
      assert.deepEqual((await call("GET", "/me/policy", user)).json.tracking, { activo: true, motivo: "recorrido_en_curso", hasta: null });
      assert.equal((await call("POST", "/", user, haceMin(3, 4))).json.accepted, 2);
    });
  })
);

test("fuera de la franja, lo grabado con el recorrido en curso se guarda aunque llegue después de completarlo; lo de después, no", { skip }, () =>
  tx(async (db) => {
    const { d, user } = await choferFueraDeFranja(db);
    // Empezó hace 10 min y se completó hace 150 s; el lote (hace 3 y 2 min) llega ahora.
    const { rows: [r] } = await db.query(
      `INSERT INTO public.routes (type, status, driver_id, scheduled_date, started_at, completed_at)
       VALUES ('DELIVERY', 'COMPLETED', $1, $2::date, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '150 seconds') RETURNING id`, [d.id, todayAr()]);
    await withServer(db, async (call) => {
      const post = (await call("POST", "/", user, haceMin(3, 2))).json;
      assert.deepEqual([post.accepted, post.duplicated, post.tracking?.activo], [1, 1, false], "se guarda la de hace 3 min; la de hace 2, no");

      // Terminado hace 2 horas: lo de recién no tiene recorrido.
      await db.query(`UPDATE public.routes SET completed_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [r.id]);
      const tarde = (await call("POST", "/", user, haceMin(5, 6))).json;
      assert.deepEqual([tarde.accepted, tarde.tracking?.activo], [0, false]);
    });
  })
);
