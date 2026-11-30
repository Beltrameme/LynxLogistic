// Geolocalización del envío y ubicación de las tiendas.
//
// Nico separó tres cosas que es fácil mezclar (respuesta del 9-sep), y este
// módulo las mantiene separadas:
//
//   · geo_status = 'pending'  Lynx NO pudo determinar con confianza dónde va
//                             el paquete (sin coordenadas, sin CP legible o
//                             sin dirección).
//   · CP no catalogado        Sabe dónde va, pero el código postal todavía no
//                             está en postal_codes. Es una condición derivada,
//                             sin columna propia, y NO es un pendiente de geo:
//                             Lynx opera también nacionales de Correo Argentino
//                             y Andreani, fuera de todo tier Flex.
//   · cobertura y tarifa      tariff_postal_codes, ajeno a este módulo.
//
// Ninguna de las dos anomalías frena la operación: son alertas. El paquete se
// estantea y sale a reparto igual.
//
// Recibe un `db` con .query() (pool o client en transacción).

// La reconsulta de dirección también sale por la variable: el ambiente de
// prueba apunta a un Mercado Libre falso y así el circuito se puede probar
// entero sin salir a internet.
const ML_API = process.env.ML_BASE_URL || "https://api.mercadolibre.com";

const GEO_STATUS = { RESOLVED: "resolved", PENDING: "pending" };
const GEO_SOURCES = ["ml", "retry", "manual", "store"];
const CLOSED_OPS = ["DELIVERED", "CANCELLED"];

class GeoError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "GeoError";
    this.statusCode = statusCode;
  }
}

/* ---------- reglas puras ---------- */

// Cuatro dígitos, o nada. Es la única lectura de un código postal en Lynx: la
// usan el sorteo a estantería, la cobertura y todos los cruces.
//
//   '1704'      → '1704'      'B1704ABC' → '1704'      ' 1704 '    → '1704'
//   704         → '0704'      '1704 CABA'→ '1704'      'XXXXXXX'   → null
//   '12345'     → null        '1704/1705'→ null        '' / null   → null
//
// El original nunca se pisa: deliveries.codigo_postal queda tal cual llegó.
function normalizePostalCode(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toUpperCase();
  if (!s) return null;

  // numérico puro (incluye store_data.codigo_postal, que es numeric(4,0))
  if (/^\d+$/.test(s)) {
    if (s.length > 4 || /^0+$/.test(s)) return null;
    return s.padStart(4, "0");
  }
  // CPA argentino: una letra, cuatro dígitos, hasta tres letras
  const cpa = s.match(/^[A-Z]\s*(\d{4})\s*[A-Z]{0,3}$/);
  if (cpa) return cpa[1];

  // texto libre: sirve si hay UNA sola tanda de cuatro dígitos ('1704 CABA')
  const found = s.match(/\d{4}/g);
  return found && found.length === 1 ? found[0] : null;
}

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// ¿Lynx sabe dónde va este envío? Función pura: la comparten el alta desde
// Mercado Libre, el alta manual, el escáner de planta y el relleno de la
// migración, para que los cuatro digan lo mismo.
//
// Devuelve { status, reasons }. reasons ∈ 'coords' | 'postal' | 'address'.
// El CP fuera del catálogo NO entra acá a propósito: es la otra anomalía.
function evaluateGeo(delivery = {}) {
  const reasons = [];

  const lat = num(delivery.delivery_latitude ?? delivery.latitude);
  const lng = num(delivery.delivery_longitude ?? delivery.longitude);
  // Mercado Libre manda 0/0 —o nada— cuando la dirección viene protegida.
  if (lat === null || lng === null || lat === 0 || lng === 0) reasons.push("coords");

  const cp = delivery.postal_code_norm ?? normalizePostalCode(delivery.codigo_postal);
  if (!cp) reasons.push("postal");

  // Localidad y provincia no cuentan hasta cerrar la investigación con Vale.
  if (!String(delivery.direccion ?? "").trim()) reasons.push("address");

  return { status: reasons.length ? GEO_STATUS.PENDING : GEO_STATUS.RESOLVED, reasons };
}

// Columnas a escribir al dar de alta un envío, para no repetir el criterio en
// cada INSERT. `source` es de dónde salió el dato ('ml' en el alta normal).
function geoFieldsFor(delivery, { source = "ml", actor = null } = {}) {
  const postal_code_norm = normalizePostalCode(delivery.codigo_postal);
  const { status, reasons } = evaluateGeo({ ...delivery, postal_code_norm });
  const resolved = status === GEO_STATUS.RESOLVED;
  return {
    postal_code_norm,
    geo_status: status,
    geo_source: resolved ? source : null,
    geo_resolved_at: resolved ? new Date() : null,
    geo_resolved_by: resolved ? actor : null,
    reasons,
  };
}

/* ---------- envíos ---------- */

async function loadDelivery(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking, d.usuario_ml_id, d.direccion, d.codigo_postal, d.confirmed_postal_code,
            d.postal_code_norm, d.localidad, d.provincia, d.delivery_latitude, d.delivery_longitude,
            ds.geo_status, ds.ops_status
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.id = $1`,
    [deliveryId]
  );
  return rows[0] ?? null;
}

// Vuelve a evaluar un envío con lo que hay en la base y guarda el resultado.
// Devuelve { status, reasons, changed }.
async function recompute(db, deliveryId, { source = "ml", actor = null } = {}) {
  const delivery = await loadDelivery(db, deliveryId);
  if (!delivery) throw new GeoError(`El envío ${deliveryId} no existe`, 404);

  // CP operativo efectivo: el que confirmó Lynx si existe, si no el recibido
  // normalizado. codigo_postal (el original) nunca se toca acá.
  const postal = delivery.confirmed_postal_code ?? normalizePostalCode(delivery.codigo_postal);
  const { status, reasons } = evaluateGeo({ ...delivery, postal_code_norm: postal });
  const resolved = status === GEO_STATUS.RESOLVED;

  await db.query(`UPDATE public.deliveries SET postal_code_norm = $2 WHERE id = $1`, [deliveryId, postal]);
  await db.query(
    `UPDATE public.delivery_status
        SET geo_status = $2,
            geo_source = CASE WHEN $3::boolean THEN $4::varchar ELSE NULL END,
            geo_resolved_at = CASE WHEN $3::boolean THEN COALESCE(geo_resolved_at, NOW()) ELSE NULL END,
            geo_resolved_by = CASE WHEN $3::boolean THEN COALESCE(geo_resolved_by, $5::varchar) ELSE NULL END,
            updated_at = NOW()
      WHERE delivery_id = $1`,
    [deliveryId, status, resolved, source, actor]
  );
  return { status, reasons, changed: status !== delivery.geo_status };
}

// Tope de la reconsulta de dirección a Mercado Libre: 8 s, o
// ML_ADDRESS_TIMEOUT_MS. Sin él, fetch espera hasta 300 s los encabezados y
// otros 300 el cuerpo.
function mlAddressTimeoutMs(env = process.env) {
  const n = Number(env.ML_ADDRESS_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 8000;
}

// Reconsulta a Mercado Libre con el token del vendedor, que es el camino ya
// operativo (Nico: Lynx solo LEE de Mercado Libre). En dos pasos, para no
// esperar a Mercado Libre con una transacción abierta (con un ML lento, cada
// escaneo dejaba una conexión del pool «idle in transaction»):
//   1. fetchMlAddress, SIN transacción (`db` puede ser el pool): lee el
//      envío y pide la dirección. Devuelve { address }, o { address: null,
//      result: { retried: false, status, reasons } } si no hay nada que
//      guardar.
//   2. applyMlAddress, en una transacción corta: si la dirección dejó de
//      venir protegida, se actualizan coordenadas y CP y el envío queda
//      resuelto con origen 'retry'. Devuelve { retried, status, reasons }.
async function fetchMlAddress(db, deliveryId, { timeoutMs = mlAddressTimeoutMs() } = {}) {
  const delivery = await loadDelivery(db, deliveryId);
  if (!delivery) throw new GeoError(`El envío ${deliveryId} no existe`, 404);
  const sinCambios = (reason) => ({ address: null, result: { retried: false, status: delivery.geo_status, reasons: [reason] } });
  if (!delivery.tracking || !delivery.usuario_ml_id) return sinCambios("sin_ml");

  // require perezoso: mercadolibre.js usa este módulo al dar de alta un envío.
  const { validToken } = require("../../utils/mercadolibre");

  try {
    const { access_token } = await validToken(delivery.usuario_ml_id);
    const res = await fetch(`${ML_API}/shipments/${delivery.tracking}`, {
      headers: { Authorization: `Bearer ${access_token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return sinCambios("ml_error");
    const address = (await res.json())?.receiver_address;
    return address ? { address } : sinCambios("ml_error");
  } catch (err) {
    console.error("❌ geo: reconsulta a Mercado Libre", err.message);
    return sinCambios("ml_error");
  }
}

async function applyMlAddress(db, deliveryId, address, { actor = null } = {}) {
  // require perezoso: deliveryWriter usa este módulo.
  const { fitText, TEXT_LIMITS } = require("./deliveryWriter");
  const lat = num(address.latitude);
  const lng = num(address.longitude);
  await db.query(
    `UPDATE public.deliveries
        SET direccion = COALESCE(NULLIF($2, ''), direccion),
            codigo_postal = COALESCE(NULLIF($3, ''), codigo_postal),
            delivery_latitude = COALESCE($4, delivery_latitude),
            delivery_longitude = COALESCE($5, delivery_longitude)
      WHERE id = $1`,
    [deliveryId, fitText(address.address_line ?? "", TEXT_LIMITS.direccion, "direccion", []), address.zip_code ?? "", lat, lng]
  );
  const out = await recompute(db, deliveryId, { source: "retry", actor });
  return { retried: true, status: out.status, reasons: out.reasons };
}

// Resolución manual desde la bandeja: pin en el mapa, confirmado desde
// Lynx. `confirmed_postal_code` es OPCIONAL y es el CP que Lynx confirma
// operativamente — nunca toca deliveries.codigo_postal (el original tal
// cual llegó). Ver Fase 2: "datos recibidos" vs "ubicación confirmada".
async function resolveManually(db, deliveryId, { latitude, longitude, confirmed_postal_code, actor = null } = {}) {
  const lat = num(latitude);
  const lng = num(longitude);
  if (lat === null || lng === null) throw new GeoError("Coordenadas requeridas");
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new GeoError("Coordenadas fuera de rango");
  if (lat === 0 || lng === 0) throw new GeoError("Coordenadas en 0: es lo que manda Mercado Libre cuando no las tiene");

  const raw = confirmed_postal_code === undefined || confirmed_postal_code === null || confirmed_postal_code === ""
    ? null
    : String(confirmed_postal_code);
  const norm = raw === null ? null : normalizePostalCode(raw);
  if (raw !== null && !norm) throw new GeoError(`Código postal ilegible: ${raw}`);

  const delivery = await loadDelivery(db, deliveryId);
  if (!delivery) throw new GeoError(`El envío ${deliveryId} no existe`, 404);

  await db.query(
    `UPDATE public.deliveries
        SET delivery_latitude = $2, delivery_longitude = $3,
            confirmed_postal_code = COALESCE($4, confirmed_postal_code)
      WHERE id = $1`,
    [deliveryId, lat, lng, norm]
  );
  const out = await recompute(db, deliveryId, { source: "manual", actor });
  if (out.status !== GEO_STATUS.RESOLVED) {
    // Puede pasar si el envío no tiene dirección cargada, o el CP (recibido
    // o confirmado) sigue sin ser legible: se avisa, no se miente.
    throw new GeoError(`Sigue pendiente por: ${out.reasons.join(", ")}`, 409);
  }
  return { ...out, confirmed_postal_code: norm ?? delivery.confirmed_postal_code };
}

// Bandeja de pendientes. El chofer nunca la ve.
async function listPending(db, { limit = 200 } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking, d.nombre_fantasia AS store, d.nombre_destinatario AS receiver,
            d.direccion, d.codigo_postal, d.confirmed_postal_code, d.postal_code_norm, d.localidad, d.provincia,
            d.delivery_latitude, d.delivery_longitude, d.tipo_envio,
            ds.ops_status, ds.geo_status, ds.created_at
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.geo_status = 'pending'
        AND ds.ops_status <> ALL($2::text[])
      ORDER BY ds.created_at NULLS LAST, d.id
      LIMIT $1`,
    [Math.min(Number(limit) || 200, 1000), CLOSED_OPS]
  );
  return rows.map((r) => ({ ...r, reasons: evaluateGeo(r).reasons }));
}

// La otra anomalía: el envío está bien ubicado y lo que falta es la fila en
// el catálogo. Se agrupa por código para que se resuelva de a uno.
async function listUnknownPostalCodes(db) {
  const { rows } = await db.query(
    `SELECT d.postal_code_norm AS code, COUNT(*)::int AS deliveries,
            MIN(d.localidad) AS localidad, MIN(d.provincia) AS provincia
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.postal_codes pc ON pc.code = d.postal_code_norm
      WHERE d.postal_code_norm IS NOT NULL
        AND pc.code IS NULL
        AND ds.ops_status <> ALL($1::text[])
      GROUP BY d.postal_code_norm
      ORDER BY COUNT(*) DESC, d.postal_code_norm`,
    [CLOSED_OPS]
  );
  return rows;
}

// Agrega un código al catálogo geográfico. No toca tarifas ni cobertura: eso
// lo carga a mano quien define tarifas, después de cruzar con la cobertura Flex.
async function addPostalCode(db, code) {
  const norm = normalizePostalCode(code);
  if (!norm) throw new GeoError(`Código postal inválido: ${code}`);
  await db.query(`INSERT INTO public.postal_codes (code) VALUES ($1) ON CONFLICT DO NOTHING`, [norm]);
  return norm;
}

/* ---------- ubicación de las tiendas ---------- */

// Definición del 9-sep: mientras Admin no valide, el Seller escribe; una vez
// validada por Admin, lo que manda el Seller queda como PROPUESTA y la
// ubicación vigente no se mueve. Siempre queda quién y cuándo.
//
// Devuelve { applied, proposed, store }.
async function setStoreLocation(db, storeId, { latitude, longitude, postal_code = null, role, actor = null } = {}) {
  if (role !== "admin" && role !== "seller") throw new GeoError(`rol inválido: ${role}`);
  const lat = num(latitude);
  const lng = num(longitude);
  if (lat === null || lng === null) throw new GeoError("Coordenadas requeridas");
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new GeoError("Coordenadas fuera de rango");

  const { rows } = await db.query(
    `SELECT id::int AS id, geo_confirmed_role FROM public.store_data WHERE id = $1 FOR UPDATE`,
    [storeId]
  );
  if (!rows.length) throw new GeoError(`La tienda ${storeId} no existe`, 404);

  const norm = postal_code === null || postal_code === undefined ? null : normalizePostalCode(postal_code);
  if (postal_code && !norm) throw new GeoError(`Código postal ilegible: ${postal_code}`);

  const lockedByAdmin = rows[0].geo_confirmed_role === "admin";
  if (lockedByAdmin && role === "seller") {
    await db.query(
      `UPDATE public.store_data
          SET geo_proposed_latitude = $2, geo_proposed_longitude = $3,
              geo_proposed_at = NOW(), geo_proposed_by = $4, updated_at = NOW()
        WHERE id = $1`,
      [storeId, lat, lng, actor]
    );
    return { applied: false, proposed: true, store: await getStoreLocation(db, storeId) };
  }

  await db.query(
    `UPDATE public.store_data
        SET latitude = $2, longitude = $3,
            codigo_postal = COALESCE($4::numeric, codigo_postal),
            postal_code_norm = COALESCE($5, postal_code_norm),
            geo_confirmed_at = NOW(), geo_confirmed_by = $6, geo_confirmed_role = $7,
            geo_proposed_latitude = NULL, geo_proposed_longitude = NULL,
            geo_proposed_at = NULL, geo_proposed_by = NULL,
            updated_at = NOW()
      WHERE id = $1`,
    [storeId, lat, lng, norm, norm, actor, role]
  );
  return { applied: true, proposed: false, store: await getStoreLocation(db, storeId) };
}

// Admin acepta o descarta la propuesta del Seller.
async function reviewStoreLocation(db, storeId, { accept, actor = null } = {}) {
  const { rows } = await db.query(
    `SELECT geo_proposed_latitude AS lat, geo_proposed_longitude AS lng
       FROM public.store_data WHERE id = $1 FOR UPDATE`,
    [storeId]
  );
  if (!rows.length) throw new GeoError(`La tienda ${storeId} no existe`, 404);
  if (rows[0].lat === null || rows[0].lng === null) throw new GeoError("La tienda no tiene una propuesta pendiente", 409);

  if (!accept) {
    await db.query(
      `UPDATE public.store_data
          SET geo_proposed_latitude = NULL, geo_proposed_longitude = NULL,
              geo_proposed_at = NULL, geo_proposed_by = NULL, updated_at = NOW()
        WHERE id = $1`,
      [storeId]
    );
    return { accepted: false, store: await getStoreLocation(db, storeId) };
  }
  const out = await setStoreLocation(db, storeId, {
    latitude: rows[0].lat, longitude: rows[0].lng, role: "admin", actor,
  });
  return { accepted: true, store: out.store };
}

async function getStoreLocation(db, storeId) {
  const { rows } = await db.query(
    `SELECT id::int AS id, nombre_fantasia, direccion, codigo_postal, postal_code_norm,
            latitude, longitude, geo_confirmed_at, geo_confirmed_by, geo_confirmed_role,
            geo_proposed_latitude, geo_proposed_longitude, geo_proposed_at, geo_proposed_by
       FROM public.store_data WHERE id = $1`,
    [storeId]
  );
  return rows[0] ?? null;
}

module.exports = {
  GEO_STATUS, GEO_SOURCES, GeoError,
  normalizePostalCode, evaluateGeo, geoFieldsFor,
  recompute, fetchMlAddress, applyMlAddress, resolveManually, listPending, listUnknownPostalCodes, addPostalCode,
  setStoreLocation, reviewStoreLocation, getStoreLocation,
};
