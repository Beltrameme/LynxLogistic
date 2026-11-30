// Sugerencias y errores contra un Postgres REAL: el tope por hora aguanta
// reportes simultáneos del mismo usuario (antes, contar y guardar iban por
// separado y dos pedidos a la vez pasaban los dos el último lugar).
//
// Se saltea si no hay TEST_PG_* en el ambiente:
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 8,
  });
}

const svc = require("../current/feedback/feedbackService");

test.after(async () => { if (pool) await pool.end(); });

test("tope por hora: con un lugar libre y cinco reportes a la vez, entra uno solo", { skip }, async () => {
  const username = `test-feedback-race-${Date.now()}`;
  const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','DRIVER') RETURNING id::int AS id`, [username, `${username}@test.local`]);
  const user = { id: u.rows[0].id, username, rol: "DRIVER" };
  try {
    for (let i = 0; i < svc.MAX_PER_HOUR - 1; i++) {
      await pool.query(`INSERT INTO public.user_feedback (kind, message, user_id) VALUES ('ERROR', 'relleno', $1)`, [user.id]);
    }
    // Cinco conexiones ya abiertas: si no, la primera termina antes de que las
    // otras se conecten y la carrera no se ve.
    await Promise.all(Array.from({ length: 5 }, () => pool.query("SELECT pg_sleep(0.05)")));
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => svc.createReport(pool, user, { kind: "ERROR", message: `a la vez ${i}` }, "prueba"))
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    const limited = results.filter((r) => r.status === "rejected" && r.reason?.statusCode === 429);
    assert.equal(ok.length, 1, "entra uno solo");
    assert.equal(limited.length, 4, "los otros cuatro son 429");
    const n = (await pool.query(`SELECT COUNT(*)::int AS n FROM public.user_feedback WHERE user_id = $1`, [user.id])).rows[0].n;
    assert.equal(n, svc.MAX_PER_HOUR);
  } finally {
    await pool.query(`DELETE FROM public.user_feedback WHERE user_id = $1`, [user.id]);
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [user.id]);
  }
});
