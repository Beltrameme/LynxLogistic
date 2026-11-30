// GET /v2/deliveries (Envíos → Lista de envíos): filtro por TIPO de fecha en
// el backend (deliveryDates.js) y estado interno separado del proveedor.
//   date_type=sistema    COALESCE(fecha_wynflex, created_at) — nunca updated_at
//   date_type=colecta    delivery_status.collected_at (sin colecta no aparece)
//   date_type=asignacion tuvo una asignación a un reparto en el rango (cada día
//                        de una reasignación); la fila trae la última y cuántas.
// Contra el Postgres del ambiente, limpieza manual al final. Se saltea sin
// TEST_PG_HOST.
const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 4 });
}

async function crearDelivery(storeId, { fechaWynflex = null, createdAt = null, updatedAt = null, collectedAt = null, opsStatus = "ENTERED", statusMl = null } = {}) {
  const d = await pool.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
  const id = d.rows[0].id;
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, created_at, updated_at, status, ops_status, status_ml, collected_at, collected_source)
     VALUES ($1, $2::timestamp, COALESCE($3::timestamp, NOW()), COALESCE($4::timestamp, NOW()), 'Entered', $5, $6, $7::timestamp,
             CASE WHEN $7::timestamp IS NULL THEN NULL ELSE 'lightdata' END)`,
    [id, fechaWynflex, createdAt, updatedAt, opsStatus, statusMl, collectedAt]
  );
  return id;
}

async function asignar(deliveryId, routeId, at, toStatus = "ASSIGNED_TO_ROUTE") {
  await pool.query(
    `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, route_id, source, actor, at)
     VALUES ($1, 'SHELVED', $2, $3, 'admin', 'prueba', $4::timestamp)`,
    [deliveryId, toStatus, routeId, at]
  );
}

test("GET /v2/deliveries: tipo de fecha en el backend (sistema / colecta / asignación) y estado Lynx separado del proveedor", { skip }, async () => {
  const express = require("express");
  const router = require("../current/delivery/delivery");
  const storeId = (await pool.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 1`)).rows[0].id;
  const admin = (await pool.query(`SELECT user_id::int AS id FROM public.admin_data WHERE db_access = true AND active IS NOT FALSE LIMIT 1`)).rows[0];
  if (!admin) return; // sin un admin con db_access en este ambiente, se saltea

  const ids = [];
  const routeIds = [];
  try {
    // Alta el 13 (sistema) y nada más.
    const ayer = await crearDelivery(storeId, { fechaWynflex: "2026-09-13T10:00:00" });
    // Alta el 14; colectado el 13 según LightData (OAuth que LightData confirmó).
    const oauthColectado = await crearDelivery(storeId, { fechaWynflex: "2026-09-14T10:00:00", collectedAt: "2026-09-13T18:00:00", opsStatus: "COLLECTED", statusMl: "shipped" });
    // Sin fecha_wynflex (dato viejo): cae a created_at (13), aunque updated_at sea del 14.
    const sinWynflex = await crearDelivery(storeId, { fechaWynflex: null, createdAt: "2026-09-13T09:00:00", updatedAt: "2026-09-14T11:00:00" });
    // Asignado a un reparto el 14 y reasignado el 15.
    const reasignado = await crearDelivery(storeId, { fechaWynflex: "2026-09-10T10:00:00", opsStatus: "OUT_FOR_DELIVERY" });
    ids.push(ayer, oauthColectado, sinWynflex, reasignado);
    const reparto = (await pool.query(`INSERT INTO public.routes (type, scheduled_date, status) VALUES ('DELIVERY', '2026-09-14', 'COMPLETED') RETURNING id::int AS id`)).rows[0].id;
    const reparto2 = (await pool.query(`INSERT INTO public.routes (type, scheduled_date, status) VALUES ('DELIVERY', '2026-09-15', 'IN_PROGRESS') RETURNING id::int AS id`)).rows[0].id;
    const colecta = (await pool.query(`INSERT INTO public.routes (type, scheduled_date, status) VALUES ('PICKUP', '2026-09-16', 'COMPLETED') RETURNING id::int AS id`)).rows[0].id;
    routeIds.push(reparto, reparto2, colecta);
    await asignar(reasignado, reparto, "2026-09-14T09:00:00");
    await asignar(reasignado, reparto2, "2026-09-15T08:30:00", "OUT_FOR_DELIVERY");
    await asignar(reasignado, colecta, "2026-09-16T08:30:00", "OUT_FOR_DELIVERY"); // una colecta NO es asignación de reparto

    const app = express();
    app.use((req, _res, next) => { req.user = { id: admin.id, rol: "ADMIN" }; next(); });
    app.use("/v2/deliveries", router);
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const base = `http://localhost:${server.address().port}/v2/deliveries`;
    const get = async (qs) => (await fetch(`${base}${qs}`).then((r) => r.json()));
    const idsOf = (j) => new Set(j.deliveries.map((d) => d.id));
    try {
      // Sin fechas: todo ("Todos").
      const todos = idsOf(await get(""));
      assert.ok(ids.every((id) => todos.has(id)));

      // Sistema (default): el 13 trae «ayer» y el dato viejo por created_at; updated_at no lo mueve al 14.
      const s13 = idsOf(await get("?date_from=2026-09-13&date_to=2026-09-13"));
      assert.ok(s13.has(ayer) && s13.has(sinWynflex));
      assert.ok(!s13.has(oauthColectado));
      const s14 = idsOf(await get("?date_type=sistema&date_from=2026-09-14&date_to=2026-09-14"));
      assert.ok(s14.has(oauthColectado));
      assert.ok(!s14.has(sinWynflex), "updated_at ya no decide la fecha de sistema");

      // Colecta: el OAuth colectado aparece el 13 (su colecta), no el 14 (su alta); sin colecta no aparece nunca.
      const c13 = idsOf(await get("?date_type=colecta&date_from=2026-09-13&date_to=2026-09-13"));
      assert.ok(c13.has(oauthColectado));
      assert.ok(!c13.has(ayer) && !c13.has(sinWynflex));
      assert.ok(!idsOf(await get("?date_type=colecta&date_from=2026-09-14&date_to=2026-09-14")).has(oauthColectado));

      // Asignación: aparece el 14 y el 15 (reasignación); el 16 no (era una colecta).
      assert.ok(idsOf(await get("?date_type=asignacion&date_from=2026-09-14&date_to=2026-09-14")).has(reasignado));
      assert.ok(idsOf(await get("?date_type=asignacion&date_from=2026-09-15&date_to=2026-09-15")).has(reasignado));
      assert.ok(!idsOf(await get("?date_type=asignacion&date_from=2026-09-16&date_to=2026-09-16")).has(reasignado));
      assert.ok(!idsOf(await get("?date_type=asignacion&date_from=2026-09-14&date_to=2026-09-15")).has(ayer), "sin asignación no aparece");

      // Estado Lynx y estado del proveedor, separados, en la misma fila.
      const row = (await get("?date_type=colecta&date_from=2026-09-13&date_to=2026-09-13")).deliveries.find((d) => d.id === oauthColectado);
      assert.equal(row.ops_status, "COLLECTED");
      assert.equal(row.status_ml, "shipped");
      assert.equal(row.collected_source, "lightdata");
      const r2 = (await get("?date_type=asignacion&date_from=2026-09-15&date_to=2026-09-15")).deliveries.find((d) => d.id === reasignado);
      assert.equal(r2.asignaciones, 2, "la colecta no cuenta como asignación");
      assert.match(String(r2.ultima_asignacion_at), /2026-09-15/);

      // Validaciones.
      assert.equal((await fetch(`${base}?date_type=venta`)).status, 400);
      assert.equal((await fetch(`${base}?date_from=14-09-2026`)).status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    for (const id of ids) {
      await pool.query(`DELETE FROM public.delivery_ops_events WHERE delivery_id = $1`, [id]).catch(() => {});
      await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = $1`, [id]).catch(() => {});
      await pool.query(`DELETE FROM public.deliveries WHERE id = $1`, [id]).catch(() => {});
    }
    for (const id of routeIds) await pool.query(`DELETE FROM public.routes WHERE id = $1`, [id]).catch(() => {});
  }
});

test.after(async () => { if (pool) await pool.end(); });
