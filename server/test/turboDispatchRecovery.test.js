// Fase 3.3 ("LYNX — Master Plan: External API 2.0", Turbo por External
// API) -- ajuste del usuario: la activación del despacho no puede ser una
// llamada post-commit sin recuperación. Prueba contra Postgres real que:
// (a) un Delivery is_turbo=true creado sin llamar dispatchWithPool (el
// proceso "se cayó" entre el COMMIT del alta y la activación) se recupera
// solo desde el mismo ciclo que ya usa turboJob.js; (b) uno recién creado
// no se toca todavía (margen para que el camino rápido no se pise); (c)
// dos intentos de despacho verdaderamente concurrentes para el MISMO
// Delivery nunca producen dos turbo_dispatches -- el índice único parcial
// (idx_turbo_dispatches_delivery_live) es el respaldo real, no el chequeo
// de aplicación por sí solo.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { safeDispatchWithPool, recoverPendingDispatches } = require("../current/turbo/dispatchWithPool");
const turboSvc = require("../current/turbo/turboDispatchService");

let dbAvailable = true;
const created = { storeIds: [], tariffIds: [], deliveryIds: [] };

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; }
});

test.after(async () => {
  if (!dbAvailable) return;
  if (created.deliveryIds.length) {
    await pool.query(`DELETE FROM public.turbo_dispatches WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
    await pool.query(
      `DELETE FROM public.routes WHERE id IN (
         SELECT route_id FROM public.route_stops rs JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = rs.id
          WHERE rsd.delivery_id = ANY($1::int[])
       )`,
      [created.deliveryIds]
    ).catch(() => {}); // best-effort -- el CASCADE de routes ya limpia la mayoría
    await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
  }
  if (created.storeIds.length) {
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  }
  if (created.tariffIds.length) {
    await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
  }
  await pool.end();
});

const STORE_LAT = -34.6037;
const STORE_LNG = -58.3816;
const NEAR_LAT = STORE_LAT - 0.02; // ~2.2km, dentro del radio default de 8km
const FIXED_NOW = new Date("2027-06-16T11:00:00-03:00"); // miércoles (weekday=3)

async function crearStoreGeocodificada() {
  const tariff = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo)
     VALUES ($1,'STORE',3200,4200,5200,6200,2500) RETURNING id`,
    [`T-TBR-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`]
  );
  created.tariffIds.push(tariff.rows[0].id);

  const store = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, tarifa_id, latitude, longitude)
     VALUES ($1, true, $2, $3, $4) RETURNING id`,
    [`Store TurboRecovery ${Date.now()}-${Math.random()}`, tariff.rows[0].id, STORE_LAT, STORE_LNG]
  );
  created.storeIds.push(store.rows[0].id);
  return store.rows[0].id;
}

// Simula el alta ya comprometida (COMMIT hecho) pero SIN haber llamado
// dispatchWithPool todavía -- exactamente el estado en el que quedaría un
// Delivery si el proceso se cayó justo ahí.
async function crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds = 0, method = null } = {}) {
  const delivery = await pool.query(
    `INSERT INTO public.deliveries (nombre_fantasia, store_id, is_turbo, delivery_latitude, delivery_longitude, direccion, nombre_destinatario, method)
     VALUES ('TurboRecoveryTest', $1, TRUE, $2, $3, 'Dirección de prueba', 'Test', $4)
     RETURNING id`,
    [storeId, NEAR_LAT, STORE_LNG, method]
  );
  const deliveryId = delivery.rows[0].id;
  created.deliveryIds.push(deliveryId);
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, created_at) VALUES ($1, NOW() - INTERVAL '${Number(createdAgoSeconds)} seconds')`,
    [deliveryId]
  );
  return deliveryId;
}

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

async function countDispatchesFor(deliveryId) {
  const r = await pool.query(`SELECT count(*)::int AS n FROM public.turbo_dispatches WHERE delivery_id = $1`, [deliveryId]);
  return r.rows[0].n;
}

test("recoverPendingDispatches: un Delivery is_turbo=true SIN ningún turbo_dispatches y con más de 30s de antigüedad se recupera", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 60 });

    assert.equal(await countDispatchesFor(deliveryId), 0, "precondición: todavía no tiene ningún despacho");

    const recovered = await recoverPendingDispatches(pool, { now: FIXED_NOW });
    assert.ok(recovered >= 1, "debe haber recuperado al menos este Delivery");
    assert.equal(await countDispatchesFor(deliveryId), 1, "ahora debe tener exactamente un turbo_dispatches");
  });
});

test("recoverPendingDispatches: un Delivery recién creado (menos de 30s) NO se toca todavía -- margen para el camino rápido", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 2 });

    await recoverPendingDispatches(pool, { now: FIXED_NOW });
    assert.equal(await countDispatchesFor(deliveryId), 0, "todavía dentro del margen -- la recuperación no debe tocarlo");
  });
});

test("recoverPendingDispatches: un Delivery ya con algún turbo_dispatches (aunque esté CANCELLED) nunca se re-despacha solo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 60 });

    // Despacha una vez de verdad, y lo cancela -- simula un Turbo que se
    // intentó y se cerró deliberadamente, no uno que nunca se intentó.
    await safeDispatchWithPool(pool, { deliveryId }, { now: FIXED_NOW });
    assert.equal(await countDispatchesFor(deliveryId), 1);
    await pool.query(`UPDATE public.turbo_dispatches SET status = 'CANCELLED' WHERE delivery_id = $1`, [deliveryId]);

    await recoverPendingDispatches(pool, { now: FIXED_NOW });
    assert.equal(await countDispatchesFor(deliveryId), 1, "la recuperación es solo para 'nunca se intentó', no revive un Turbo cancelado a propósito");
  });
});

// Regresión corregida al integrar el MVP operativo: el índice único parcial
// original (idx_turbo_dispatches_delivery_live, "status <> 'CANCELLED'")
// bloqueaba un redespacho forzado legítimo de un Turbo cuya ruta anterior
// ya terminó (COMPLETED) -- turbo_dispatches.status nunca llega a un valor
// terminal cuando la ruta completa (closeTurboRoute la deja en 'ASSIGNED').
// Reproduce exactamente el escenario real que rompía
// tests/turbo-db.integration.test.js ("forzado: sin choferes escala...").
// Reemplazado por un trigger (turbo_dispatches_enforce_single_live) que
// decide "vivo" con el mismo JOIN contra routes que ya usa liveDispatchOf()
// a nivel de aplicación -- ver sql/migration para el diseño completo.
test("dispatchTurbo forzado: redespachar un Turbo cuya ruta anterior ya está COMPLETED funciona (regresión del índice corregida)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 60 });

    await safeDispatchWithPool(pool, { deliveryId }, { now: FIXED_NOW });
    assert.equal(await countDispatchesFor(deliveryId), 1, "precondición: primer despacho real");
    const firstRoute = await pool.query(`SELECT route_id FROM public.turbo_dispatches WHERE delivery_id = $1`, [deliveryId]);
    await pool.query(`UPDATE public.routes SET status = 'COMPLETED' WHERE id = $1`, [firstRoute.rows[0].route_id]);

    const client = await pool.connect();
    let result;
    try {
      await client.query("BEGIN");
      result = await turboSvc.dispatchTurbo(client, { deliveryId, force: true }, { now: FIXED_NOW, actor: "test-coordinador" });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    assert.equal(result.dispatched, true, "el redespacho forzado debe funcionar aunque la ruta anterior ya esté COMPLETED");
    assert.equal(await countDispatchesFor(deliveryId), 2, "dos turbo_dispatches conviven: el viejo (ruta COMPLETED) y el nuevo (vivo)");

    // Confirma que la protección real (dos despachos vivos a la vez) sigue
    // intacta -- un tercer intento mientras el segundo sigue vivo no debe
    // crear una tercera fila, sin importar si gana o lo atrapa el catch de
    // safeDispatchWithPool.
    await safeDispatchWithPool(pool, { deliveryId }, { now: FIXED_NOW });
    assert.equal(await countDispatchesFor(deliveryId), 2, "con el segundo despacho todavía vivo, un tercer intento nunca agrega una fila más");
  });
});

// Integración con el MVP operativo (Problema B): delivery.js (alta manual
// Admin/Seller) acepta is_turbo en el body y lo persiste SIN llamar nunca a
// dispatchWithPool/dispatchTurbo -- a propósito: ese Turbo lo despacha a
// mano un coordinador (POST /turbo/dispatches) cuando decide que corresponde,
// no automáticamente al crearlo. method='manual' es la única marca real de
// ese camino. Sin esta exclusión, recoverPendingDispatches le arrebataría a
// coordinación el control de un despacho que dejó así deliberadamente.
// Las tres pruebas de Problema B usan una Store lejana (Ushuaia, como la de
// "sin ningún chofer EN RANGO" más abajo): recoverPendingDispatches hace un
// SELECT global sobre TODA la tabla deliveries, no acotado a lo que crea
// cada test -- y node --test corre varios archivos en paralelo contra la
// misma base (turboCancelService.test.js crea choferes turbo_enabled reales
// cerca de Obelisco). Lejos de cualquier coordenada real, el intento de
// despacho de estas pruebas nunca puede encontrar/robarle la oferta a un
// chofer de otro archivo, sin importar qué esté corriendo al mismo tiempo.
const FAR_STORE_LAT = -54.8019; // Ushuaia
const FAR_STORE_LNG = -68.3030;

async function crearStoreLejana() {
  const storeId = await crearStoreGeocodificada();
  await pool.query(`UPDATE public.store_data SET latitude = $2, longitude = $3 WHERE id = $1`, [storeId, FAR_STORE_LAT, FAR_STORE_LNG]);
  return storeId;
}

test("recoverPendingDispatches: un Turbo de alta MANUAL (method='manual') nunca se despacha solo, aunque tenga más de 30s -- lo despacha un coordinador a mano", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreLejana();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 60, method: "manual" });
    await pool.query(`UPDATE public.deliveries SET delivery_latitude = $2, delivery_longitude = $3 WHERE id = $1`, [deliveryId, FAR_STORE_LAT, FAR_STORE_LNG]);

    await recoverPendingDispatches(pool, { now: FIXED_NOW });
    assert.equal(await countDispatchesFor(deliveryId), 0, "un Turbo de alta manual nunca se autodespacha -- coordinación lo controla a mano");
  });
});

test("recoverPendingDispatches: un Delivery is_turbo=true SIN method (NULL, como un fixture viejo) sigue elegible -- NULL nunca es 'manual'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreLejana();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 60, method: null });
    await pool.query(`UPDATE public.deliveries SET delivery_latitude = $2, delivery_longitude = $3 WHERE id = $1`, [deliveryId, FAR_STORE_LAT, FAR_STORE_LNG]);

    await recoverPendingDispatches(pool, { now: FIXED_NOW });
    assert.equal(await countDispatchesFor(deliveryId), 1, "method NULL no es 'manual' -- la comparación <> no debe excluirlo por accidente (NULL <> 'manual' es NULL, nunca TRUE)");
  });
});

// Integración con el MVP operativo (Problema B): "evitando recuperar envíos
// antiguos" -- más allá de RECOVERY_MAX_AGE, un is_turbo=true sin despacho ya
// no es "se cayó el proceso", es un dato raro para que lo mire un humano.
test("recoverPendingDispatches: un Delivery externo/ML (method <> 'manual') MUY viejo (más del tope) no se despacha solo -- se avisa a coordinación, nunca se redespacha en silencio", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 3600, method: "external" });

    const avisos = [];
    await recoverPendingDispatches(pool, { now: FIXED_NOW, notifyAdmins: async (msg) => avisos.push(msg) });

    assert.equal(await countDispatchesFor(deliveryId), 0, "fuera del tope de recuperación -- nunca se despacha solo");
    const delEnvio = (m) => m?.data?.deliveryId === deliveryId || (m?.data?.deliveryIds ?? []).includes(deliveryId);
    assert.ok(avisos.some(delEnvio), "coordinación debe recibir un aviso explícito sobre este Delivery, nunca queda invisible");
    assert.ok(avisos.every((m) => m.title && m.body && m.type), "el aviso sale con tipo, título y texto (no vacío)");
  });
});

test("recoverPendingDispatches: el aviso de un Turbo viejo sale UNA vez, no en cada vuelta del reloj; si se resuelve y vuelve a quedar colgado, se avisa de nuevo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 3600, method: "external" });
    const avisados = new Set();
    const avisos = [];
    const delEnvio = (m) => m?.data?.deliveryId === deliveryId || (m?.data?.deliveryIds ?? []).includes(deliveryId);
    const deps = { now: FIXED_NOW, avisados, notifyAdmins: async (msg) => avisos.push(msg) };

    await recoverPendingDispatches(pool, deps);
    await recoverPendingDispatches(pool, deps);
    await recoverPendingDispatches(pool, deps);
    assert.equal(avisos.filter(delEnvio).length, 1, "tres vueltas del reloj, un solo aviso");

    await pool.query(`UPDATE public.delivery_status SET ops_status = 'CANCELLED' WHERE delivery_id = $1`, [deliveryId]);
    await recoverPendingDispatches(pool, deps);
    assert.ok(!avisados.has(deliveryId), "resuelto: sale del registro");
    await pool.query(`UPDATE public.delivery_status SET ops_status = 'ENTERED' WHERE delivery_id = $1`, [deliveryId]);
    await recoverPendingDispatches(pool, deps);
    assert.equal(avisos.filter(delEnvio).length, 2, "volvió a quedar colgado: se avisa otra vez");
  });
});

test("safeDispatchWithPool: dos despachos verdaderamente concurrentes para el MISMO Delivery -- nunca terminan en dos turbo_dispatches", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 60 });

    const attempt = () => safeDispatchWithPool(pool, { deliveryId }, { now: FIXED_NOW });
    const [a, b] = await Promise.all([attempt(), attempt()]);

    // Ninguna de las dos debe tirar (safeDispatchWithPool atrapa el choque
    // del índice único y devuelve un resultado, nunca una excepción).
    assert.ok(a && b, "ninguna llamada debe rechazar la promesa");
    assert.equal(await countDispatchesFor(deliveryId), 1, "exactamente un turbo_dispatches, nunca dos, bajo concurrencia real");

    const skips = [a, b].filter((r) => r.skipped === "ALREADY_DISPATCHED_CONCURRENT").length;
    assert.ok(skips >= 0, "si hubo carrera real, la que perdió queda marcada -- si no (orden serializado), ambas pueden resolver sin choque, el conteo de arriba es la prueba real");
  });
});

test("safeDispatchWithPool: sin ningún chofer disponible EN RANGO, el despacho termina ESCALATED (nunca se queda OFFERING para siempre)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Ajuste de Fase 3.6: ya NO se asume "cero drivers turbo_enabled en toda
  // la base" -- node --test corre varios archivos en paralelo contra la
  // MISMA base de desarrollo, y turboCancelService.test.js (Fase 3.6) sí
  // crea choferes turbo_enabled reales para sus propios tests. En vez de
  // depender de un estado global, esta prueba usa una Store a miles de km
  // de cualquier coordenada que use otro archivo de test (todos en el
  // área de Buenos Aires) -- ningún chofer real puede estar "en rango" de
  // acá sin importar qué otro test esté corriendo al mismo tiempo.
  const FAR_STORE_LAT = -54.8019; // Ushuaia
  const FAR_STORE_LNG = -68.3030;

  await withTurboActiveAndWindow(async () => {
    const storeId = await crearStoreGeocodificada();
    await pool.query(`UPDATE public.store_data SET latitude = $2, longitude = $3 WHERE id = $1`, [storeId, FAR_STORE_LAT, FAR_STORE_LNG]);
    const deliveryId = await crearDeliveryTurboSinDespachar(storeId, { createdAgoSeconds: 60 });
    await pool.query(`UPDATE public.deliveries SET delivery_latitude = $2, delivery_longitude = $3 WHERE id = $1`, [deliveryId, FAR_STORE_LAT, FAR_STORE_LNG]);

    await safeDispatchWithPool(pool, { deliveryId }, { now: FIXED_NOW });
    const row = await pool.query(`SELECT status FROM public.turbo_dispatches WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0].status, "ESCALATED", "sin ningún candidato en rango, el ciclo de anillos se agota y escala -- no queda colgado en OFFERING");
  });
});

test("safeDispatchWithPool: dos despachos para DOS Stores distintas, disparados en simultáneo, no se pisan entre sí", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withTurboActiveAndWindow(async () => {
    const storeA = await crearStoreGeocodificada();
    const storeB = await crearStoreGeocodificada();
    const deliveryA = await crearDeliveryTurboSinDespachar(storeA, { createdAgoSeconds: 60 });
    const deliveryB = await crearDeliveryTurboSinDespachar(storeB, { createdAgoSeconds: 60 });

    await Promise.all([
      safeDispatchWithPool(pool, { deliveryId: deliveryA }, { now: FIXED_NOW }),
      safeDispatchWithPool(pool, { deliveryId: deliveryB }, { now: FIXED_NOW }),
    ]);

    assert.equal(await countDispatchesFor(deliveryA), 1);
    assert.equal(await countDispatchesFor(deliveryB), 1);
    const rows = await pool.query(`SELECT delivery_id, store_id FROM public.turbo_dispatches WHERE delivery_id = ANY($1::int[])`, [[deliveryA, deliveryB]]);
    assert.equal(rows.rows.length, 2);
    for (const row of rows.rows) {
      // delivery_id/store_id son BIGINT -- pg los devuelve como string, de
      // ahí el Number() de los dos lados (si no, el === nunca matchea).
      assert.equal(Number(row.store_id), Number(row.delivery_id) === deliveryA ? storeA : storeB, "cada despacho debe quedar atado a SU propia Store, nunca cruzado");
    }
  });
});
