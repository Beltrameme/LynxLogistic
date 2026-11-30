// Fase 8 ("LYNX — Master Plan: External API 2.0", unificación comercial
// confirmada por el usuario, 2026-11-16):
//   A. Entrega Rápida: STANDARD es el único service_code seleccionable --
//      SAME_DAY/NEXT_DAY pasan a ser un resultado automático de la misma
//      promesa (computePromise), nunca algo que el integrador eliga, con
//      el mismo precio en los dos casos (siempre priceFor(), nunca
//      priceForCommitment() para este camino).
//   B. TURBO: radio propio por Store, siempre por debajo del techo global
//      que ya usa el despacho real (turbo_config.radius_km) -- las
//      franjas siguen siendo 100% globales, sin cambios.
//   C. Vencimiento de una cotización TURBO cuya ventana cerró antes de
//      confirmarse.
// Contra Postgres real, mismo arnés que el resto de server/test.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { replaceCutoffs } = require("../current/routes/routeService");
const { computePromise, toPublicPromiseJson } = require("../current/delivery/promiseService");
const { QuoteError, buildOptions, priceForTurbo, consumeQuote, effectiveTurboRadiusKm } = require("../current/delivery/quoteService");
const { verifyToken } = require("../auth/middleware");
const storeRoutes = require("../current/seller/store");

let dbAvailable = true;
let server, baseUrl;
const created = { storeIds: [], tariffIds: [] };

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }
  const app = express();
  app.use(express.json());
  app.use("/v2/stores", verifyToken, storeRoutes);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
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

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}

async function withAdminDbAccess(fn) {
  const username = `test-fase8-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access) VALUES ($1, true)`, [userId]);
  try {
    return await fn(userId);
  } finally {
    await pool.query(`DELETE FROM public.admin_data WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
}

async function serviceIdFor(code) {
  const { rows } = await pool.query(`SELECT id FROM public.delivery_services WHERE code = $1`, [code]);
  return rows[0].id;
}

async function crearStoreTest({ tariffId = null, lat = null, lng = null } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, tarifa_id, latitude, longitude) VALUES ($1, true, $2, $3, $4) RETURNING id`,
    [`Store Fase8Test ${Date.now()}-${Math.random()}`, tariffId, lat, lng]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

async function crearTarifaConCobertura(postalCode = "1001", tier = "CABA") {
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
     VALUES ($1,'STORE',1000,2000,3000,4000) RETURNING id`,
    [`TEST-FASE8-${Date.now()}-${Math.random()}`]
  );
  const tariffId = rows[0].id;
  created.tariffIds.push(tariffId);
  await pool.query(`INSERT INTO public.postal_codes (code) VALUES ($1) ON CONFLICT DO NOTHING`, [postalCode]);
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,$2,$3)`, [tariffId, postalCode, tier]);
  return tariffId;
}

async function crearTarifaConPriceTurbo(priceTurbo = 2500) {
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo)
     VALUES ($1,'STORE',3200,4200,5200,6200,$2) RETURNING id`,
    // tariffs.name es VARCHAR(50) -- Math.random() sin acotar serializa un
    // float de largo variable (hasta ~18 caracteres) y, combinado con el
    // prefijo + Date.now(), excede el límite de forma intermitente (bug de
    // fixture preexistente, encontrado al investigar una falla
    // intermitente de la suite -- Math.floor(...*1e4) acota a 4 dígitos,
    // mismo patrón ya usado por el helper equivalente en storeExternalApi.test.js).
    [`TEST-FASE8-TURBO-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, priceTurbo]
  );
  created.tariffIds.push(rows[0].id);
  return rows[0].id;
}

async function habilitarTurbo(storeId, { radiusKm = null } = {}) {
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled, turbo_radius_km)
     SELECT $1, id, TRUE, $2 FROM public.delivery_services WHERE code = 'TURBO'`,
    [storeId, radiusKm]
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

// consumeQuote asume (ver su comentario interno) que el UPDATE que hace
// vive DENTRO de la transacción del caller -- en producción, external.js
// siempre hace BEGIN antes de llamarlo y ROLLBACK si tira (así el "no se
// consumió" es real). Llamarlo directo con `pool` (sin BEGIN/ROLLBACK
// propios) auto-commitea ese UPDATE igual, aunque después tire -- mismo
// patrón que el alta real, para que el test pruebe lo mismo que corre en
// producción, no una variante sin transacción.
async function consumeQuoteEnTransaccionPropia(args) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const row = await consumeQuote(client, args.quoteId, args.opts);
    await client.query("COMMIT");
    return row;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// 2027-06-16 es miércoles (weekday 3) -- mismo ancla que sameDayNextDay.test.js.
const WED = "2027-06-16";
const THU = "2027-06-17";
const FRI = "2027-06-18";

// Obelisco, mismos offsets que quoteService.test.js.
const STORE_LAT = -34.6037;
const STORE_LNG = -58.3816;
const NEAR_LAT = STORE_LAT - 0.03; // ~3.3km
const MID_LAT = STORE_LAT - 0.06; // ~6.7km

async function conTurboDispatchReady(fn) {
  const prev = await pool.query(`SELECT dispatch_ready FROM public.delivery_services WHERE code = 'TURBO'`);
  await pool.query(`UPDATE public.delivery_services SET dispatch_ready = TRUE WHERE code = 'TURBO'`);
  try { await fn(); } finally {
    await pool.query(`UPDATE public.delivery_services SET dispatch_ready = $1 WHERE code = 'TURBO'`, [prev.rows[0].dispatch_ready]);
  }
}

// =========================================================================
// A. Entrega Rápida unificada -- STANDARD resuelve SAME_DAY/NEXT_DAY solo
// =========================================================================

test("Fase 8 / STANDARD: compra antes del corte con ventana SAME_DAY configurada -> outcome SAME_DAY, kind delivery", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("STANDARD");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "14:00" }]);
  await setVentana(storeId, "STANDARD", 3, "20:00");
  const result = await computePromise(pool, { serviceCode: "STANDARD", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  assert.equal(result.available, true);
  assert.equal(result.outcome, "SAME_DAY");
  assert.equal(result.kind, "delivery");
  assert.equal(result.promised_date, WED);

  const json = toPublicPromiseJson("STANDARD", result);
  assert.equal(json.service_code, "STANDARD", "el service_code nunca cambia a SAME_DAY -- es el resultado, no el servicio");
  assert.equal(json.outcome, "SAME_DAY");
  assert.ok(json.delivery_commitment, "SAME_DAY automático llena delivery_commitment, no pickup");
  assert.equal(json.pickup, null);
});

test("Fase 8 / STANDARD: compra después del corte, sin ventana SAME_DAY pero con ventana NEXT_DAY -> outcome NEXT_DAY", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("STANDARD");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "14:00" }, { weekday: 4, cutoff_time: "14:00" }]);
  // El corte del miércoles ya pasó -> el día de aceptación rueda al jueves
  // (mismo cálculo de siempre, findAcceptanceDay). NEXT_DAY entrega el
  // próximo día OPERATIVO *después* del día de aceptación (viernes), misma
  // semántica ya validada por sameDayNextDay.test.js -- no el jueves mismo.
  await setVentana(storeId, "STANDARD", 5, "20:00"); // viernes (día después del jueves de aceptación)
  const result = await computePromise(pool, { serviceCode: "STANDARD", storeId, serviceId, purchaseAt: new Date(`${WED}T15:00:00-03:00`) });
  assert.equal(result.available, true);
  assert.equal(result.outcome, "NEXT_DAY");
  assert.equal(result.promised_date, FRI);
});

test("Fase 8 / STANDARD: sin NINGUNA delivery_commitment_window configurada -> cae al retiro estimado histórico, sin outcome", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreTest();
  const serviceId = await serviceIdFor("STANDARD");
  await replaceCutoffs(pool, storeId, [{ weekday: 3, cutoff_time: "14:00" }]);
  // Nunca se llama setVentana() -- Store típica, sin ninguna configuración
  // de entrega comprometida (el caso de compatibilidad real: todas las
  // Stores existentes hoy).
  const result = await computePromise(pool, { serviceCode: "STANDARD", storeId, serviceId, purchaseAt: new Date(`${WED}T09:00:00-03:00`) });
  assert.equal(result.available, true);
  assert.equal(result.outcome, undefined, "sin outcome -- es el camino histórico de pickup, idéntico a antes de Fase 8");
  assert.equal(result.promised_date, WED);

  const json = toPublicPromiseJson("STANDARD", result);
  assert.ok(json.pickup, "sin comprometida configurada, sigue siendo una promesa de RETIRO -- compatibilidad total");
  assert.equal(json.delivery_commitment, null);
  assert.equal(json.outcome, null);
});

test("Fase 8 / STANDARD: el precio es siempre el de la tarifa por tier -- un price_multiplier dejado en store_services (de una habilitación vieja) no lo toca", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStoreTest({ tariffId });
  // A propósito, un price_multiplier distinto de 1 en la MISMA fila de
  // STANDARD -- si evaluateOption() alguna vez volviera a leer esta
  // columna para STANDARD (regresión real posible), este test lo
  // detectaría de inmediato.
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled, price_multiplier)
     SELECT $1, id, TRUE, 2.5 FROM public.delivery_services WHERE code = 'STANDARD'`,
    [storeId]
  );

  const result = await buildOptions(pool, { storeId, postalCode: "1001" });
  const standard = result.options.find((o) => o.service_code === "STANDARD");
  assert.ok(standard.eligible);
  assert.equal(standard.price, 1000, "precio de tarifa por tier (CABA) sin ningún multiplicador -- nunca 2500 (1000*2.5)");
});

test("Fase 8 / SAME_DAY y NEXT_DAY siguen sin poder seleccionarse directamente -- dispatch_ready sigue FALSE", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { rows } = await pool.query(`SELECT code, dispatch_ready FROM public.delivery_services WHERE code IN ('SAME_DAY','NEXT_DAY')`);
  for (const row of rows) {
    assert.equal(row.dispatch_ready, false, `${row.code} debe seguir sin poder pedirse directamente -- es un resultado, no un servicio`);
  }
});

// =========================================================================
// B. TURBO -- radio propio por Store, nunca por encima del techo global
// =========================================================================

test("Fase 8 / effectiveTurboRadiusKm: Store sin radio propio -> usa el techo global tal cual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const cfg = { radius_km: 8 };
  assert.equal(effectiveTurboRadiusKm(cfg, null), 8);
});

test("Fase 8 / effectiveTurboRadiusKm: radio propio MENOR al global -> se respeta el propio (más restrictivo)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const cfg = { radius_km: 8 };
  assert.equal(effectiveTurboRadiusKm(cfg, 3), 3);
});

test("Fase 8 / effectiveTurboRadiusKm: radio propio MAYOR al global -> nunca supera el techo (se ignora el exceso)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const cfg = { radius_km: 5 };
  assert.equal(effectiveTurboRadiusKm(cfg, 8), 5, "una Store jamás puede quedar habilitada por encima de lo que el despacho real aceptaría");
});

test("Fase 8 / priceForTurbo: con radio propio de 3km, un destino a ~6.7km queda FUERA aunque el techo global sea 8km", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, {
    tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: MID_LAT, lng: STORE_LNG, storeRadiusKm: 3,
  });
  assert.equal(result.covered, false);
  assert.equal(result.radius_km, 3);
});

test("Fase 8 / priceForTurbo: el mismo destino a ~6.7km SÍ cubre si la Store no restringió su radio (usa el techo global tal cual)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const cfg = await pool.query(`SELECT radius_km FROM public.turbo_config WHERE id = 1`);
  const techoGlobal = Number(cfg.rows[0]?.radius_km ?? 8);
  if (techoGlobal < 7) return t.skip(`techo global (${techoGlobal}km) menor al destino de prueba (~6.7km) en esta base -- no aplica`);
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, {
    tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: MID_LAT, lng: STORE_LNG, storeRadiusKm: null,
  });
  assert.equal(result.covered, true);
  assert.equal(result.radius_km, techoGlobal);
});

test("Fase 8 / aislamiento entre Stores: dos Stores en el mismo punto, radios distintos -> elegibilidad distinta para el MISMO destino", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const cfgRow = await pool.query(`SELECT radius_km FROM public.turbo_config WHERE id = 1`);
  if (Number(cfgRow.rows[0]?.radius_km ?? 8) < 7) return t.skip("techo global menor al destino de prueba (~6.7km) en esta base -- no aplica");
  await conTurboDispatchReady(async () => {
    // TURBO exige una promesa disponible (requires_promise=TRUE) además de
    // cobertura por radio -- sin una ventana abierta AHORA, buildOptions()
    // rechazaría por falta de promesa antes de llegar a evaluar el radio,
    // sin importar la distancia. Misma ventana "todo el día de hoy" que ya
    // usa el test de abajo, para aislar lo que este test realmente quiere
    // probar (radio), no la disponibilidad horaria.
    const win = await pool.query(
      `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
       SELECT EXTRACT(DOW FROM NOW())::int, '00:00', '23:59', '23:59', TRUE RETURNING id`
    );
    try {
      const tariffId = await crearTarifaConPriceTurbo(2500);
      const storeChica = await crearStoreTest({ tariffId, lat: STORE_LAT, lng: STORE_LNG });
      const storeGrande = await crearStoreTest({ tariffId, lat: STORE_LAT, lng: STORE_LNG });
      await habilitarTurbo(storeChica, { radiusKm: 3 });
      await habilitarTurbo(storeGrande, { radiusKm: null }); // sin propio -- techo global

      const resultChica = await buildOptions(pool, { storeId: storeChica, postalCode: "1001", lat: MID_LAT, lng: STORE_LNG, serviceCodes: ["TURBO"] });
      const resultGrande = await buildOptions(pool, { storeId: storeGrande, postalCode: "1001", lat: MID_LAT, lng: STORE_LNG, serviceCodes: ["TURBO"] });

      const turboChica = resultChica.options.find((o) => o.service_code === "TURBO");
      const turboGrande = resultGrande.options.find((o) => o.service_code === "TURBO");
      assert.equal(turboChica.eligible, false, "radio propio de 3km, destino a ~6.7km -- fuera de cobertura");
      assert.equal(turboGrande.eligible, true, "sin radio propio, el techo global de 8km sí cubre ese destino");
    } finally {
      await pool.query(`DELETE FROM public.turbo_delivery_windows WHERE id = $1`, [win.rows[0].id]);
    }
  });
});

test("Fase 8 / endpoint admin PUT /v2/stores/:id/turbo-radius: rechaza un radio mayor al techo global", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreTest();
    const cfg = await pool.query(`SELECT radius_km FROM public.turbo_config WHERE id = 1`);
    const techoGlobal = Number(cfg.rows[0]?.radius_km ?? 8);

    const res = await fetch(`${baseUrl}/v2/stores/${storeId}/turbo-radius`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, radius_km: techoGlobal + 50 }),
    });
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.match(json.error, /techo autorizado/);
  });
});

test("Fase 8 / endpoint admin PUT /v2/stores/:id/turbo-radius: acepta un radio por debajo del techo y habilita TURBO para esa Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreTest();

    const res = await fetch(`${baseUrl}/v2/stores/${storeId}/turbo-radius`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, radius_km: 3 }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.turbo_enabled, true);
    assert.equal(json.turbo_radius_km, 3);

    const row = await pool.query(
      `SELECT ss.enabled, ss.turbo_radius_km FROM public.store_services ss
         JOIN public.delivery_services ds ON ds.id = ss.service_id
        WHERE ss.store_id = $1 AND ds.code = 'TURBO'`,
      [storeId]
    );
    assert.equal(row.rows[0].enabled, true);
    assert.equal(Number(row.rows[0].turbo_radius_km), 3);
  });
});

// =========================================================================
// C. Vencimiento de una cotización TURBO (la franja cerró antes de confirmar)
// =========================================================================

test("Fase 8 / consumeQuote: cotización TURBO vigente, pero la franja de compra ya cerró al confirmar -> 409, pedir nueva cotización", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboDispatchReady(async () => {
    // Ventana de un solo minuto, justo después de medianoche -- ya cerró
    // salvo que el test corra exactamente en ese minuto (riesgo aceptado,
    // igual que el resto de esta suite usa fechas/horas fijas en vez de
    // aritmética relativa a "ahora" para no depender de la zona horaria
    // del proceso que ejecuta el test).
    const win = await pool.query(
      `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
       VALUES (EXTRACT(DOW FROM NOW())::int, '00:00', '00:01', '23:59', TRUE) RETURNING id`
    );
    try {
      const tariffId = await crearTarifaConPriceTurbo(2500);
      const storeId = await crearStoreTest({ tariffId, lat: STORE_LAT, lng: STORE_LNG });
      await habilitarTurbo(storeId, { radiusKm: null });
      const serviceId = await serviceIdFor("TURBO");

      // La cotización se persistió cuando la ventana (fabricada arriba)
      // todavía corresponde a "antes" en el reloj de la prueba -- para
      // aislar el test de condiciones de carrera de tiempo real, se
      // inserta la fila de delivery_quotes directamente, ya "cotizada"
      // dentro de esa franja (igual que haría buildOptions en vivo).
      const quoteId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO public.delivery_quotes
           (id, store_id, service_id, postal_code_norm, delivery_latitude, delivery_longitude,
            price, currency, tier, expires_at)
         VALUES ($1, $2, $3, '1001', $4, $5, 2500, 'ARS', NULL, NOW() + INTERVAL '15 minutes')`,
        [quoteId, storeId, serviceId, NEAR_LAT, STORE_LNG]
      );

      await assert.rejects(
        () => consumeQuoteEnTransaccionPropia({ quoteId, opts: { storeId, serviceId, postalCodeNorm: "1001", lat: NEAR_LAT, lng: STORE_LNG, serviceCode: "TURBO" } }),
        (err) => {
          assert.ok(err instanceof QuoteError);
          assert.equal(err.statusCode, 409);
          assert.match(err.message, /venció/);
          return true;
        }
      );

      const after = await pool.query(`SELECT consumed_at FROM public.delivery_quotes WHERE id = $1`, [quoteId]);
      assert.equal(after.rows[0].consumed_at, null, "el ROLLBACK de la transacción del caller debe dejar la cotización SIN consumir");
    } finally {
      await pool.query(`DELETE FROM public.turbo_delivery_windows WHERE id = $1`, [win.rows[0].id]);
    }
  });
});

test("Fase 8 / consumeQuote: cotización TURBO con la franja todavía abierta -> se confirma normalmente, sin el error nuevo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboDispatchReady(async () => {
    const win = await pool.query(
      `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
       SELECT EXTRACT(DOW FROM NOW())::int, '00:00', '23:59', '23:59', TRUE RETURNING id`
    );
    try {
      const tariffId = await crearTarifaConPriceTurbo(2500);
      const storeId = await crearStoreTest({ tariffId, lat: STORE_LAT, lng: STORE_LNG });
      await habilitarTurbo(storeId, { radiusKm: null });
      const serviceId = await serviceIdFor("TURBO");

      const result = await buildOptions(pool, { storeId, postalCode: "1001", lat: NEAR_LAT, lng: STORE_LNG, serviceCodes: ["TURBO"] });
      const turbo = result.options.find((o) => o.service_code === "TURBO" && o.eligible);
      assert.ok(turbo, "precondición: TURBO elegible con la ventana abierta");

      const quoteRow = await consumeQuote(pool, turbo.quote_id, {
        storeId, serviceId, postalCodeNorm: "1001", lat: NEAR_LAT, lng: STORE_LNG, serviceCode: "TURBO",
      });
      assert.equal(Number(quoteRow.price), 2500);
    } finally {
      await pool.query(`DELETE FROM public.turbo_delivery_windows WHERE id = $1`, [win.rows[0].id]);
    }
  });
});

test("Fase 8.1 / consumeQuote: cotización STANDARD con promesa SAME_DAY, pero la Store ya no tiene ese cutoff configurado al confirmar -> 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStoreTest({ tariffId });
  const serviceId = await serviceIdFor("STANDARD");
  // A propósito, SIN replaceCutoffs -- simula que la cotización se hizo
  // cuando el cutoff todavía existía (o el reloj todavía estaba del lado
  // correcto) y, al momento de confirmar, tryAutoCommitment ya no puede
  // reproducir el mismo SAME_DAY -- mismo mecanismo que el de TURBO, nunca
  // una segunda regla de vencimiento.
  const quoteId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO public.delivery_quotes
       (id, store_id, service_id, postal_code_norm, price, currency, tier,
        promised_date, rule_snapshot, expires_at)
     VALUES ($1, $2, $3, '1001', 1000, 'ARS', 'CABA', $4, $5, NOW() + INTERVAL '15 minutes')`,
    [quoteId, storeId, serviceId, WED, JSON.stringify({ service_code: "STANDARD", outcome: "SAME_DAY" })]
  );

  await assert.rejects(
    () => consumeQuoteEnTransaccionPropia({ quoteId, opts: { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null, serviceCode: "STANDARD" } }),
    (err) => {
      assert.ok(err instanceof QuoteError);
      assert.equal(err.statusCode, 409);
      assert.match(err.message, /ya no corresponde/);
      return true;
    }
  );
  const after = await pool.query(`SELECT consumed_at FROM public.delivery_quotes WHERE id = $1`, [quoteId]);
  assert.equal(after.rows[0].consumed_at, null, "sin consumirse -- nunca se modifica la promesa en silencio");
});

test("Fase 8.1 / consumeQuote: cotización STANDARD sin outcome (promesa histórica de retiro) nunca dispara el chequeo de vencimiento nuevo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001");
  const storeId = await crearStoreTest({ tariffId });
  const serviceId = await serviceIdFor("STANDARD");
  const quoteId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO public.delivery_quotes
       (id, store_id, service_id, postal_code_norm, price, currency, tier, promised_date, rule_snapshot, expires_at)
     VALUES ($1, $2, $3, '1001', 1000, 'ARS', 'CABA', $4, $5, NOW() + INTERVAL '15 minutes')`,
    [quoteId, storeId, serviceId, WED, JSON.stringify({ service_code: "STANDARD", weekday: 3 })] // sin outcome -- retiro histórico
  );
  const row = await consumeQuote(pool, quoteId, { storeId, serviceId, postalCodeNorm: "1001", lat: null, lng: null, serviceCode: "STANDARD" });
  assert.equal(row.promised_date, WED);
});

// =========================================================================
// D. priceForTurbo -- motivos distinguibles (Fase 8.1)
// =========================================================================

test("Fase 8.1 / priceForTurbo: sin price_turbo en la tarifa -> reason no_turbo_tariff", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConCobertura("1001"); // sin price_turbo
  const result = await priceForTurbo(pool, { tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: NEAR_LAT, lng: STORE_LNG });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "no_turbo_tariff");
});

test("Fase 8.1 / priceForTurbo: Store sin coordenadas de origen -> reason no_store_coords (nunca confundido con falta de tarifa)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, { tariffId, storeLat: null, storeLng: null, lat: NEAR_LAT, lng: STORE_LNG });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "no_store_coords");
});

test("Fase 8.1 / priceForTurbo: destino sin coordenadas -> reason no_destination_coords", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, { tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: null, lng: null });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "no_destination_coords");
});

test("Fase 8.1 / priceForTurbo: fuera del radio -> reason out_of_radius, con el radio efectivo expuesto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifaConPriceTurbo(2500);
  const result = await priceForTurbo(pool, { tariffId, storeLat: STORE_LAT, storeLng: STORE_LNG, lat: MID_LAT, lng: STORE_LNG, storeRadiusKm: 3 });
  assert.equal(result.covered, false);
  assert.equal(result.reason, "out_of_radius");
  assert.equal(result.radius_km, 3);
});

// =========================================================================
// E. Geolocalización -- un TURBO creado con éxito nunca queda "pending"
// =========================================================================

test("Fase 8.1 / geolocalización: coordenadas+CP+dirección completos -> geo_status resolved (mismo motor de siempre, sin uno nuevo para TURBO)", async (t) => {
  // No necesita DB -- geoFieldsFor es una función pura.
  const geo = require("../current/delivery/geoService");
  const g = geo.geoFieldsFor(
    { codigo_postal: "1001", direccion: "Av. Siempre Viva 742", delivery_latitude: NEAR_LAT, delivery_longitude: STORE_LNG },
    { source: "store", actor: "store:1" }
  );
  assert.equal(g.geo_status, "resolved", "un TURBO con coordenadas de destino válidas (ya exigidas por priceForTurbo) nunca debería quedar pendiente de geo");
});

test("Fase 8.1 / geolocalización: sin coordenadas -> geo_status pending, y priceForTurbo ya rechaza ese mismo pedido antes de llegar a crearlo", async (t) => {
  const geo = require("../current/delivery/geoService");
  const g = geo.geoFieldsFor(
    { codigo_postal: "1001", direccion: "Av. Siempre Viva 742", delivery_latitude: null, delivery_longitude: null },
    { source: "store", actor: "store:1" }
  );
  assert.equal(g.geo_status, "pending");
});
