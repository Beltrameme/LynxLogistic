// Fase 2 ("LYNX — Master Plan: External API 2.0", Delivery Options +
// Cotización). Contra Postgres real, mismo arnés que el resto de
// server/test.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

require("dotenv").config();
const { pool } = require("../config/database");
const { replaceCutoffs } = require("../current/routes/routeService");
const { QuoteError, buildOptions, consumeQuote, priceForTurbo } = require("../current/delivery/quoteService");

let dbAvailable = true;
const created = { storeIds: [], tariffIds: [], deliveryIds: [] };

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
  if (created.tariffIds.length) {
    await pool.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
    await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
  }
  await pool.end();
});

async function crearTarifaConCobertura(postalCode = "1001") {
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
     VALUES ($1,'STORE',3200,4200,5200,6200) RETURNING id`,
    [`TEST-QUOTE-${Date.now()}-${Math.random()}`]
  );
  const tariffId = rows[0].id;
  created.tariffIds.push(tariffId);
  await pool.query(
    `INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,$2,'CABA')`,
    [tariffId, postalCode]
  );
  return tariffId;
}

async function crearStore({ tariffId, standardEnabled = true } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, tarifa_id) VALUES ($1, true, $2) RETURNING id`,
    [`Store QuoteTest ${Date.now()}-${Math.random()}`, tariffId ?? null]
  );
  const storeId = rows[0].id;
  created.storeIds.push(storeId);
  if (standardEnabled) {
    await pool.query(
      `INSERT INTO public.store_services (store_id, service_id, enabled)
       SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'STANDARD'`,
      [storeId]
    );
  }
  return storeId;
}

async function crearDeliveryTest() {
  const { rows } = await pool.query(`INSERT INTO public.deliveries (nombre_fantasia) VALUES ('QuoteTest') RETURNING id`);
  created.deliveryIds.push(rows[0].id);
  return rows[0].id;
}

async function standardServiceId() {
  const { rows } = await pool.query(`SELECT id FROM public.delivery_services WHERE code = 'STANDARD'`);
  return rows[0].id;
}

// ---------------------------------------------------------------------
// buildOptions
// ---------------------------------------------------------------------

test("buildOptions: STANDARD elegible devuelve price/promise/quote_id reales", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const result = await buildOptions(pool, { storeId, postalCode: "1001" });
  const standard = result.options.find((o) => o.service_code === "STANDARD");
  assert.ok(standard);
  assert.equal(standard.eligible, true);
  assert.equal(standard.price, 3200);
  assert.equal(standard.currency, "ARS");
  assert.ok(standard.quote_id);
  assert.ok(standard.quote_expires_at);
  assert.equal(standard.promise.delivery_commitment, null);
});

test("buildOptions: sin service_codes, solo lista servicios dispatch_ready (no aparece ningún servicio futuro)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // TURBO quedó dispatch_ready=TRUE desde el cierre de Fase 3 -- por eso
  // ahora SÍ aparece por default (correcto: el gate de catálogo ya no lo
  // bloquea; que esta Store no lo tenga habilitado es un chequeo
  // DISTINTO, evaluado por servicio, no en este filtro). SAME_DAY sigue
  // siendo el ejemplo real de "catálogo sembrado, todavía no listo".
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const result = await buildOptions(pool, { storeId, postalCode: "1001" });
  assert.deepEqual(result.options.map((o) => o.service_code).sort(), ["STANDARD", "TURBO"]);
  const turbo = result.options.find((o) => o.service_code === "TURBO");
  assert.equal(turbo.eligible, false, "dispatch_ready=true no implica elegible -- esta Store nunca habilitó TURBO");
  assert.match(turbo.reason, /habilitado para esta tienda/);
});

test("buildOptions: service_codes explícito SÍ puede preguntar por un servicio futuro -- responde 'todavía no está disponible' en vez de omitirlo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const result = await buildOptions(pool, { storeId, postalCode: "1001", serviceCodes: ["STANDARD", "SAME_DAY"] });
  const sameDay = result.options.find((o) => o.service_code === "SAME_DAY");
  assert.ok(sameDay);
  assert.equal(sameDay.eligible, false);
  assert.match(sameDay.reason, /no está disponible/);
});

test("buildOptions: CP sin cobertura -> eligible:false con el motivo correcto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001"); // solo cubre 1001
  const storeId = await crearStore({ tariffId });
  const result = await buildOptions(pool, { storeId, postalCode: "9999" });
  const standard = result.options.find((o) => o.service_code === "STANDARD");
  assert.equal(standard.eligible, false);
  assert.match(standard.reason, /cobertura/);
});

test("buildOptions: Store sin STANDARD habilitado -> reason distingue 'no habilitado' de 'sin cobertura'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId, standardEnabled: false });
  const result = await buildOptions(pool, { storeId, postalCode: "1001" });
  const standard = result.options.find((o) => o.service_code === "STANDARD");
  assert.equal(standard.eligible, false);
  assert.match(standard.reason, /habilitado para esta tienda/);
});

test("buildOptions: Store sin tarifa asignada -> reason específico, nunca llega a calcular promesa", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStore({ tariffId: null });
  const result = await buildOptions(pool, { storeId, postalCode: "1001" });
  const standard = result.options.find((o) => o.service_code === "STANDARD");
  assert.equal(standard.eligible, false);
  assert.match(standard.reason, /tarifa asignada/);
});

test("buildOptions: código postal inválido tira QuoteError 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStore({});
  await assert.rejects(
    () => buildOptions(pool, { storeId, postalCode: "no-es-un-cp" }),
    (err) => err instanceof QuoteError && err.statusCode === 400
  );
});

// ---------------------------------------------------------------------
// consumeQuote
// ---------------------------------------------------------------------

async function cotizarUnaOpcion({ storeId, postalCode = "1001", lat = null, lng = null }) {
  const result = await buildOptions(pool, { storeId, postalCode, lat, lng });
  return result.options.find((o) => o.service_code === "STANDARD" && o.eligible);
}

test("consumeQuote: cotización válida se consume, devuelve el snapshot persistido, y marca consumed_at", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const serviceId = await standardServiceId();
  const option = await cotizarUnaOpcion({ storeId });

  const row = await consumeQuote(pool, option.quote_id, { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null });
  assert.equal(Number(row.price), 3200);

  const after = await pool.query(`SELECT consumed_at FROM public.delivery_quotes WHERE id = $1`, [option.quote_id]);
  assert.ok(after.rows[0].consumed_at, "consumed_at debe quedar seteado");
});

test("consumeQuote: quote_id inexistente -> QuoteError 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStore({});
  const serviceId = await standardServiceId();
  await assert.rejects(
    () => consumeQuote(pool, crypto.randomUUID(), { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null }),
    (err) => err instanceof QuoteError && err.statusCode === 404
  );
});

test("consumeQuote: quote_id ya usado -> QuoteError 409, re-pedido con el mismo sigue 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const serviceId = await standardServiceId();
  const option = await cotizarUnaOpcion({ storeId });

  await consumeQuote(pool, option.quote_id, { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null });
  await assert.rejects(
    () => consumeQuote(pool, option.quote_id, { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null }),
    (err) => err instanceof QuoteError && err.statusCode === 409
  );
  // Un tercer intento sigue dando el mismo 409 -- nunca "a la segunda sí".
  await assert.rejects(
    () => consumeQuote(pool, option.quote_id, { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null }),
    (err) => err instanceof QuoteError && err.statusCode === 409
  );
});

test("consumeQuote: quote_id vencido -> QuoteError 410, nunca se consume en silencio con otro precio", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const serviceId = await standardServiceId();
  const option = await cotizarUnaOpcion({ storeId });
  await pool.query(`UPDATE public.delivery_quotes SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [option.quote_id]);

  await assert.rejects(
    () => consumeQuote(pool, option.quote_id, { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null }),
    (err) => err instanceof QuoteError && err.statusCode === 410
  );
});

test("consumeQuote: código postal distinto al cotizado -> QuoteError 422 (no se puede reusar una cotización para otro destino)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1704','GBA1')`, [tariffId]);
  const storeId = await crearStore({ tariffId });
  const serviceId = await standardServiceId();
  const option = await cotizarUnaOpcion({ storeId, postalCode: "1001" });

  await assert.rejects(
    () => consumeQuote(pool, option.quote_id, { storeId, serviceId, postalCodeNorm: "1704", lat: null, lng: null }),
    (err) => err instanceof QuoteError && err.statusCode === 422
  );
});

test("consumeQuote: mismo código postal pero coordenadas distintas de las cotizadas -> QuoteError 422 (ajuste 1 del usuario)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const serviceId = await standardServiceId();
  // Cotizada SIN coordenadas (null, null).
  const option = await cotizarUnaOpcion({ storeId, postalCode: "1001" });

  await assert.rejects(
    () => consumeQuote(pool, option.quote_id, { storeId, serviceId, postalCodeNorm: "1001", lat: -34.6, lng: -58.5 }),
    (err) => err instanceof QuoteError && err.statusCode === 422,
    "cambiar de 'sin coordenadas' a 'con coordenadas' en el alta no puede reusar una cotización que nunca las consideró"
  );
});

test("consumeQuote: service_id distinto al cotizado -> QuoteError 422", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const option = await cotizarUnaOpcion({ storeId });
  const otroServicio = await pool.query(
    `INSERT INTO public.delivery_services (code, name, dispatch_ready) VALUES ('TEST_OTHER_SERVICE', 'Test', TRUE) RETURNING id`
  );
  t.after(async () => { await pool.query(`DELETE FROM public.delivery_services WHERE id = $1`, [otroServicio.rows[0].id]); });

  await assert.rejects(
    () => consumeQuote(pool, option.quote_id, { storeId, serviceId: otroServicio.rows[0].id, postalCodeNorm: "1001", lat: null, lng: null }),
    (err) => err instanceof QuoteError && err.statusCode === 422
  );
});

test("consumeQuote: dos consumos concurrentes del MISMO quote_id -- uno gana, el otro ve 409, nunca los dos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStore({ tariffId });
  const serviceId = await standardServiceId();
  const option = await cotizarUnaOpcion({ storeId });

  const attempt = () => consumeQuote(pool, option.quote_id, { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null }).then(
    () => "ok",
    (err) => (err instanceof QuoteError ? `error:${err.statusCode}` : "unexpected")
  );
  const [a, b] = await Promise.all([attempt(), attempt()]);
  const results = [a, b].sort();
  assert.deepEqual(results, ["error:409", "ok"], "exactamente uno de los dos debe ganar");
});

// ---------------------------------------------------------------------
// Fase 3.1: priceForTurbo -- precio plano (tariffs.price_turbo) + radio de
// 8km en línea recta (turbo_config.radius_km), nunca por código postal.
// ---------------------------------------------------------------------

async function crearTarifaConPriceTurbo(priceTurbo = 2500) {
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo)
     VALUES ($1,'STORE',3200,4200,5200,6200,$2) RETURNING id`,
    [`TEST-TURBO-${Date.now()}-${Math.random()}`, priceTurbo]
  );
  created.tariffIds.push(rows[0].id);
  return rows[0].id;
}

// Obelisco. 0.01° de latitud ≈ 1.11km -- offsets elegidos para quedar
// claramente dentro/fuera del radio default de 8km sin depender de un
// cálculo exacto de haversine en el propio test.
const STORE_LAT = -34.6037;
const STORE_LNG = -58.3816;
const NEAR_LAT = STORE_LAT - 0.03; // ~3.3km
const FAR_LAT = STORE_LAT - 0.15; // ~16.6km

// Captura el valor REAL de dispatch_ready antes de levantarlo y lo
// restaura a ESE valor (no a FALSE a fuego) -- desde el cierre de Fase 3
// (3.5) el valor real pasó a ser TRUE en esta base de desarrollo; un
// `UPDATE ... = FALSE` hardcodeado en el teardown lo pisaría mal para
// cualquier test que corra después.
async function conTurboDispatchReady(fn) {
  const prev = await pool.query(`SELECT dispatch_ready FROM public.delivery_services WHERE code = 'TURBO'`);
  await pool.query(`UPDATE public.delivery_services SET dispatch_ready = TRUE WHERE code = 'TURBO'`);
  try {
    await fn();
  } finally {
    await pool.query(`UPDATE public.delivery_services SET dispatch_ready = $1 WHERE code = 'TURBO'`, [prev.rows[0].dispatch_ready]);
  }
}

test("priceForTurbo: destino dentro de los 8km -> covered con el precio plano de price_turbo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, { tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: NEAR_LAT, lng: STORE_LNG });
  assert.equal(result.covered, true);
  assert.equal(result.price, 2500);
  assert.equal(result.currency, "ARS");
  assert.equal(result.tier, null, "Turbo no tiene tier -- no es un precio por zona/CP");
  assert.ok(result.distance_km < 8);
});

test("priceForTurbo: destino fuera de los 8km -> not covered, sin importar que la tarifa tenga price_turbo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, { tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: FAR_LAT, lng: STORE_LNG });
  assert.equal(result.covered, false);
});

test("priceForTurbo: tarifa sin price_turbo configurado -> not covered, nunca un precio inventado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001"); // sin price_turbo
  const result = await priceForTurbo(pool, { tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: NEAR_LAT, lng: STORE_LNG });
  assert.equal(result.covered, false);
});

test("priceForTurbo: Store sin geocodificar (sin latitude/longitude) -> not covered, nunca asume una distancia", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, { tariffId, storeLat: null, storeLng: null, lat: NEAR_LAT, lng: STORE_LNG });
  assert.equal(result.covered, false);
});

test("priceForTurbo: destino sin coordenadas -> not covered (la cobertura Turbo ES la distancia, no hay un CP alternativo)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, { tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: null, lng: null });
  assert.equal(result.covered, false);
});

test("buildOptions: TURBO con service_codes explícito y Store fuera de radio -> eligible:false con el motivo de radio, no el de CP", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboDispatchReady(async () => {
    const tariffId = await crearTarifaConPriceTurbo(2500);
    const storeId = await crearStore({ tariffId });
    await pool.query(`UPDATE public.store_data SET latitude = $2, longitude = $3 WHERE id = $1`, [storeId, STORE_LAT, STORE_LNG]);
    await pool.query(
      `INSERT INTO public.store_services (store_id, service_id, enabled) SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'TURBO'`,
      [storeId]
    );
    const result = await buildOptions(pool, {
      storeId, postalCode: "1001", lat: FAR_LAT, lng: STORE_LNG, serviceCodes: ["TURBO"],
    });
    const turbo = result.options.find((o) => o.service_code === "TURBO");
    assert.ok(turbo);
    assert.equal(turbo.eligible, false);
    assert.match(turbo.reason, /radio/);
  });
});

test("buildOptions: TURBO no habilitado para la Store -> eligible:false con el motivo de habilitación, no el de radio/CP", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboDispatchReady(async () => {
    const tariffId = await crearTarifaConPriceTurbo(2500);
    const storeId = await crearStore({ tariffId }); // sin habilitar TURBO en store_services
    await pool.query(`UPDATE public.store_data SET latitude = $2, longitude = $3 WHERE id = $1`, [storeId, STORE_LAT, STORE_LNG]);

    const result = await buildOptions(pool, { storeId, postalCode: "1001", lat: NEAR_LAT, lng: STORE_LNG, serviceCodes: ["TURBO"] });
    const turbo = result.options.find((o) => o.service_code === "TURBO");
    assert.ok(turbo);
    assert.equal(turbo.eligible, false);
    assert.match(turbo.reason, /habilitado para esta tienda/);
  });
});

test("consumeQuote: una cotización TURBO vencida también da 410 -- mismo mecanismo de Fase 2, sin código nuevo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboDispatchReady(async () => {
    // requires_promise=true de TURBO exige una ventana activa para "ahora"
    // -- se cubre el día de hoy entero para no depender de a qué hora
    // corre el test (ver computeTurboPromise, Fase 3.4: sin ventana = not
    // available).
    const win = await pool.query(
      `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
       SELECT EXTRACT(DOW FROM NOW())::int, '00:00', '23:59', '23:59', TRUE RETURNING id`
    );
    try {
      const tariffId = await crearTarifaConPriceTurbo(2500);
      const storeId = await crearStore({ tariffId });
      await pool.query(`UPDATE public.store_data SET latitude = $2, longitude = $3 WHERE id = $1`, [storeId, STORE_LAT, STORE_LNG]);
      await pool.query(
        `INSERT INTO public.store_services (store_id, service_id, enabled) SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'TURBO'`,
        [storeId]
      );
      const serviceRow = await pool.query(`SELECT id FROM public.delivery_services WHERE code = 'TURBO'`);
      const serviceId = serviceRow.rows[0].id;

      const result = await buildOptions(pool, { storeId, postalCode: "1001", lat: NEAR_LAT, lng: STORE_LNG, serviceCodes: ["TURBO"] });
      const turbo = result.options.find((o) => o.service_code === "TURBO" && o.eligible);
      assert.ok(turbo, "precondición: debe haber cotizado TURBO elegible dentro del radio");

      await pool.query(`UPDATE public.delivery_quotes SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [turbo.quote_id]);
      await assert.rejects(
        () => consumeQuote(pool, turbo.quote_id, { storeId, serviceId, postalCodeNorm: "1001", lat: NEAR_LAT, lng: STORE_LNG }),
        (err) => err instanceof QuoteError && err.statusCode === 410
      );
    } finally {
      await pool.query(`DELETE FROM public.turbo_delivery_windows WHERE id = $1`, [win.rows[0].id]);
    }
  });
});
