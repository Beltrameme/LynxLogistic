// Fase 4 ("LYNX — Master Plan: External API 2.0", SAME_DAY / NEXT_DAY).
// Contra Postgres real, mismo arnés que el resto de server/test.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { replaceCutoffs } = require("../current/routes/routeService");
const { computePromise, toPublicPromiseJson } = require("../current/delivery/promiseService");
const { buildOptions, priceForCommitment } = require("../current/delivery/quoteService");

let dbAvailable = true;
const created = { storeIds: [], tariffIds: [] };

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; }
});

test.after(async () => {
  if (!dbAvailable) return;
  if (created.storeIds.length) {
    await pool.query(`DELETE FROM public.delivery_commitment_windows WHERE store_id = ANY($1::int[])`, [created.storeIds]);
    await pool.query(`DELETE FROM public.store_services WHERE store_id = ANY($1::int[])`, [created.storeIds]);
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  }
  if (created.tariffIds.length) {
    await pool.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
    await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
  }
  await pool.end();
});

async function serviceIdFor(code) {
  const { rows } = await pool.query(`SELECT id FROM public.delivery_services WHERE code = $1`, [code]);
  return rows[0].id;
}

async function crearStoreTest({ tariffId = null } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, tarifa_id) VALUES ($1, true, $2) RETURNING id`,
    [`Store Fase4Test ${Date.now()}-${Math.random()}`, tariffId]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

async function crearTarifaConCobertura(postalCode = "1001", tier = "CABA") {
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
     VALUES ($1,'STORE',1000,2000,3000,4000) RETURNING id`,
    [`TEST-FASE4-${Date.now()}-${Math.random()}`]
  );
  const tariffId = rows[0].id;
  created.tariffIds.push(tariffId);
  await pool.query(`INSERT INTO public.postal_codes (code) VALUES ($1) ON CONFLICT DO NOTHING`, [postalCode]);
  await pool.query(
    `INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,$2,$3)`,
    [tariffId, postalCode, tier]
  );
  return tariffId;
}

async function habilitarServicio(storeId, code, { eligibleTiers = null, priceMultiplier = null } = {}) {
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled, eligible_tiers, price_multiplier)
     SELECT $1, id, TRUE, $2, $3 FROM public.delivery_services WHERE code = $4`,
    [storeId, eligibleTiers, priceMultiplier, code]
  );
}

async function setVentana(storeId, code, weekday, deliverBy, { windowFrom = null, active = true } = {}) {
  const serviceId = await serviceIdFor(code);
  await pool.query(
    `INSERT INTO public.delivery_commitment_windows (store_id, service_id, weekday, window_from, deliver_by, active)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (store_id, service_id, weekday) DO UPDATE SET window_from = $4, deliver_by = $5, active = $6`,
    [storeId, serviceId, weekday, windowFrom, deliverBy, active]
  );
}

// 2027-06-16 es miércoles (weekday 3) -- mismo ancla que ya usa
// promiseService.test.js para STANDARD, con el calendario ya validado ahí.
const WED = "2027-06-16";
const THU = "2027-06-17";
const FRI = "2027-06-18";
const SAT = "2027-06-19";
const MON = "2027-06-21";
const TUE = "2027-06-22";

// =========================================================================
// SAME_DAY -- computePromise
// =========================================================================

test("SAME_DAY: compra antes del corte de hoy -> disponible, promised_date es hoy", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "14:00" }]);
  await setVentana(storeId, "SAME_DAY", 3, "20:00");
  const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  assert.equal(result.available, true);
  assert.equal(result.promised_date, WED);
  assert.equal(result.deadline_at.toISOString(), new Date(`${WED}T20:00:00-03:00`).toISOString());
});

test("SAME_DAY: compra exactamente en el cutoff -> NO disponible (mismo criterio exclusivo que STANDARD)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "14:00" }]);
  await setVentana(storeId, "SAME_DAY", 3, "20:00");
  const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T14:00:00-03:00`) });
  assert.equal(result.available, false);
});

test("SAME_DAY: compra después del cutoff -> NO disponible, nunca inventa otra fecha", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "14:00" }]);
  await setVentana(storeId, "SAME_DAY", 3, "20:00");
  await setVentana(storeId, "SAME_DAY", 4, "20:00"); // jueves también tiene ventana -- no debe usarse
  const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T15:00:00-03:00`) });
  assert.equal(result.available, false);
  assert.match(result.reason, /SAME_DAY/);
});

test("SAME_DAY: Store sin store_cutoffs -> NO disponible", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  assert.equal(result.available, false);
  assert.match(result.reason, /horario de corte/);
});

test("SAME_DAY: solo window_seq=1 participa, igual que STANDARD hoy", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  // Pasada 1 (window_seq 1) ya pasó; pasada 2 (window_seq 2) todavía no --
  // SAME_DAY debe comportarse como STANDARD e ignorar la pasada 2.
  await pool.query(
    `INSERT INTO public.store_cutoffs (store_id, weekday, window_seq, cutoff_time, active) VALUES ($1,3,1,'10:00',true),($1,3,2,'18:00',true)`,
    [storeId]
  );
  await setVentana(storeId, "SAME_DAY", 3, "20:00");
  const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T12:00:00-03:00`) });
  assert.equal(result.available, false, "la pasada 2 (18:00) no debe rescatar la solicitud de las 12:00");
});

test("SAME_DAY: Store que no colecta ese día de semana -> NO disponible aunque haya cutoff configurado para otro día", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 2, cutoff_time: "18:00" }]); // solo martes
  await setVentana(storeId, "SAME_DAY", 3, "20:00");
  const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) }); // miércoles
  assert.equal(result.available, false);
});

test("SAME_DAY: feriado hoy -> NO disponible", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]);
  await setVentana(storeId, "SAME_DAY", 3, "20:00");
  await pool.query(`INSERT INTO public.operating_calendar_exceptions (exception_date, is_operating, reason) VALUES ($1, FALSE, 'feriado de prueba')`, [WED]);
  try {
    const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
    assert.equal(result.available, false);
  } finally {
    await pool.query(`DELETE FROM public.operating_calendar_exceptions WHERE exception_date = $1`, [WED]);
  }
});

test("SAME_DAY: sin ventana de entrega configurada para hoy -> NO disponible, aunque el cutoff sí exista", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]);
  const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  assert.equal(result.available, false);
  assert.match(result.reason, /ventana de entrega/);
});

test("SAME_DAY: toPublicPromiseJson arma delivery_commitment (kind=delivery), nunca pickup", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "14:00" }]);
  await setVentana(storeId, "SAME_DAY", 3, "20:00", { windowFrom: "16:00" });
  const computed = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  const json = toPublicPromiseJson("SAME_DAY", computed);
  assert.equal(json.pickup, null);
  assert.ok(json.delivery_commitment);
  assert.equal(json.delivery_commitment.date, WED);
  assert.equal(json.delivery_commitment.window_from, "16:00:00");
});

// =========================================================================
// NEXT_DAY -- computePromise
// =========================================================================

test("NEXT_DAY: día operativo normal -> promete el día siguiente al de aceptación", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("NEXT_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]); // miércoles
  await setVentana(storeId, "NEXT_DAY", 4, "13:00"); // jueves
  const result = await computePromise(pool, { serviceCode: "NEXT_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  assert.equal(result.available, true);
  assert.equal(result.promised_date, THU);
});

test("NEXT_DAY: compra después del cutoff de hoy -> la base pasa a ser el próximo día de corte, NO simplemente +24hs", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("NEXT_DAY");
  // Solo colecta miércoles y lunes -- sin jueves/viernes/sábado/domingo/martes.
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "10:00" }, { weekday: 1, cutoff_time: "10:00" }]);
  await setVentana(storeId, "NEXT_DAY", 2, "13:00"); // martes (día siguiente al lunes de aceptación)
  // Compra el miércoles a las 15:00 -- el corte de hoy (10:00) ya pasó, así
  // que el día de aceptación es el próximo día de corte: el LUNES siguiente,
  // no "jueves" (que sería +1 día calendario desde miércoles).
  const result = await computePromise(pool, { serviceCode: "NEXT_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T15:00:00-03:00`) });
  assert.equal(result.available, true);
  assert.equal(result.promised_date, "2027-06-22", "martes siguiente al lunes 21 de aceptación, no jueves 17");
});

test("NEXT_DAY: viernes de aceptación, Store no colecta fin de semana -> el día siguiente puede saltear el feriado/fin de semana si no hay ventana", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("NEXT_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 5, cutoff_time: "18:00" }]); // viernes
  // Sin ventana para sábado (weekday 6) ni domingo (weekday 0); sí para lunes (weekday 1).
  await setVentana(storeId, "NEXT_DAY", 1, "13:00");
  const result = await computePromise(pool, { serviceCode: "NEXT_DAY", storeId, serviceId, purchaseAt: new Date(`${FRI}T09:00:00-03:00`) });
  assert.equal(result.available, true);
  assert.equal(result.promised_date, MON, "sin ventana sábado/domingo, el motor sigue buscando hasta encontrar lunes");
});

test("NEXT_DAY: feriado el día siguiente -> lo saltea y promete el día después", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("NEXT_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]); // miércoles
  await setVentana(storeId, "NEXT_DAY", 4, "13:00"); // jueves (feriado)
  await setVentana(storeId, "NEXT_DAY", 5, "13:00"); // viernes
  await pool.query(`INSERT INTO public.operating_calendar_exceptions (exception_date, is_operating, reason) VALUES ($1, FALSE, 'feriado de prueba')`, [THU]);
  try {
    const result = await computePromise(pool, { serviceCode: "NEXT_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
    assert.equal(result.available, true);
    assert.equal(result.promised_date, FRI);
  } finally {
    await pool.query(`DELETE FROM public.operating_calendar_exceptions WHERE exception_date = $1`, [THU]);
  }
});

test("NEXT_DAY: dos días no operativos consecutivos -> los saltea a ambos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("NEXT_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]);
  await setVentana(storeId, "NEXT_DAY", 4, "13:00");
  await setVentana(storeId, "NEXT_DAY", 5, "13:00");
  await setVentana(storeId, "NEXT_DAY", 6, "13:00");
  await pool.query(
    `INSERT INTO public.operating_calendar_exceptions (exception_date, is_operating, reason) VALUES ($1, FALSE, 't1'), ($2, FALSE, 't2')`,
    [THU, FRI]
  );
  try {
    const result = await computePromise(pool, { serviceCode: "NEXT_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
    assert.equal(result.available, true);
    assert.equal(result.promised_date, SAT);
  } finally {
    await pool.query(`DELETE FROM public.operating_calendar_exceptions WHERE exception_date = ANY($1::date[])`, [[THU, FRI]]);
  }
});

test("NEXT_DAY: sin ninguna ventana configurada en el horizonte -> NO disponible, no se cuelga ni inventa", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("NEXT_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]);
  const result = await computePromise(pool, { serviceCode: "NEXT_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  assert.equal(result.available, false);
});

test("NEXT_DAY: servicio deshabilitado -- computePromise ignora enabled/dispatch_ready a propósito (eso lo filtra resolveEnabledService/listServiceEligibilityForStore antes de llamar)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Documenta el límite real de responsabilidad: computePromise solo calcula
  // la regla de negocio, nunca decide si el servicio está habilitado -- ese
  // gate vive en serviceCatalog.js, un nivel antes. Este test confirma que
  // sigue devolviendo una promesa calculable aunque no se le haya consultado
  // ningún gate de catálogo (lo cual es correcto: computePromise no sabe ni
  // le importa si la Store tiene el servicio habilitado).
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("NEXT_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "18:00" }]);
  await setVentana(storeId, "NEXT_DAY", 4, "13:00");
  const result = await computePromise(pool, { serviceCode: "NEXT_DAY", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  assert.equal(result.available, true);
});

// Etapa A2 (cierre de Fase 4, auditoría explícita de computeCommitmentPromise):
// cambio de año -- se configuran los 7 días de semana (no se asume cuál cae
// el 31/12) para separar el caso real que se quiere probar (el rollover de
// calendario) de cualquier suposición de día de semana.
test("NEXT_DAY: cambio de año -- 31 de diciembre promete 1 de enero sin ningún caso especial", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("NEXT_DAY");
  await replaceCutoffs(pool, storeId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, cutoff_time: "18:00" })));
  for (let weekday = 0; weekday <= 6; weekday++) await setVentana(storeId, "NEXT_DAY", weekday, "13:00");
  const result = await computePromise(pool, { serviceCode: "NEXT_DAY", storeId, serviceId, purchaseAt: new Date("2027-12-31T09:00:00-03:00") });
  assert.equal(result.available, true);
  assert.equal(result.promised_date, "2028-01-01");
});

test("SAME_DAY: cambio de mes -- compra el último día del mes antes del corte sigue prometiendo ese mismo día", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, cutoff_time: "18:00" })));
  for (let weekday = 0; weekday <= 6; weekday++) await setVentana(storeId, "SAME_DAY", weekday, "20:00");
  const result = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId, purchaseAt: new Date("2027-11-30T09:00:00-03:00") });
  assert.equal(result.available, true);
  assert.equal(result.promised_date, "2027-11-30");
});

// Etapa A2: límite de zona horaria (America/Argentina/Buenos_Aires, UTC-3
// fijo, sin horario de verano) -- mismo caso límite que ya prueba
// promiseService.test.js para STANDARD, replicado acá para SAME_DAY/NEXT_DAY
// porque cada uno resuelve el "día de aceptación" con su propia llamada a
// findAcceptanceDay (duplicada a propósito, ver comentario en promiseService.js).
test("SAME_DAY/NEXT_DAY: 23:59 vs 00:01 -- cada instante resuelve el día de aceptación de forma independiente, en hora de Buenos Aires", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const sameDayId = await serviceIdFor("SAME_DAY");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "23:58" }]);
  await setVentana(storeId, "SAME_DAY", 3, "23:59"); // miércoles
  await setVentana(storeId, "SAME_DAY", 4, "23:59"); // jueves (no debe usarse en el caso "late")

  const late = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId: sameDayId, purchaseAt: new Date("2027-06-16T23:59:00-03:00") });
  assert.equal(late.available, false, "23:59 ya pasó el corte de 23:58 de hoy -- SAME_DAY no debe ofrecer el jueves en su lugar");

  const early = await computePromise(pool, { serviceCode: "SAME_DAY", storeId, serviceId: sameDayId, purchaseAt: new Date("2027-06-16T00:01:00-03:00") });
  assert.equal(early.available, true);
  assert.equal(early.promised_date, WED, "00:01 todavía está antes del corte de 23:58 de ese mismo día");
});

// =========================================================================
// Pricing + cobertura/elegibilidad por tier (priceForCommitment)
// =========================================================================

test("priceForCommitment: sin price_multiplier configurado -> no cubierto (nunca inventa un precio)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001", "CABA");
  const result = await priceForCommitment(pool, { tariffId, postalCode: "1001", lat: null, lng: null, priceMultiplier: null, eligibleTiers: null });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "no_tariff");
});

test("priceForCommitment: CP sin cobertura en la tarifa -> no cubierto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001", "CABA");
  const result = await priceForCommitment(pool, { tariffId, postalCode: "9999", lat: null, lng: null, priceMultiplier: 1.5, eligibleTiers: ["CABA"] });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "no_coverage");
});

test("priceForCommitment: tier fuera de eligible_tiers -> no cubierto, aunque la tarifa cubra ese CP", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("2000", "GBA3");
  const result = await priceForCommitment(pool, { tariffId, postalCode: "2000", lat: null, lng: null, priceMultiplier: 1.5, eligibleTiers: ["CABA", "GBA1"] });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "tier_not_eligible");
});

// Etapa A1 (cierre de Fase 4, 10-nov): a diferencia de STANDARD, acá NULL/
// vacío NUNCA es "sin restricción" -- es "esta Store no configuró qué
// zonas cubre con este servicio todavía", y por lo tanto no elegible. El
// riesgo real que esto corrige: habilitar el servicio (con un
// price_multiplier) sin cargar tiers lo dejaría disponible para toda la
// cobertura de la tarifa (incluido GBA3) sin que nadie lo haya decidido.
test("priceForCommitment: eligible_tiers NULL -> NO cubierto (nunca 'sin restricción' para SAME_DAY/NEXT_DAY)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("2000", "GBA3");
  const result = await priceForCommitment(pool, { tariffId, postalCode: "2000", lat: null, lng: null, priceMultiplier: 1.5, eligibleTiers: null });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "no_eligible_tiers");
});

test("priceForCommitment: eligible_tiers vacío ([]) -> NO cubierto, mismo criterio que NULL", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("2000", "GBA3");
  const result = await priceForCommitment(pool, { tariffId, postalCode: "2000", lat: null, lng: null, priceMultiplier: 1.5, eligibleTiers: [] });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "no_eligible_tiers");
});

test("priceForCommitment: multiplicador aplica sobre el precio YA resuelto por tier -- GBA3 sigue costando más que CABA", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001", "CABA");
  await pool.query(`INSERT INTO public.postal_codes (code) VALUES ('2000') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'2000','GBA3')`, [tariffId]);
  const eligibleTiers = ["CABA", "GBA3"];
  const caba = await priceForCommitment(pool, { tariffId, postalCode: "1001", lat: null, lng: null, priceMultiplier: 2, eligibleTiers });
  const gba3 = await priceForCommitment(pool, { tariffId, postalCode: "2000", lat: null, lng: null, priceMultiplier: 2, eligibleTiers });
  assert.equal(caba.price, 2000);
  assert.equal(gba3.price, 8000);
  assert.ok(gba3.price > caba.price);
});

// =========================================================================
// buildOptions (delivery-options) -- integración completa
// =========================================================================

// dispatch_ready es GLOBAL (engineering-readiness, no por Store) y sigue
// FALSE a propósito durante todo este desarrollo (ver §11 del diseño de
// Fase 4: "no activar globalmente... durante el desarrollo"). Mismo patrón
// ya usado para probar TURBO antes de su cierre (storeExternalApi.test.js,
// "dispatch_ready se restaura a su valor REAL previo"): se levanta
// transitoriamente SOLO para probar que el motor de punta a punta funciona,
// y se restaura siempre, incluso si el test falla.
async function conDispatchReadyTemporal(codes, fn) {
  const prev = await pool.query(`SELECT code, dispatch_ready FROM public.delivery_services WHERE code = ANY($1::text[])`, [codes]);
  await pool.query(`UPDATE public.delivery_services SET dispatch_ready = TRUE WHERE code = ANY($1::text[])`, [codes]);
  try {
    await fn();
  } finally {
    for (const row of prev.rows) {
      await pool.query(`UPDATE public.delivery_services SET dispatch_ready = $2 WHERE code = $1`, [row.code, row.dispatch_ready]);
    }
  }
}

test("buildOptions: SAME_DAY elegible devuelve price/promise/quote_id reales; NEXT_DAY no configurado aparece inelegible con motivo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001", "CABA");
  const storeId = await crearStoreTest({ tariffId });
  await habilitarServicio(storeId, "SAME_DAY", { priceMultiplier: 1.5, eligibleTiers: ["CABA"] });
  await habilitarServicio(storeId, "NEXT_DAY", { priceMultiplier: 1.2, eligibleTiers: ["CABA"] });
  // buildOptions siempre usa el "ahora" real (new Date()), no una fecha fija
  // -- se configura corte/ventana para LOS 7 días de la semana, al límite
  // del día, así el test es válido sin importar qué día real se ejecute.
  await replaceCutoffs(pool, storeId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, cutoff_time: "23:59" })));
  for (let weekday = 0; weekday <= 6; weekday++) await setVentana(storeId, "SAME_DAY", weekday, "23:59");
  // Sin ventana para NEXT_DAY -> debe quedar inelegible, no explotar.

  await conDispatchReadyTemporal(["SAME_DAY", "NEXT_DAY"], async () => {
    const result = await buildOptions(pool, { storeId, postalCode: "1001", serviceCodes: ["SAME_DAY", "NEXT_DAY"] });
    const sameDay = result.options.find((o) => o.service_code === "SAME_DAY");
    const nextDay = result.options.find((o) => o.service_code === "NEXT_DAY");

    assert.equal(sameDay.eligible, true);
    assert.equal(sameDay.price, 1000 * 1.5);
    assert.ok(sameDay.quote_id);
    assert.ok(sameDay.promise.delivery_commitment);

    assert.equal(nextDay.eligible, false);
    assert.ok(nextDay.reason);
  });
});

// Etapa A1: el riesgo real que motivó la corrección -- habilitar el
// servicio (price_multiplier configurado) SIN cargar eligible_tiers no
// debe dejarlo disponible para toda la cobertura de la tarifa de la Store.
test("buildOptions: SAME_DAY habilitado (price_multiplier) pero SIN eligible_tiers configurado -> inelegible, nunca cobertura ilimitada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001", "CABA");
  const storeId = await crearStoreTest({ tariffId });
  await habilitarServicio(storeId, "SAME_DAY", { priceMultiplier: 1.5 }); // sin eligibleTiers a propósito
  await replaceCutoffs(pool, storeId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, cutoff_time: "23:59" })));
  for (let weekday = 0; weekday <= 6; weekday++) await setVentana(storeId, "SAME_DAY", weekday, "23:59");

  await conDispatchReadyTemporal(["SAME_DAY"], async () => {
    const result = await buildOptions(pool, { storeId, postalCode: "1001", serviceCodes: ["SAME_DAY"] });
    const sameDay = result.options.find((o) => o.service_code === "SAME_DAY");
    assert.equal(sameDay.eligible, false);
    assert.match(sameDay.reason, /zonas de cobertura/);
  });
});

// Etapa A3 (cierre de Fase 4): confirma la jerarquía real de gates --
// dispatch_ready (global) es necesario pero nunca suficiente. Una Store sin
// NINGUNA fila en store_services para SAME_DAY (ni siquiera enabled=FALSE)
// sigue sin poder cotizarlo ni crearlo, aunque el gate global esté TRUE.
test("buildOptions: levantar dispatch_ready global NO activa SAME_DAY para una Store sin configuración propia", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001", "CABA");
  const storeId = await crearStoreTest({ tariffId });
  // Deliberadamente SIN habilitarServicio() -- cero filas en store_services
  // para SAME_DAY en esta Store.
  await conDispatchReadyTemporal(["SAME_DAY"], async () => {
    const result = await buildOptions(pool, { storeId, postalCode: "1001", serviceCodes: ["SAME_DAY"] });
    const sameDay = result.options.find((o) => o.service_code === "SAME_DAY");
    assert.equal(sameDay.eligible, false);
    assert.match(sameDay.reason, /no está habilitado/);
  });
});

test("buildOptions: SAME_DAY/NEXT_DAY no aparecen por default sin service_codes explícito (dispatch_ready sigue FALSE)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001", "CABA");
  const storeId = await crearStoreTest({ tariffId });
  await habilitarServicio(storeId, "SAME_DAY", { priceMultiplier: 1.5 });
  const result = await buildOptions(pool, { storeId, postalCode: "1001" });
  assert.equal(result.options.find((o) => o.service_code === "SAME_DAY"), undefined, "dispatch_ready=FALSE: no se anuncia sin pedirlo explícitamente");
});
