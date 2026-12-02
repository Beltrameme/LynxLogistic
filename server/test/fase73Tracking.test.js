// Fase 7.3 ("LYNX — External API 2.0", Certificación final). Cierra gaps de
// certificación del tracking público que Fase 6/7.1 no cubrieron todavía
// (ver test/publicTracking.test.js para lo que YA está certificado -- este
// archivo no repite esos casos). Contra Postgres real.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
process.env.PUBLIC_TRACKING_BASE_URL = "http://localhost:4000";

const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyStoreToken } = require("../auth/middleware");
const { hashStoreToken } = require("../auth/storeTokenHash");
const externalRoutes = require("../current/seller/external");
const publicTrackingRoutes = require("../current/delivery/publicTracking");
const { ensureTrackingToken, resolveTrackingToken } = require("../current/delivery/trackingToken");

const JWT_SECRET = process.env.JWT_SECRET;
let dbAvailable = true;
let server, baseUrl;
const created = { deliveryIds: [], storeIds: [] };

function signStoreToken({ storeId, nombreFantasia = "Fase73 Tracking" }) {
  return jwt.sign({ type: "store_external", store_id: storeId, nombre_fantasia: nombreFantasia, tarifa_id: null }, JWT_SECRET);
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }
  const app = express();
  app.use(express.json());
  app.use("/v2/store/external", verifyStoreToken, externalRoutes);
  app.use("/v2/public/tracking", publicTrackingRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.delivery_tracking_tokens WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    }
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    await pool.end();
  }
});

async function crearStoreConToken() {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, active) VALUES ($1,'x','1001',true) RETURNING id`,
    [`Fase73Tracking ${Date.now()}-${Math.random()}`]
  );
  const storeId = rows[0].id;
  created.storeIds.push(storeId);
  const token = signStoreToken({ storeId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);
  return { storeId, token };
}

async function crearDeliverySimple(storeId = null) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (nombre_fantasia, store_id) VALUES ('Fase73TrackingDelivery', $1) RETURNING id`,
    [storeId]
  );
  created.deliveryIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id) VALUES ($1)`, [rows[0].id]);
  return rows[0].id;
}

async function setDeliveryStatus(deliveryId, fields) {
  const cols = Object.keys(fields);
  const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(", ");
  await pool.query(`UPDATE public.delivery_status SET ${sets} WHERE delivery_id = $1`, [deliveryId, ...cols.map((c) => fields[c])]);
}

// El rate limit del endpoint público clavea por IP (ver
// publicTrackingRateLimit.js / clientIpFor -- lee X-Forwarded-For). Sin
// una IP sintética distinta por test, todos los tests de este archivo (y
// de cualquier otro que pegue contra el mismo loopback dentro de la misma
// ventana de 60s, incluída una corrida anterior de este mismo archivo)
// comparten UN solo contador -- el test de ráfaga (8) lo agotaría para
// todos los demás. Cada llamada sin `ip` explícito usa una IP fresca
// propia, así que nunca interfiere con ningún otro test.
function randomIp() {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
}

async function fetchPublic(token, { ip = randomIp(), extraHeaders = {} } = {}) {
  const res = await fetch(`${baseUrl}/v2/public/tracking/${token}`, {
    headers: { "X-Forwarded-For": ip, ...extraHeaders },
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function regenerate(deliveryId, bearerToken) {
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${deliveryId}/tracking/regenerate`, {
    method: "POST",
    headers: bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {},
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

// =========================================================================
// 1. Exactamente un token ACTIVO por Delivery, incluso después de regenerar
//    vía el endpoint HTTP real (no solo la función de dominio, ya cubierta
//    en publicTracking.test.js).
// =========================================================================

test("1/ regenerar vía HTTP deja exactamente una fila activa en delivery_tracking_tokens", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { storeId, token: storeToken } = await crearStoreConToken();
  const deliveryId = await crearDeliverySimple(storeId);
  const original = await ensureTrackingToken(pool, deliveryId);

  const { status, json } = await regenerate(deliveryId, storeToken);
  assert.equal(status, 200);
  assert.ok(json.tracking_url);
  const nuevoToken = json.tracking_url.split("/track/")[1];
  assert.notEqual(nuevoToken, original);

  const activos = await pool.query(
    `SELECT token, active FROM public.delivery_tracking_tokens WHERE delivery_id = $1 AND active = TRUE`,
    [deliveryId]
  );
  assert.equal(activos.rows.length, 1, "debe quedar exactamente UNA fila activa, nunca dos");
  assert.equal(activos.rows[0].token, nuevoToken);

  // El viejo ya no resuelve en el endpoint público real.
  const viejo = await fetchPublic(original);
  assert.equal(viejo.status, 404);
});

// =========================================================================
// 2. Sin Authorization alguno -- ya lo prueba implícitamente cada test de
//    publicTracking.test.js (fetchJson nunca manda el header), pero no hay
//    ninguna aserción EXPLÍCITA de esa ausencia. Se deja documentado acá.
// =========================================================================

test("2/ GET público funciona sin ningún header Authorization (ni siquiera uno vacío/inválido)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);

  const { status, json } = await fetchPublic(token, { extraHeaders: { Authorization: "Bearer esto-no-deberia-importar" } });
  assert.equal(status, 200, "un Authorization presente pero irrelevante no debe romper ni exigirse");
  assert.equal(json.ok, true);
});

// =========================================================================
// 3. El payload público expone exactamente el mínimo documentado -- nunca
//    PII (destinatario/dirección/teléfono), nunca identificadores internos
//    (store_id/account_id/ops_status crudo).
// =========================================================================

test("3/ el payload público tiene EXACTAMENTE los campos mínimos documentados, nunca PII ni identificadores internos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (nombre_fantasia, store_id, nombre_destinatario, telefono_destinatario, direccion, codigo_postal)
     VALUES ('Fase73Tracking', NULL, 'Destinatario Secreto', '1155551234', 'Calle Falsa 123', '1001') RETURNING id`
  );
  const deliveryId = rows[0].id;
  created.deliveryIds.push(deliveryId);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id) VALUES ($1)`, [deliveryId]);
  const token = await ensureTrackingToken(pool, deliveryId);

  const { status, json } = await fetchPublic(token);
  assert.equal(status, 200);
  const keys = Object.keys(json.tracking).sort();
  assert.deepEqual(keys, ["delivered_at", "last_updated_at", "lynx_code", "promise", "public_status", "service_code", "timeline"].sort());

  const raw = JSON.stringify(json.tracking);
  assert.ok(!raw.includes("Destinatario Secreto"), "no debe exponer nombre_destinatario");
  assert.ok(!raw.includes("1155551234"), "no debe exponer telefono_destinatario");
  assert.ok(!raw.includes("Calle Falsa"), "no debe exponer direccion");
  assert.ok(!("store_id" in json.tracking), "no debe exponer store_id");
  assert.ok(!("account_id" in json.tracking), "no debe exponer account_id");
  assert.ok(!("ops_status" in json.tracking), "no debe exponer ops_status crudo (solo public_status)");
});

// =========================================================================
// 4. Estados FAILED_ATTEMPT y CANCELLED (publicTracking.test.js ya cubre
//    READY_TO_PRINT y DELIVERED, no estos dos).
// =========================================================================

test("4a/ FAILED_ATTEMPT: intento real fallido (status_ml not_delivered) se refleja en el tracking público", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);
  await setDeliveryStatus(deliveryId, { ops_status: "NOT_DELIVERED", status_ml: "not_delivered" });

  const { status, json } = await fetchPublic(token);
  assert.equal(status, 200);
  assert.equal(json.tracking.public_status, "FAILED_ATTEMPT");
});

test("4b/ CANCELLED: un envío cancelado se refleja en el tracking público, sin delivered_at", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);
  await setDeliveryStatus(deliveryId, { ops_status: "CANCELLED" });

  const { status, json } = await fetchPublic(token);
  assert.equal(status, 200);
  assert.equal(json.tracking.public_status, "CANCELLED");
  assert.equal(json.tracking.delivered_at, null);
});

// =========================================================================
// 6/7. Token inexistente vs. malformado -- MISMA respuesta (sin distinguir
//      motivo), nunca un 500 por un formato raro.
// =========================================================================

test("6-7/ token inexistente (forma válida) y token con formato inválido dan la MISMA respuesta 404, nunca 500", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const inexistente = await fetchPublic("Zz".repeat(16)); // forma plausible (base64url, 32 chars), nunca emitido
  const vacioRaro = await fetchPublic(encodeURIComponent("../../etc/passwd"));
  const demasiadoLargo = await fetchPublic("x".repeat(500));
  const caracteresRaros = await fetchPublic(encodeURIComponent("token con espacios y Ñ"));

  for (const r of [inexistente, vacioRaro, demasiadoLargo, caracteresRaros]) {
    assert.equal(r.status, 404, `esperaba 404, no 500 -- body: ${JSON.stringify(r.json)}`);
    assert.deepEqual(r.json, { ok: false, error: "No encontramos ese seguimiento" });
  }
});

// =========================================================================
// 8. Rate limiting real sobre la ruta HTTP pública (no solo la función de
//    dominio, ya cubierta en publicTracking.test.js).
// =========================================================================

test("8/ rate limiting real sobre la ruta pública: una ráfaga por encima del límite recibe 429 con Retry-After", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Límite real: PUBLIC_TRACKING_RATE_LIMIT o default 120/60s (ver
  // publicTrackingRateLimit.js). La clave es un hash de la IP del cliente
  // (vacía en este test -- loopback), compartida por todos los tests de
  // este archivo y de publicTracking.test.js que ya hicieron requests en
  // la MISMA ventana de 60s -- por eso se dispara una ráfaga generosa
  // (150) en vez de calcular el margen exacto restante.
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);
  const ip = randomIp(); // una sola IP fija para esta ráfaga -- a propósito, es lo que se está probando

  let got429 = false;
  let last429 = null;
  for (let i = 0; i < 150 && !got429; i++) {
    const r = await fetchPublic(token, { ip });
    if (r.status === 429) { got429 = true; last429 = r; }
  }
  assert.ok(got429, "una ráfaga de 150 requests desde el mismo cliente debe disparar el límite real");
  assert.equal(last429.json.ok, false);
  assert.ok(last429.headers.get("retry-after"), "debe incluir Retry-After");
});

// =========================================================================
// 9. Regeneración exige Store Token real -- nunca con el token público,
//    nunca sin credencial, nunca con el Store Token de OTRA Store.
// =========================================================================

test("9a/ regenerar SIN ningún Authorization -> 401, el token público sigue intacto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { storeId } = await crearStoreConToken();
  const deliveryId = await crearDeliverySimple(storeId);
  const original = await ensureTrackingToken(pool, deliveryId);

  const { status } = await regenerate(deliveryId, null);
  assert.equal(status, 401);
  assert.equal(await resolveTrackingToken(pool, original), deliveryId, "no debe haber cambiado nada");
});

test("9b/ regenerar con el Store Token de OTRA Store -> 404 (nunca revela que el Delivery existe), token intacto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { storeId: storeAId } = await crearStoreConToken();
  const { token: tokenB } = await crearStoreConToken(); // Store B, ajena al Delivery
  const deliveryId = await crearDeliverySimple(storeAId);
  const original = await ensureTrackingToken(pool, deliveryId);

  const { status } = await regenerate(deliveryId, tokenB);
  assert.equal(status, 404);
  assert.equal(await resolveTrackingToken(pool, original), deliveryId, "no debe haber cambiado nada");
});

test("9c/ el token público en sí mismo no sirve como Bearer para regenerar (rutas completamente separadas)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { storeId } = await crearStoreConToken();
  const deliveryId = await crearDeliverySimple(storeId);
  const publicToken = await ensureTrackingToken(pool, deliveryId);

  const { status } = await regenerate(deliveryId, publicToken); // no es un JWT -- jwt.verify debe rechazarlo
  assert.equal(status, 401);
});

// =========================================================================
// 10. Seguimiento dentro de la API oficial (pedido de Perfectto, dic-2026):
//     GET /deliveries/:id trae el recorrido con horarios y el nombre de pila
//     del chofer; el listado trae el chofer pero no el recorrido.
// =========================================================================

async function fetchExterno(pathname, token) {
  const res = await fetch(`${baseUrl}/v2/store/external${pathname}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, json: await res.json().catch(() => null) };
}

test("10/ GET /deliveries/:id: timeline con los mismos pasos que el tracking público y driver_name solo con el nombre de pila", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { storeId, token } = await crearStoreConToken();
  const deliveryId = await crearDeliverySimple(storeId);
  const u = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'MARIANO', 'Apellidosecreto', $2, 'x', 'DRIVER') RETURNING id`,
    [`f73chofer${u}`, `f73chofer${u}@example.com`]
  );
  const driver = await pool.query(`INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id`, [user.rows[0].id]);
  t.after(async () => {
    await pool.query(`UPDATE public.deliveries SET driver_id = NULL WHERE id = $1`, [deliveryId]);
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [user.rows[0].id]);
  });
  await pool.query(`UPDATE public.deliveries SET driver_id = $2 WHERE id = $1`, [deliveryId, driver.rows[0].id]);

  // Sin historial y sin salir a reparto: solo el estado actual, sin chofer.
  let r = await fetchExterno(`/deliveries/${deliveryId}`, token);
  assert.equal(r.status, 200);
  assert.equal(r.json.delivery.driver_name, null, "antes de salir a reparto no se informa el chofer");
  assert.equal(r.json.delivery.timeline.length, 1);
  assert.equal(r.json.delivery.timeline[0].public_status, r.json.delivery.public_status);
  assert.equal(r.json.delivery.timeline[0].event_type, null);

  await setDeliveryStatus(deliveryId, { ops_status: "OUT_FOR_DELIVERY", label_printed_at: new Date() });
  await pool.query(
    `INSERT INTO public.webhook_events (delivery_id, event_type, public_status, previous_public_status, payload, occurred_at)
     VALUES ($1, 'delivery.created', 'READY_TO_PRINT', NULL, '{}', '2026-12-01T15:21:08.402Z'),
            ($1, 'delivery.status_changed', 'OUT_FOR_DELIVERY', 'READY_TO_PRINT', '{}', '2026-12-01T20:28:52.632Z')`,
    [deliveryId]
  );

  r = await fetchExterno(`/deliveries/${deliveryId}`, token);
  assert.equal(r.status, 200);
  assert.equal(r.json.delivery.driver_name, "Mariano");
  assert.ok(!JSON.stringify(r.json).includes("Apellidosecreto"), "nunca el apellido del chofer");
  assert.deepEqual(r.json.delivery.timeline, [
    { public_status: "READY_TO_PRINT", event_type: "delivery.created", occurred_at: "2026-12-01T15:21:08.402Z" },
    { public_status: "OUT_FOR_DELIVERY", event_type: "delivery.status_changed", occurred_at: "2026-12-01T20:28:52.632Z" },
  ]);

  const publico = await fetchPublic(await ensureTrackingToken(pool, deliveryId));
  assert.deepEqual(publico.json.tracking.timeline, r.json.delivery.timeline, "mismo recorrido que la página de seguimiento");
  assert.ok(!("driver_name" in publico.json.tracking), "el tracking público no suma el chofer");

  const lista = await fetchExterno(`/deliveries`, token);
  assert.equal(lista.status, 200);
  const enLista = lista.json.deliveries.find((d) => Number(d.id) === Number(deliveryId));
  assert.equal(enLista.driver_name, "Mariano", "el listado trae el mismo chofer");
  assert.ok(!("timeline" in enLista), "el recorrido solo va en el detalle");
  assert.ok(!JSON.stringify(lista.json).includes("Apellidosecreto"));
});
