// Recálculo de webhooks (auditoría 28-nov-2026, B1): un cambio de estado que
// entra mientras el envío está tomado no se pierde. Antes el recálculo
// tomaba solo la marca de pendiente: el cambio encolaba contra esa misma
// marca (ON CONFLICT DO NOTHING), el DELETE final la borraba y su evento no
// salía nunca. Ahora el recálculo toma primero el envío (el mismo lock de
// cualquier escritura de estado): si está ocupado lo deja para la próxima
// vuelta. Usa conexiones reales (dos sesiones) y limpia lo que crea.

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 4,
  });
}
test.after(async () => { if (pool) await pool.end(); });

const { processPendingRecomputes } = require("../current/delivery/webhookEvents");
const ops = require("../current/delivery/opsService");
const quiet = { log() {}, error() {} };

test("un cambio que está en curso durante el recálculo sale en la vuelta siguiente", { skip }, async () => {
  const store = (await pool.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [`WH-LOCK ${Date.now()}`])).rows[0].id;
  const id = (await pool.query(
    `INSERT INTO public.deliveries (store_id, method, nombre_destinatario, direccion, codigo_postal, cantidad_bultos)
     VALUES ($1, 'external', 'Ana', 'Calle 1', '1405', 1) RETURNING id::int AS id`, [store])).rows[0].id;
  try {
    await pool.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, ops_status) VALUES ($1, NOW(), 'ENTERED')`, [id]);
    await pool.query(`INSERT INTO public.delivery_webhook_pending (delivery_id) VALUES ($1) ON CONFLICT DO NOTHING`, [id]);
    await processPendingRecomputes(pool, { log: quiet });
    const estados = async () => (await pool.query(`SELECT public_status FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [id])).rows.map((r) => r.public_status);
    assert.deepEqual(await estados(), ["READY_TO_PRINT"]);

    // Otra sesión cambia el estado y encola, sin terminar todavía.
    await pool.query(`INSERT INTO public.delivery_webhook_pending (delivery_id) VALUES ($1) ON CONFLICT DO NOTHING`, [id]);
    const writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      await ops.transition(writer, id, "COLLECTED", { source: "system", actor: "prueba" });

      // El recálculo corre mientras tanto: el envío está ocupado, no lo toca.
      await processPendingRecomputes(pool, { log: quiet });
      const pend = (await pool.query(`SELECT count(*)::int AS n FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [id])).rows[0].n;
      assert.equal(pend, 1, "la marca queda para la próxima vuelta");
      await writer.query("COMMIT");
    } catch (e) {
      await writer.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      writer.release();
    }

    await processPendingRecomputes(pool, { log: quiet });
    assert.deepEqual(await estados(), ["READY_TO_PRINT", "PICKED_UP"], "el cambio no se perdió");
    const pend = (await pool.query(`SELECT count(*)::int AS n FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [id])).rows[0].n;
    assert.equal(pend, 0);
  } finally {
    await pool.query(`DELETE FROM public.deliveries WHERE id = $1`, [id]);
    await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [store]);
  }
});
