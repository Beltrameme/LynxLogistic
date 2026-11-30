// Fase 1.3 ("LYNX — Master Plan: External API 2.0", Promise Engine).
// Contra Postgres real, mismo arnés que el resto de server/test.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { replaceCutoffs } = require("../current/routes/routeService");
const { computePromise, persistPromise, getPersistedPromise, toPublicPromiseJson } = require("../current/delivery/promiseService");

let dbAvailable = true;
const created = { storeIds: [], deliveryIds: [] };

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; }
});

test.after(async () => {
  if (!dbAvailable) return;
  if (created.deliveryIds.length) {
    await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
  }
  if (created.storeIds.length) {
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  }
  await pool.end();
});

async function crearStoreTest() {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id`,
    [`Store PromiseTest ${Date.now()}-${Math.random()}`]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

async function crearDeliveryTest() {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (nombre_fantasia) VALUES ('PromiseTest') RETURNING id`
  );
  created.deliveryIds.push(rows[0].id);
  return rows[0].id;
}

async function standardServiceId() {
  const { rows } = await pool.query(`SELECT id FROM public.delivery_services WHERE code = 'STANDARD'`);
  return rows[0].id;
}

// SAME_DAY/NEXT_DAY tuvieron su propia rama en Fase 4 (ver más abajo);
// PICKUP_POINT sigue sin ninguna lógica -- es el ejemplo real de "servicio
// del catálogo sin motor de promesa todavía" que este test necesita.
test("computePromise: servicio sin lógica implementada (p.ej. PICKUP_POINT, todavía no construido) devuelve available:false -- TURBO/SAME_DAY/NEXT_DAY tienen su propia rama, ver más abajo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const result = await computePromise(pool, { serviceCode: "PICKUP_POINT", storeId, purchaseAt: new Date() });
  assert.equal(result.available, false);
  assert.match(result.reason, /PICKUP_POINT/);
});

test("computePromise: Store sin store_cutoffs configurado -> available:false, nunca inventa una fecha", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const result = await computePromise(pool, { serviceCode: "STANDARD", storeId, purchaseAt: new Date() });
  assert.equal(result.available, false);
  assert.match(result.reason, /horario de corte/);
});

test("computePromise: compra ANTES del corte de hoy -> promised_date es hoy", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const purchaseAt = new Date("2027-06-16T09:00:00-03:00"); // miércoles
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]); // miércoles=3
  const result = await computePromise(pool, { serviceCode: "STANDARD", storeId, purchaseAt });
  assert.equal(result.available, true);
  assert.equal(result.promised_date, "2027-06-16");
});

test("computePromise: compra EXACTAMENTE en el corte cuenta como después (ends_at exclusivo, mismo criterio que turboRules)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const purchaseAt = new Date("2027-06-16T18:00:00-03:00"); // exactamente el corte
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]);
  const result = await computePromise(pool, { serviceCode: "STANDARD", storeId, purchaseAt });
  // La Store solo colecta miércoles -- al perder el corte de hoy, el
  // próximo miércoles hábil es en 7 días.
  assert.equal(result.available, true);
  assert.equal(result.promised_date, "2027-06-23");
});

test("computePromise: compra DESPUÉS del corte -> salta al próximo día que la Store realmente colecta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const purchaseAt = new Date("2027-06-16T20:00:00-03:00"); // miércoles, después de las 18
  await replaceCutoffs(pool, storeId, [
    { weekday: 3, cutoff_time: "18:00" },
    { weekday: 5, cutoff_time: "18:00" },
  ]); // miércoles y viernes
  const result = await computePromise(pool, { serviceCode: "STANDARD", storeId, purchaseAt });
  assert.equal(result.available, true);
  assert.equal(result.promised_date, "2027-06-18", "viernes siguiente, no miércoles próximo");
});

test("computePromise: 23:59 vs 00:01 -- caen en el mismo día calendario de compra, cada uno resuelto independientemente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "23:58" }]);
  const late = await computePromise(pool, { serviceCode: "STANDARD", storeId, purchaseAt: new Date("2027-06-16T23:59:00-03:00") });
  assert.equal(late.available, true);
  assert.equal(late.promised_date, "2027-06-23", "23:59 ya pasó el corte de 23:58 de hoy");

  const early = await computePromise(pool, { serviceCode: "STANDARD", storeId, purchaseAt: new Date("2027-06-16T00:01:00-03:00") });
  assert.equal(early.available, true);
  assert.equal(early.promised_date, "2027-06-16", "00:01 todavía está antes del corte de 23:58 de ese mismo día");
});

test("computePromise: un feriado en el día que tocaría prometer lo salta al siguiente día operativo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]); // solo miércoles
  const purchaseAt = new Date("2027-06-09T09:00:00-03:00"); // miércoles, antes del corte
  await pool.query(
    `INSERT INTO public.operating_calendar_exceptions (exception_date, is_operating, reason) VALUES ('2027-06-09', FALSE, 'feriado de prueba')`
  );
  try {
    const result = await computePromise(pool, { serviceCode: "STANDARD", storeId, purchaseAt });
    assert.equal(result.available, true);
    assert.equal(result.promised_date, "2027-06-16", "el miércoles 9 es feriado, salta al miércoles siguiente");
  } finally {
    await pool.query(`DELETE FROM public.operating_calendar_exceptions WHERE exception_date = '2027-06-09'`);
  }
});

test("persistPromise + getPersistedPromise: promesa disponible se persiste y se relee idéntica", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliveryTest();
  const serviceId = await standardServiceId();
  const computed = {
    available: true, promised_date: "2027-06-16", promised_window_from: null, promised_window_to: null,
    deadline_at: null, rule_snapshot: { service_code: "STANDARD", weekday: 3, cutoff_time: "18:00", days_ahead: 0 },
  };
  await persistPromise(pool, deliveryId, serviceId, computed);
  const persisted = await getPersistedPromise(pool, deliveryId);
  assert.equal(persisted.available, true);
  assert.equal(persisted.service_code, "STANDARD");
  assert.equal(persisted.promised_date, "2027-06-16");
});

test("persistPromise + getPersistedPromise: promesa no disponible se persiste con fechas NULL, nunca una fecha inventada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliveryTest();
  const serviceId = await standardServiceId();
  const computed = { available: false, reason: "Esta Store no tiene horario de corte configurado" };
  await persistPromise(pool, deliveryId, serviceId, computed);
  const persisted = await getPersistedPromise(pool, deliveryId);
  assert.equal(persisted.available, false);
  assert.equal(persisted.reason, "Esta Store no tiene horario de corte configurado");

  const raw = await pool.query(`SELECT promised_date, promised_window_from, deadline_at FROM public.delivery_promises WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(raw.rows[0].promised_date, null);
  assert.equal(raw.rows[0].promised_window_from, null);
  assert.equal(raw.rows[0].deadline_at, null);
});

test("persistPromise: ON CONFLICT DO NOTHING -- una segunda llamada nunca pisa la promesa ya persistida", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliveryTest();
  const serviceId = await standardServiceId();
  await persistPromise(pool, deliveryId, serviceId, { available: true, promised_date: "2027-06-16", promised_window_from: null, promised_window_to: null, deadline_at: null, rule_snapshot: {} });
  await persistPromise(pool, deliveryId, serviceId, { available: true, promised_date: "2099-01-01", promised_window_from: null, promised_window_to: null, deadline_at: null, rule_snapshot: {} });
  const persisted = await getPersistedPromise(pool, deliveryId);
  assert.equal(persisted.promised_date, "2027-06-16", "la primera promesa persistida queda inmutable");
});

test("getPersistedPromise: un Delivery sin fila (anterior a Fase 1.3) devuelve null", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliveryTest();
  const persisted = await getPersistedPromise(pool, deliveryId);
  assert.equal(persisted, null);
});

// ---------------------------------------------------------------------
// Fase 3.2: promesa de ENTREGA real para TURBO (reutiliza turboRules.
// matchWindow/deadlineFor contra turbo_delivery_windows, nunca una copia).
// ---------------------------------------------------------------------

async function withTurboWindow({ weekday, startsAt, endsAt, deliverBy }, fn) {
  const { rows } = await pool.query(
    `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
     VALUES ($1,$2,$3,$4,TRUE) RETURNING id`,
    [weekday, startsAt, endsAt, deliverBy]
  );
  try {
    await fn();
  } finally {
    await pool.query(`DELETE FROM public.turbo_delivery_windows WHERE id = $1`, [rows[0].id]);
  }
}

test("computePromise TURBO: compra dentro de una ventana activa -> available:true con la ventana y el deadline de esa franja", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // 2027-06-16 es miércoles (weekday=3, mismo criterio 0=domingo que el
  // resto del motor Turbo).
  const purchaseAt = new Date("2027-06-16T11:00:00-03:00");
  await withTurboWindow({ weekday: 3, startsAt: "10:00", endsAt: "14:00", deliverBy: "16:00" }, async () => {
    const result = await computePromise(pool, { serviceCode: "TURBO", storeId: null, purchaseAt });
    assert.equal(result.available, true);
    assert.equal(result.promised_window_from, "10:00");
    assert.equal(result.promised_window_to, "14:00");
    assert.ok(result.deadline_at instanceof Date);
    assert.equal(result.promised_date, "2027-06-16");
  });
});

test("computePromise TURBO: compra fuera de cualquier ventana activa -> available:false, NUNCA usa promise_hours como fallback de disponibilidad", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Verificado contra dispatchTurbo() real (turboDispatchService.js): sin
  // ventana, sin force y sin promesa de ML, el despacho automático
  // responde skipped("OUT_OF_WINDOW") y NUNCA crea un turbo_dispatches --
  // promise_hours ahí es código muerto para ese camino (solo se usa si
  // force:true). Si este motor dijera "disponible" acá, le prometería al
  // integrador un despacho que el motor real jamás va a hacer.
  const purchaseAt = new Date("2027-06-16T23:00:00-03:00"); // ninguna ventana cargada -- matchWindow da null
  const result = await computePromise(pool, { serviceCode: "TURBO", storeId: null, purchaseAt });
  assert.equal(result.available, false);
  assert.match(result.reason, /ventana/);
});

test("computePromise TURBO: no busca una ventana futura (a diferencia de STANDARD) -- limitación real, no un bug", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Hay una ventana activa, pero para OTRO día de la semana -- el motor
  // real tampoco "programa para esa ventana" sin una promesa de ML
  // (scheduledDay), así que este cálculo no debe inventar una.
  const purchaseAt = new Date("2027-06-16T23:00:00-03:00"); // miércoles (weekday=3)
  await withTurboWindow({ weekday: 4, startsAt: "10:00", endsAt: "14:00", deliverBy: "16:00" }, async () => { // jueves
    const result = await computePromise(pool, { serviceCode: "TURBO", storeId: null, purchaseAt });
    assert.equal(result.available, false, "hay una ventana el jueves, pero comprando el miércoles no se debe prometer para 'mañana'");
  });
});

test("toPublicPromiseJson: TURBO llena delivery_commitment (no pickup); STANDARD sigue llenando pickup (no delivery_commitment)", (t) => {
  const turboResult = { available: true, promised_date: "2027-06-16", promised_window_from: "10:00", promised_window_to: "14:00", deadline_at: new Date("2027-06-16T16:00:00-03:00") };
  const turboJson = toPublicPromiseJson("TURBO", turboResult);
  assert.equal(turboJson.pickup, null);
  assert.deepEqual(turboJson.delivery_commitment, { date: "2027-06-16", window_from: "10:00", window_to: "14:00", deadline_at: turboResult.deadline_at });

  const standardResult = { available: true, promised_date: "2027-06-16", promised_window_from: null, promised_window_to: null, deadline_at: null };
  const standardJson = toPublicPromiseJson("STANDARD", standardResult);
  assert.deepEqual(standardJson.pickup, { estimated_date: "2027-06-16" });
  assert.equal(standardJson.delivery_commitment, null);
});
