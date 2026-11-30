"use strict";
// Única puerta de lectura de envíos de la Torre de control. El resto del
// módulo (logic, zones, shipping) solo conoce el formato normalizado que
// devuelve toTowerShipment(): ningún otro archivo de la Torre sabe que hoy
// los datos salen de legacy.envios ni cómo se llaman sus columnas.
//
// Para cambiar de fuente (otra tabla, la asignación propia de Lynx, la API
// de Lightdata directa) alcanza con reemplazar este archivo manteniendo el
// contrato de readShipmentsForDay() y toTowerShipment().
//
// A propósito NO se usa `fecha_asignacion`: el poller actual no la recibe
// (ver lightdata.repository.js, POLLER_FIELDS), Lightdata no tiene un
// estado "Asignado" y nadie guarda los cambios de chofer. El día se arma
// con lo que sí existe (ver buildDashboard en controlTower.logic.js):
//   - colectados ese día (`fecha_colecta`);
//   - con movimiento ese día (`fecha_estado`): salieron a reparto (escaneo
//     Flex o el paso automático a "En camino" de las 17 h), se entregaron o
//     fallaron, aunque se hayan colectado antes;
//   - solo para hoy, la carga activa con chofer de colectas anteriores
//     (en camino, pendiente o reprogramado por meli, sin movimiento hoy);
//   - solo para hoy, lo que sigue en el depósito de Larrazábal (asignado a
//     sus usuarios de Lightdata o "En espera") de colectas anteriores.
// El chofer es siempre el asignado actualmente en Lightdata.
const { pool } = require("../../config/database");
const { addDaysToKey, parseFechaEstado } = require("../performance/performance.periods");
const { DEFAULT_HOT_PATH_DAYS_BACK } = require("../lightdata/lightdataJob");
// Mismo criterio que Liquidaciones: total_cobranza es TEXT; si no es un
// número válido no hay cobro (null), nunca 0.
const { parseCobranza } = require("../liquidaciones/pricing.service");

// Los textos que ve el operador salen de acá: si cambia la fuente o el
// criterio (por ejemplo, a la asignación propia de Lynx), la pantalla
// cambia sin tocar el frontend.
//
// carryoverDaysBack: hasta cuántos días atrás se busca carga activa. Es la
// ventana que el poller sigue actualizando, leída igual que en server/index.js;
// más atrás el estado de legacy.envios queda congelado y ya no dice nada del
// presente. No es una regla de negocio de la Torre.
function pollerDaysBack(env = process.env) {
  return Number(env.LIGHTDATA_POLLER_DAYS_BACK) || DEFAULT_HOT_PATH_DAYS_BACK;
}

const SOURCE = Object.freeze({
  name: "legacy.envios / sincronización Lightdata",
  operationalDateField: "fecha_colecta",
  operationalDateLabel: "Fecha de colecta",
  countLabel: "Envíos",
  scopeDescription:
    "Envíos del día: colectados hoy, los que se movieron hoy (salieron a reparto, se entregaron o fallaron) y los que siguen en camino o pendientes con un chofer desde días anteriores. Lo que está en el depósito de Larrazábal se muestra aparte. El chofer es el asignado actualmente en Lightdata; no es la fecha de asignación.",
  carryoverDaysBack: pollerDaysBack(),
  // Logísticas tercerizadas (cubren áreas más grandes): sus alertas
  // geográficas usan un límite mayor. Nombre o usuario de Lightdata, sin
  // espacios ni mayúsculas; la misma lista que la Torre original.
  logisticsDrivers: Object.freeze([
    "laplata",
    "laplatalaplata",
    "auraflex",
    "adrianfea",
    "danielamambrin",
    "marianelavillarreal",
    "marianelavillareal",
    "lourdescorrea",
    "marcelojaimes",
    "ignaciocejas",
  ]),
});

const MAX_ROWS = 50000;

// Mismos dos formatos que reconoce parseFechaEstado (ISO y DMY con '/' o
// '-'), normalizados a "YYYY-MM-DD" solo con funciones de texto: nunca un
// cast a timestamp sobre texto libre (ver performance.repository.js).
// `^\s*` acepta espacios iniciales, igual que el trim() del parser en JS.
function dateKeySql(field) {
  return `COALESCE(
  substring(${field} from '^\\s*(\\d{4}-\\d{2}-\\d{2})'),
  (regexp_match(${field}, '^\\s*(\\d{1,2})[/-](\\d{1,2})[/-](\\d{4})'))[3] || '-' ||
  lpad((regexp_match(${field}, '^\\s*(\\d{1,2})[/-](\\d{1,2})[/-](\\d{4})'))[2], 2, '0') || '-' ||
  lpad((regexp_match(${field}, '^\\s*(\\d{1,2})[/-](\\d{1,2})[/-](\\d{4})'))[1], 2, '0'))`;
}

// Prefiltro laxo de estados activos (en camino o pendientes) para la carga
// de días anteriores. La lógica vuelve a clasificar cada fila: esto solo
// acota el volumen, nunca decide una inclusión. Entre palabras acepta
// cualquier separador, como normalizeText ("En-camino", "EN_CAMINO", "En  camino").
const SEP = "[^A-Za-z0-9]+";
const words = (...parts) => parts.join(SEP);
const ACTIVE_STATUS_PATTERN = [
  words("EN", "CAMINO"),
  words("EN", "TR[AÁ]NSITO"),
  words("OUT", "FOR", "DELIVERY"),
  words("EN", "ESPERA"),
  "PENDIENT",
  "ASIGNAD",
  words("A", "DESPACHAR"),
  words("A", "COLECTAR"),
  words("EN", "DEP[OÓ]SITO"),
  "RETIRAD",
  words("EN", "PLANTA"),
  `${words("REPROGRAMAD[OA]", "POR")}${SEP}(MELI|MERCADO[^A-Za-z0-9]*LIBRE|ML|(EL${SEP})?COMPRADOR)`,
].join("|");

// Usuarios de Lightdata que representan el depósito (Larrazábal; Bermúdez y
// Yerbal se usan para diferenciar repartos): un envío asignado a uno de ellos
// no salió a reparto o volvió. Entran las cuentas de depósito de esos lugares
// y sus variantes (larrazabaldeposito, cierrachoferbermudez, depositoyerbal,
// larrazabal2...) y "enviosenespera"; no un chofer cuyo usuario solo contenga
// el nombre (juanbermudez). Araoz es otro lugar físico y no se incluye. Se
// compara con lower(btrim(...)), igual que los choferes.
const DEPOT_USER_PATTERN =
  "^(cierra_?chofer|deposito)?_?(larrazabal|bermudez|yerbal)[0-9]*_?(deposito)?$|^enviosenespera$";
const DEPOT_USER_REGEX = new RegExp(DEPOT_USER_PATTERN);
// Estados que cierran el envío: ya no está en el depósito.
const FINISHED_STATUS_PATTERN = "^\\s*(ENTREGAD|DELIVERED|CANCELAD|ANULAD|DEVUELT)";
const WAITING_STATUS_PATTERN = words("EN", "ESPERA");

function text(value) {
  return value === null || value === undefined ? "" : String(value);
}

// Cambios y retiros: la operación los carga en Lightdata con "cambio" o
// "retiro" en el tracking (mismo criterio que la Torre original); ningún otro
// campo del sync los distingue.
function managementType(tracking) {
  if (/CAMBIO/i.test(tracking)) return "exchange";
  if (/RETIRO/i.test(tracking)) return "pickup";
  return null;
}

// Mismo criterio que Liquidaciones para comparar usuarios de Lightdata:
// lower(btrim(...)).
function usernameKey(value) {
  return text(value).trim().toLowerCase();
}

// "NECESITA_IDENTIDAD" es el marcador que deja importDriverIdentity.js
// cuando todavía no se conoce el nombre real: no es un nombre.
function fullName(firstName, lastName) {
  const part = (value) => {
    const clean = text(value).trim().replace(/\s+/g, " ");
    return clean.toUpperCase() === "NECESITA_IDENTIDAD" ? "" : clean;
  };
  return [part(firstName), part(lastName)].filter(Boolean).join(" ");
}

// Lightdata solo informa el usuario con el que el chofer entra a su app
// (`cadete`). El nombre y apellido salen de los choferes de Lynx, que
// guardan ese usuario en driver_data.lightdata_username y, si usaron más de
// uno, en driver_legacy_alias: el mismo cruce que usa Liquidaciones.
// Devuelve Map<usuario normalizado, { driverId, name }>.
async function readDriverDirectory(db) {
  const directory = new Map();
  const add = (rows) => {
    for (const row of rows) {
      const key = usernameKey(row.username);
      if (!key || directory.has(key)) continue;
      directory.set(key, { driverId: row.driver_id, name: fullName(row.first_name, row.last_name) });
    }
  };
  const { rows } = await db.query(`
    SELECT dd.id AS driver_id, dd.lightdata_username AS username, u.first_name, u.last_name
    FROM public.driver_data dd
    JOIN public.users u ON u.id = dd.user_id
    WHERE dd.active IS DISTINCT FROM false AND NULLIF(btrim(dd.lightdata_username), '') IS NOT NULL`);
  add(rows);
  try {
    const aliases = await db.query(`
      SELECT a.driver_id, a.lightdata_username AS username, u.first_name, u.last_name
      FROM public.driver_legacy_alias a
      JOIN public.driver_data dd ON dd.id = a.driver_id
      JOIN public.users u ON u.id = dd.user_id
      WHERE dd.active IS DISTINCT FROM false`);
    add(aliases.rows);
  } catch (error) {
    // 42P01: la tabla de alias todavía no existe en esa base (sin migrar).
    if (error.code !== "42P01") throw error;
  }
  return directory;
}

// Fila de legacy.envios -> envío de la Torre. Función pura. Con el
// directorio, el chofer se identifica por su id de Lynx (unifica alias) y se
// muestra con nombre y apellido; sin vínculo, se muestra el usuario de
// Lightdata para no esconder sus envíos. Una cuenta de depósito es depósito
// aunque esté vinculada a un chofer de Lynx.
function toTowerShipment(row, directory = new Map()) {
  const key = row.lightdata_id
    ? `ld:${text(row.lightdata_empresa_id)}:${row.lightdata_id}`
    : row.numero_tracking
      ? `tracking:${row.numero_tracking}`
      : null;
  const driver = directory.get(usernameKey(row.cadete));
  return {
    key,
    tracking: text(row.numero_tracking || row.lightdata_id),
    driverUsername: text(row.cadete),
    driverName: driver?.name || text(row.cadete),
    driverKey: driver ? `driver:${driver.driverId}` : null,
    depotAssigned: DEPOT_USER_REGEX.test(usernameKey(row.cadete)),
    status: text(row.estado),
    mlStatus: text(row.estado_ml),
    mlSubstatus: text(row.subestado_ml),
    origin: text(row.origen),
    turbo: text(row.turbo),
    client: text(row.nombre_fantasia || row.razon_social),
    address: text(row.direccion),
    locality: text(row.localidad),
    province: text(row.provincia),
    postalCode: text(row.cp),
    zoneHint: text(row.zonas || row.zona),
    latitude: text(row.latitud),
    longitude: text(row.longitud),
    operationalDate: text(row.fecha_colecta),
    stateDate: text(row.fecha_estado),
    syncedAt: row.last_synced_at || null,
    collection: parseCobranza(row.total_cobranza),
    management: managementType(text(row.numero_tracking)),
    // Para el aviso al chofer de cambios, retiros y cobros.
    recipient: text(row.nombre_destinatario),
    recipientPhone: text(row.tel_destinatario),
  };
}

// Tope de la lectura en el propio Postgres: una consulta trabada se cancela
// (statement_timeout) en vez de dejar la pantalla esperando y la conexión
// ocupada. Se aplica en una transacción de solo lectura para no tocar el
// resto de las conexiones del pool.
const STATEMENT_TIMEOUT_MS = 20000;

async function readOnly(db, fn) {
  const client = await db.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    // 57014: cancelada por statement_timeout.
    if (error.code === "57014") {
      const timeout = new Error("La lectura de envíos tardó demasiado. Probá actualizar en unos segundos.");
      timeout.status = 503;
      throw timeout;
    }
    throw error;
  } finally {
    client.release();
  }
}

// Para un día pasado, el estado de cada envío al cierre de ese día sale del
// historial que guarda el poller (legacy.envios_estado_historial, solo
// source='poller', como enviosEstadoHistorial.repository.js): la última
// transición con fecha de Lightdata hasta ese día. Un envío sin historial
// hasta ese día (la tabla arranca cuando se activó el poller) queda con su
// estado actual. El chofer sigue siendo el actual: el historial no guarda
// asignaciones.
const HISTORY_TABLE = "legacy.envios_estado_historial";

async function historyAvailable(client) {
  const { rows } = await client.query(`SELECT to_regclass('${HISTORY_TABLE}') IS NOT NULL AS available`);
  return Boolean(rows[0]?.available);
}

function stateAtEndOfDay(historyRows, dateKey) {
  let latest = null;
  let latestKey = "";
  // Las filas llegan por orden de observación: ante la misma fecha gana la última vista.
  for (const row of historyRows) {
    const parsed = parseFechaEstado(row.fecha_estado);
    if (!parsed || parsed.dateKey > dateKey) continue;
    const time = parsed.hour === null ? "" : `${String(parsed.hour).padStart(2, "0")}:${String(parsed.minute).padStart(2, "0")}`;
    const key = `${parsed.dateKey} ${time}`;
    if (key >= latestKey) {
      latest = row;
      latestKey = key;
    }
  }
  return latest;
}

async function applyHistory(client, rows, dateKey) {
  const ids = rows.map((row) => row.lightdata_id).filter((id) => id !== null && id !== undefined);
  if (!ids.length) return rows.map((row) => ({ row, fromHistory: false }));
  const { rows: history } = await client.query(
    `SELECT lightdata_id, estado, estado_ml, fecha_estado
       FROM ${HISTORY_TABLE}
      WHERE source = 'poller' AND lightdata_id = ANY($1::bigint[]) AND ${dateKeySql("fecha_estado")} <= $2
      ORDER BY lightdata_id, observed_at, id`,
    [ids, addDaysToKey(dateKey, 1)],
  );
  const byId = new Map();
  for (const entry of history) {
    const key = String(entry.lightdata_id);
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(entry);
  }
  return rows.map((row) => {
    const state = stateAtEndOfDay(byId.get(String(row.lightdata_id)) || [], dateKey);
    if (!state) return { row, fromHistory: false };
    return {
      row: {
        ...row,
        estado: state.estado,
        estado_ml: state.estado_ml,
        fecha_estado: state.fecha_estado,
        // El subestado de ML no tiene historial: solo vale si el estado es el mismo de ahora.
        subestado_ml: state.estado === row.estado ? row.subestado_ml : null,
      },
      fromHistory: true,
    };
  });
}

/// Candidatos del día: colecta o movimiento en [día-1, día+1]; para un día
// pasado, también lo que tuvo una transición ese día según el historial
// (aunque después haya vuelto a moverse); y, si se pide, colectados en la
// ventana del poller que siguen activos con un chofer, en el depósito (sin un
// estado que los cierre) o "En espera". Los márgenes cubren fechas con zona
// horaria explícita que en Argentina cambian de día; el recorte exacto lo
// hace la lógica con parseFechaEstado. Solo lectura y parametrizado.
function shipmentsSql({ withHistory }) {
  const movedThatDay = withHistory
    ? `OR lightdata_id IN (
         SELECT lightdata_id FROM ${HISTORY_TABLE}
          WHERE source = 'poller' AND ${dateKeySql("fecha_estado")} BETWEEN $1 AND $2)`
    : "";
  return `
    SELECT lightdata_id, lightdata_empresa_id, numero_tracking, cadete, estado, estado_ml, subestado_ml,
      fecha_colecta, fecha_estado, origen, turbo,
      nombre_fantasia, razon_social, direccion, localidad, provincia, cp, zonas, zona,
      latitud, longitud, last_synced_at, total_cobranza, nombre_destinatario, tel_destinatario
    FROM legacy.envios
    WHERE ${dateKeySql("fecha_colecta")} BETWEEN $1 AND $2
       OR ${dateKeySql("fecha_estado")} BETWEEN $1 AND $2
       ${movedThatDay}
       OR ($4::boolean
           AND ${dateKeySql("fecha_colecta")} BETWEEN $5 AND $2
           AND ((NULLIF(btrim(cadete), '') IS NOT NULL
                 AND COALESCE(NULLIF(btrim(estado), ''), estado_ml, '') ~* $6)
             OR (lower(btrim(cadete)) ~ $7
                 AND COALESCE(NULLIF(btrim(estado), ''), estado_ml, '') !~* $8)
             OR COALESCE(NULLIF(btrim(estado), ''), estado_ml, '') ~* $9))
    ORDER BY last_synced_at DESC NULLS LAST, lightdata_id DESC NULLS LAST, numero_tracking
    LIMIT $3`;
}

// Devuelve los envíos ya normalizados; `stateFromHistory` marca los que
// tomaron el estado del historial (solo en días pasados).
async function readShipmentsForDay(dateKey, { includeCarryover = false, includeHistory = false, db = pool } = {}) {
  const read = await readOnly(db, async (client) => {
    const withHistory = includeHistory && (await historyAvailable(client));
    const { rows } = await client.query(shipmentsSql({ withHistory }), [
      addDaysToKey(dateKey, -1),
      addDaysToKey(dateKey, 1),
      MAX_ROWS + 1,
      Boolean(includeCarryover),
      addDaysToKey(dateKey, -(SOURCE.carryoverDaysBack + 1)),
      ACTIVE_STATUS_PATTERN,
      DEPOT_USER_PATTERN,
      FINISHED_STATUS_PATTERN,
      WAITING_STATUS_PATTERN,
    ]);
    // No entregar un panel parcial que parezca completo.
    if (rows.length > MAX_ROWS) {
      const error = new Error(
        "El día seleccionado supera el límite de lectura de la torre. Se requiere ajustar la consulta antes de mostrar totales completos.",
      );
      error.status = 422;
      throw error;
    }
    return withHistory ? applyHistory(client, rows, dateKey) : rows.map((row) => ({ row, fromHistory: false }));
  });
  // Los nombres son de presentación: si el directorio falla, la Torre sigue
  // con los usuarios de Lightdata en vez de dejar de mostrar envíos.
  let directory = new Map();
  try {
    directory = await readDriverDirectory(db);
  } catch (error) {
    console.warn(
      "[Torre de control] No se pudieron leer los nombres de choferes; se muestran usuarios de Lightdata:",
      error.message,
    );
  }
  return read.map(({ row, fromHistory }) => ({ ...toTowerShipment(row, directory), stateFromHistory: fromHistory }));
}

module.exports = {
  SOURCE,
  MAX_ROWS,
  pollerDaysBack,
  ACTIVE_STATUS_PATTERN,
  DEPOT_USER_PATTERN,
  FINISHED_STATUS_PATTERN,
  WAITING_STATUS_PATTERN,
  readShipmentsForDay,
  readDriverDirectory,
  toTowerShipment,
};
