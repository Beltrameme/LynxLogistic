// Fase 3.6 ("LYNX — Master Plan: External API 2.0", autocancelación segura
// de Turbo). Contra Postgres real, mismo arnés que el resto de server/test.
// Cubre los casos que necesitan el fixture completo de despacho/oferta/
// aceptación (3.6.3) y las dos carreras de concurrencia reales (3.6.4) --
// los casos simples (antes de ofertar, después de custodia, Store ajena,
// reintento) ya quedaron cubiertos en storeExternalApi.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { cancelByStore, CancelError } = require("../current/delivery/cancelService");
const { safeDispatchWithPool } = require("../current/turbo/dispatchWithPool");
const turboSvc = require("../current/turbo/turboDispatchService");

let dbAvailable = true;
const created = { storeIds: [], tariffIds: [], deliveryIds: [], userIds: [], driverIds: [], usernames: [] };

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; }
});

async function cleanupIds(ids) {
  if (ids.deliveryIds.length) {
    await pool.query(
      `DELETE FROM public.routes WHERE id IN (SELECT route_id FROM public.turbo_dispatches WHERE delivery_id = ANY($1::int[]))`,
      [ids.deliveryIds]
    ).catch(() => {});
    await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [ids.deliveryIds]);
  }
  if (ids.driverIds.length) {
    await pool.query(`DELETE FROM public.driver_data WHERE id = ANY($1::int[])`, [ids.driverIds]);
  }
  if (ids.usernames.length) {
    await pool.query(`DELETE FROM legacy.driver_status WHERE username = ANY($1::text[])`, [ids.usernames]);
  }
  if (ids.userIds.length) {
    await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [ids.userIds]);
  }
  if (ids.storeIds.length) {
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [ids.storeIds]);
  }
  if (ids.tariffIds.length) {
    await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [ids.tariffIds]);
  }
}

// Limpieza POR TEST (no solo al final del archivo): sin esto, los choferes
// turbo_enabled de un test anterior quedan vivos en la misma STORE_LAT/
// STORE_LNG mientras corre el resto del archivo, y el dispatch de un test
// posterior puede ofertarle al chofer VIEJO en vez de al propio -- bug real
// encontrado corriendo esta suite repetidas veces (a veces "este turbo no
// te fue ofrecido", a veces una violación de FK en el cleanup final porque
// quedaban route_offers de un chofer que un test posterior nunca tocó). Cada
// test ahora limpia exactamente lo que creó, antes de que arranque el
// siguiente -- nunca depende de qué tests corrieron antes.
async function withPerTestCleanup(t, fn) {
  const snapshot = {
    storeIds: created.storeIds.length, tariffIds: created.tariffIds.length,
    deliveryIds: created.deliveryIds.length, userIds: created.userIds.length,
    driverIds: created.driverIds.length, usernames: created.usernames.length,
  };
  t.after(async () => {
    if (!dbAvailable) return;
    const mine = {
      storeIds: created.storeIds.splice(snapshot.storeIds),
      tariffIds: created.tariffIds.splice(snapshot.tariffIds),
      deliveryIds: created.deliveryIds.splice(snapshot.deliveryIds),
      userIds: created.userIds.splice(snapshot.userIds),
      driverIds: created.driverIds.splice(snapshot.driverIds),
      usernames: created.usernames.splice(snapshot.usernames),
    };
    await cleanupIds(mine);
  });
  await fn();
}

test.after(async () => {
  if (!dbAvailable) return;
  // Red de seguridad: si algún test no llegó a limpiar lo suyo (p. ej.
  // abortó antes de registrar su t.after), esto barre lo que haya quedado.
  await cleanupIds(created);
  await pool.end();
});

const STORE_LAT = -34.6037;
const STORE_LNG = -58.3816;
const NEAR_LAT = STORE_LAT - 0.02; // ~2.2km
const FIXED_NOW = new Date("2027-06-16T11:00:00-03:00"); // miércoles (weekday=3)

async function withTurboActiveAndWindow(fn) {
  await pool.query(`UPDATE public.turbo_config SET active = TRUE WHERE id = 1`);
  const win = await pool.query(
    `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
     VALUES (3,'10:00','14:00','16:00',TRUE) RETURNING id`
  );
  try {
    await fn();
  } finally {
    await pool.query(`UPDATE public.turbo_config SET active = FALSE WHERE id = 1`);
    await pool.query(`DELETE FROM public.turbo_delivery_windows WHERE id = $1`, [win.rows[0].id]);
  }
}

async function crearStoreGeocodificada() {
  const tariff = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo)
     VALUES ($1,'STORE',3200,4200,5200,6200,2500) RETURNING id`,
    [`T-TCS-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`]
  );
  created.tariffIds.push(tariff.rows[0].id);
  const store = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, tarifa_id, latitude, longitude)
     VALUES ($1, true, $2, $3, $4) RETURNING id`,
    [`Store TurboCancel ${Date.now()}-${Math.random()}`, tariff.rows[0].id, STORE_LAT, STORE_LNG]
  );
  created.storeIds.push(store.rows[0].id);
  return store.rows[0].id;
}

async function crearDeliveryTurboSinDespachar(storeId) {
  const delivery = await pool.query(
    `INSERT INTO public.deliveries (nombre_fantasia, store_id, is_turbo, delivery_latitude, delivery_longitude, direccion, nombre_destinatario)
     VALUES ('TurboCancelTest', $1, TRUE, $2, $3, 'Dirección de prueba', 'Test')
     RETURNING id`,
    [storeId, NEAR_LAT, STORE_LNG]
  );
  const deliveryId = delivery.rows[0].id;
  created.deliveryIds.push(deliveryId);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id) VALUES ($1)`, [deliveryId]);
  return deliveryId;
}

async function crearChoferTurbo() {
  const username = `test-turbo-driver-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','DRIVER') RETURNING id`,
    [username, `${username}@test.local`]
  );
  created.userIds.push(user.rows[0].id);
  const driver = await pool.query(
    `INSERT INTO public.driver_data (user_id, turbo_enabled, active) VALUES ($1, TRUE, TRUE) RETURNING id`,
    [user.rows[0].id]
  );
  created.driverIds.push(driver.rows[0].id);
  await pool.query(
    `INSERT INTO public.driver_positions (driver_id, latitude, longitude, recorded_at) VALUES ($1,$2,$3,NOW())`,
    [driver.rows[0].id, STORE_LAT, STORE_LNG]
  );
  // eligibleDrivers() exige además el interruptor propio del chofer en
  // legacy.driver_status.turbo_active (si esa tabla existe, que en esta
  // base sí) -- sin esta fila, el LEFT JOIN da NULL y COALESCE lo excluye
  // aunque driver_data.turbo_enabled sea TRUE.
  await pool.query(
    `INSERT INTO legacy.driver_status (username, turbo_active) VALUES ($1, TRUE)
     ON CONFLICT (username) DO UPDATE SET turbo_active = TRUE`,
    [username]
  );
  created.usernames.push(username);
  return driver.rows[0].id;
}

async function despacharYObtenerOferta(deliveryId) {
  await safeDispatchWithPool(pool, { deliveryId }, { now: FIXED_NOW });
  const offers = await pool.query(
    `SELECT ro.driver_id::int AS driver_id, ro.route_id::int AS route_id
       FROM public.route_offers ro
       JOIN public.turbo_dispatches td ON td.route_id = ro.route_id
      WHERE td.delivery_id = $1 AND ro.response IS NULL`,
    [deliveryId]
  );
  return offers.rows[0] ?? null;
}

async function aceptarOferta(routeId, driverId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await turboSvc.acceptOffer(client, routeId, driverId, { now: FIXED_NOW, actor: "test-driver" });
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------
// 3.6.3: fixture completo (oferta pendiente / aceptación sin custodia).
// ---------------------------------------------------------------------

test("cancelByStore: con una oferta pendiente, cancelar supersede route_offers y cancela ruta+dispatch", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withPerTestCleanup(t, () => withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    await crearChoferTurbo(); // candidato dentro del radio, para que haya oferta real
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId);
    const offer = await despacharYObtenerOferta(deliveryId);
    assert.ok(offer, "precondición: debe haber una oferta pendiente real");

    await cancelByStore(pool, deliveryId, storeId, { actor: `store:${storeId}` });

    const route = await pool.query(`SELECT status FROM public.routes WHERE id = $1`, [offer.route_id]);
    assert.equal(route.rows[0].status, "CANCELLED");
    const dispatch = await pool.query(`SELECT status FROM public.turbo_dispatches WHERE route_id = $1`, [offer.route_id]);
    assert.equal(dispatch.rows[0].status, "CANCELLED");
    const offers = await pool.query(`SELECT response FROM public.route_offers WHERE route_id = $1`, [offer.route_id]);
    assert.ok(offers.rows.every((r) => r.response === "SUPERSEDED"), "toda oferta pendiente debe quedar SUPERSEDED, ninguna viva");
    const d = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(d.rows[0].ops_status, "CANCELLED");
  }));
});

test("cancelByStore: después de aceptación (chofer asignado), antes de custodia, cancela y avisa al chofer", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withPerTestCleanup(t, () => withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const driverId = await crearChoferTurbo();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId);
    const offer = await despacharYObtenerOferta(deliveryId);
    assert.ok(offer);
    await aceptarOferta(offer.route_id, driverId);

    const beforeCancel = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(beforeCancel.rows[0].ops_status, "ENTERED", "aceptar NO transiciona ops_status -- custodia sigue sin transferir");
    const assigned = await pool.query(`SELECT status FROM public.turbo_dispatches WHERE route_id = $1`, [offer.route_id]);
    assert.equal(assigned.rows[0].status, "ASSIGNED");

    await cancelByStore(pool, deliveryId, storeId, { actor: `store:${storeId}` });

    const route = await pool.query(`SELECT status FROM public.routes WHERE id = $1`, [offer.route_id]);
    assert.equal(route.rows[0].status, "CANCELLED");
    const d = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(d.rows[0].ops_status, "CANCELLED");

    const notif = await pool.query(
      `SELECT 1 FROM public.notification_log WHERE recipient_user_id = (SELECT user_id FROM public.driver_data WHERE id = $1) AND data->>'deliveryId' = $2::text`,
      [driverId, deliveryId]
    );
    assert.ok(notif.rows.length > 0, "el chofer que había aceptado debe recibir un aviso de la cancelación");
  }));
});

// ---------------------------------------------------------------------
// 3.6.4: concurrencia real -- se prueban los dos órdenes posibles,
// nunca se asume cuál "gana".
// ---------------------------------------------------------------------

test("concurrencia: cancelación vs. aceptación -- si la cancelación toma el lock de `routes` primero, la aceptación posterior ve la ruta CANCELLED y la rechaza", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withPerTestCleanup(t, () => withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const driverId = await crearChoferTurbo();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId);
    const offer = await despacharYObtenerOferta(deliveryId);
    assert.ok(offer);

    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT * FROM public.routes WHERE id = $1 FOR UPDATE`, [offer.route_id]);

      const cancelPromise = cancelByStore(pool, deliveryId, storeId, { actor: `store:${storeId}` });
      const blocked = await Promise.race([
        cancelPromise.then(() => "resolved"),
        new Promise((resolve) => setTimeout(() => resolve("still-blocked"), 300)),
      ]);
      assert.equal(blocked, "still-blocked", "la cancelación debe estar genuinamente bloqueada por el lock de routes");

      await holder.query("COMMIT"); // libera el lock -- la cancelación (ya en cola) gana
      await Promise.race([
        cancelPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout: posible deadlock")), 3000)),
      ]);
    } finally {
      try { await holder.query("ROLLBACK"); } catch {}
      holder.release();
    }

    // La cancelación ya ganó y canceló la ruta -- la aceptación que llega
    // después debe ver la ruta CANCELLED bajo su propio lock y rechazar.
    await assert.rejects(
      () => aceptarOferta(offer.route_id, driverId),
      (err) => err.statusCode === 409
    );
  }));
});

test("concurrencia: cancelación vs. aceptación -- si la aceptación gana primero, la cancelación posterior ve el chofer asignado y cancela igual (custodia no transfirió)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withPerTestCleanup(t, () => withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const driverId = await crearChoferTurbo();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId);
    const offer = await despacharYObtenerOferta(deliveryId);
    assert.ok(offer);

    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT * FROM public.routes WHERE id = $1 FOR UPDATE`, [offer.route_id]);

      const cancelPromise = cancelByStore(pool, deliveryId, storeId, { actor: `store:${storeId}` });
      const blocked = await Promise.race([
        cancelPromise.then(() => "resolved"),
        new Promise((resolve) => setTimeout(() => resolve("still-blocked"), 300)),
      ]);
      assert.equal(blocked, "still-blocked");

      // La aceptación corre bajo el mismo lock que `holder` sostiene (simula
      // que acceptOffer ganó la carrera) y confirma ANTES de soltar.
      await holder.query(`UPDATE public.routes SET driver_id = $2 WHERE id = $1`, [offer.route_id, driverId]);
      await holder.query(`UPDATE public.turbo_dispatches SET status = 'ASSIGNED' WHERE route_id = $1`, [offer.route_id]);
      await holder.query(`UPDATE public.route_offers SET response = 'ACCEPTED', responded_at = NOW() WHERE route_id = $1 AND driver_id = $2`, [offer.route_id, driverId]);
      await holder.query("COMMIT");

      await Promise.race([
        cancelPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout: posible deadlock")), 3000)),
      ]);
    } finally {
      try { await holder.query("ROLLBACK"); } catch {}
      holder.release();
    }

    const route = await pool.query(`SELECT status FROM public.routes WHERE id = $1`, [offer.route_id]);
    assert.equal(route.rows[0].status, "CANCELLED", "la cancelación debe ganar igual -- custodia nunca transfirió por una aceptación");
    const d = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(d.rows[0].ops_status, "CANCELLED");
  }));
});

test("concurrencia: cancelación vs. recuperación del despacho -- si la cancelación toma el lock de delivery_status primero, el intento de despacho posterior la respeta y no crea una ruta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withPerTestCleanup(t, () => withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId);

    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`, [deliveryId]);

      const cancelPromise = cancelByStore(pool, deliveryId, storeId, { actor: `store:${storeId}` });
      const blocked = await Promise.race([
        cancelPromise.then(() => "resolved"),
        new Promise((resolve) => setTimeout(() => resolve("still-blocked"), 300)),
      ]);
      assert.equal(blocked, "still-blocked", "la cancelación debe estar bloqueada por el mismo lock que usa attachDelivery");

      await holder.query("COMMIT");
      await Promise.race([
        cancelPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout: posible deadlock")), 3000)),
      ]);
    } finally {
      try { await holder.query("ROLLBACK"); } catch {}
      holder.release();
    }

    // El Delivery ya está CANCELLED -- un intento de despacho posterior
    // (como el del cron de recuperación) debe respetarlo vía attachDelivery
    // (opsAllowedToAttach no incluye CANCELLED), nunca crear una ruta.
    await safeDispatchWithPool(pool, { deliveryId }, { now: FIXED_NOW });
    const dispatches = await pool.query(`SELECT count(*)::int AS n FROM public.turbo_dispatches WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(dispatches.rows[0].n, 0, "nunca se despacha un envío ya cancelado");
  }));
});
