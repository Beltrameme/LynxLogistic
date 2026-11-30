// Reglas compartidas entre el alta por External API (current/seller/
// external.js) y el alta manual Admin/Seller (current/delivery/
// delivery.js) -- ver "LYNX — unificación External API/Admin/Seller".
// Antes vivían duplicadas (o solo existían en external.js y el alta
// manual directamente no las tenía). Esta es la ÚNICA fuente de verdad
// para las tres: quien la cambie, la cambia para los dos orígenes a la
// vez, nunca hay forma de que diverjan.

function esTextoConContenido(valor) {
  return typeof valor === "string" && valor.trim().length > 0;
}

// ¿Esta Account pertenece a esta Store y está activa? Antes era
// cuentaValidaParaStore(), privada de external.js -- misma query, mismo
// nombre más genérico porque ahora la llaman dos rutas distintas.
async function accountBelongsToStore(db, storeId, accountId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.store_has_accounts sha
       JOIN public.account_data a ON a.id = sha.account_id
      WHERE sha.store_id = $1 AND sha.account_id = $2 AND a.active = TRUE
        -- La cuenta «LightData» es interna de la integración: no se cargan
        -- envíos a mano en ella (ni desde el panel ni por la API externa).
        AND a.provider IS DISTINCT FROM 'lightdata'
      LIMIT 1`,
    [storeId, accountId]
  );
  return rows.length > 0;
}

// cantidad_bultos: ausente/null/"" -> 1 (compatibilidad retroactiva, nunca
// un requisito nuevo); si viene, tiene que ser un entero entre 1 y
// MAX_BULTOS. El tope evita que un envío pida miles de etiquetas en cada
// descarga (labelService genera una por bulto) y el error crudo de la
// columna SMALLINT.
const MAX_BULTOS = 100;
function normalizeCantidadBultos(raw) {
  const provisto = raw !== undefined && raw !== null && raw !== "";
  const value = provisto ? Number(raw) : 1;
  const valid = Number.isInteger(value) && value > 0 && value <= MAX_BULTOS;
  return { value, valid };
}

// importe_cobranza: ausente/null/"" -> null (no hay cobranza, nunca se
// fuerza a 0); si viene, tiene que ser un número >= 0. Nunca decide el
// precio del envío -- eso es siempre resolvePrice(), nunca este campo.
// Tope: delivery_financials.importe_cobranza es NUMERIC(12,2).
const MAX_IMPORTE_COBRANZA = 9999999999.99;
function normalizeImporteCobranza(raw) {
  const provisto = raw !== undefined && raw !== null && raw !== "";
  const value = provisto ? Number(raw) : null;
  const valid = !provisto || (Number.isFinite(value) && value >= 0 && value <= MAX_IMPORTE_COBRANZA);
  return { value, valid };
}

// Fase 0.5-C ("LYNX — Master Plan: External API 2.0"): límites y formatos
// para los campos de texto libre que la External API recibe directamente de
// un integrador externo, sin pasar por ningún formulario propio que ya los
// acote. Los límites de largo son los de la COLUMNA REAL en `deliveries`
// (VARCHAR(255) para la mayoría, VARCHAR(40) para telefono_destinatario) --
// sin este chequeo, un valor más largo no se rechaza con un 400 claro, lo
// rechaza Postgres con un "value too long for type character varying" que
// hoy termina en un 500 genérico en vez de un error utilizable por software.
// Solo se usan en external.js -- delivery.js (alta manual Admin/Seller) no
// los importa, así que ese flujo queda exactamente igual.
const MAX_LENGTHS = {
  nombre_destinatario: 255,
  comentario_destino: 255,
  direccion: 255,
  aditional_notes: 255,
  localidad: 255,
  provincia: 255,
  telefono_destinatario: 40,
  external_reference: 500,
};

function exceedsMaxLength(field, value) {
  const max = MAX_LENGTHS[field];
  if (!max || value === null || value === undefined) return false;
  return String(value).length > max;
}

// Teléfono: campo opcional (ausente sigue siendo válido). No exige una
// cantidad fija de dígitos ni un prefijo de país -- una Store puede operar
// en cualquier país -- solo rechaza lo que claramente no es un teléfono:
// caracteres fuera de dígitos/espacios/+/-/paréntesis, o muy pocos/demasiados
// dígitos para ser un número real.
function isValidPhoneIfProvided(raw) {
  if (!esTextoConContenido(raw)) return true;
  const s = String(raw).trim();
  if (!/^[0-9+\-\s()]+$/.test(s)) return false;
  const digitCount = s.replace(/[^0-9]/g, "").length;
  return digitCount >= 6 && digitCount <= 15;
}

// Coordenadas: igual que hoy en toda la plataforma (ver
// geoService.evaluateGeo/toPoint), ausentes o en 0 significan "sin
// coordenadas" -- Mercado Libre también manda 0/0 cuando la dirección viene
// protegida, nunca se rechaza por eso. Lo que SÍ es un dato inválido real es
// un valor presente, no-cero, que no sea un número o que esté fuera del
// rango físico posible (-90..90 lat, -180..180 lng) -- hoy ese valor se
// guarda igual en delivery_latitude/delivery_longitude (DOUBLE PRECISION,
// sin ningún CHECK) sin ninguna verificación, o si no es numérico, el INSERT
// directamente le falla a Postgres con un error de tipo en vez de un 400
// claro.
function isValidCoordinateIfProvided(raw, { min, max }) {
  if (raw === null || raw === undefined || raw === "") return true;
  const n = Number(raw);
  if (!Number.isFinite(n)) return false;
  if (n === 0) return true;
  return n >= min && n <= max;
}

function isValidLatitudeIfProvided(raw) {
  return isValidCoordinateIfProvided(raw, { min: -90, max: 90 });
}

function isValidLongitudeIfProvided(raw) {
  return isValidCoordinateIfProvided(raw, { min: -180, max: 180 });
}

// Integración con el MVP operativo: `tipo_envio` no es un rótulo cosmético --
// 'flex' es la marca real de que un envío llegó por la logística propia de
// Mercado Libre (routeService.js, dayService.js, resolveScan.js y
// receiveService.js todos ramifican custodia/recepción/sincronización con ML
// específicamente por `tipo_envio = 'flex'`). Un integrador externo mandando
// `tipo_envio: "flex"` en el body haría pasar un envío propio por un Flex
// real, contaminando esa lógica y las métricas de Liquidaciones Flex. La
// Store sí puede declarar su propio canal libre (ver external.js) -- lo
// único reservado es exactamente este valor, no una lista blanca de todos
// los `tipo_envio` posibles (eso rompería canales legítimos que hoy ya usa
// el alta manual).
const RESERVED_TIPO_ENVIO = ["flex"];

function isReservedTipoEnvio(raw) {
  if (!esTextoConContenido(raw)) return false;
  return RESERVED_TIPO_ENVIO.includes(raw.trim().toLowerCase());
}

module.exports = { MAX_BULTOS, MAX_IMPORTE_COBRANZA,
  esTextoConContenido,
  accountBelongsToStore,
  normalizeCantidadBultos,
  normalizeImporteCobranza,
  exceedsMaxLength,
  isValidPhoneIfProvided,
  isValidLatitudeIfProvided,
  isValidLongitudeIfProvided,
  isReservedTipoEnvio,
};
