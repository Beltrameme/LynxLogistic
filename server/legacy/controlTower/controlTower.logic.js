"use strict";
// Lógica pura de la Torre: recibe envíos ya normalizados por
// controlTower.source.js y arma el tablero. No conoce la fuente ni sus
// columnas, no toca la base ni modifica asignaciones. Calcula las alertas
// geográficas (controlTower.geo.js); la inactividad se mide en la pantalla.

const { parseFechaEstado, isValidDateKey, addDaysToKey } = require("../performance/performance.periods");
const { matchesShippingType } = require("../performance/performance.shipping");
const { classifyTowerShipping } = require("./controlTower.shipping");
const { classifyZone } = require("./controlTower.zones");
const { normalizeText } = require("./controlTower.text");
const { zoneFromDriver, detectGeoAlerts } = require("./controlTower.geo");

// Nombre o usuario sin espacios ni mayúsculas, para comparar con listas de la fuente.
const compactName = (value) => normalizeText(value).replace(/ /g, "").toLowerCase();

const ZONES = ["CABA", "NORTE", "SUR", "OESTE", "Sin clasificar"];
const STATUS_LABELS = {
  delivered: "Entregado",
  inTransit: "En camino",
  pending: "Pendiente",
  incident: "Incidencia",
  delayed: "En camino (por Meli)",
  rescheduled: "Reprogramado por comprador",
  cancelled: "Cancelado",
  other: "Otro estado",
};

function statusText(shipment) {
  return normalizeText(String(shipment.status || "").trim() || shipment.mlStatus);
}

// El estado operativo de Lightdata tiene prioridad; ML sólo completa un vacío.
// No usar includes('entreg'): 'NO ENTREGADO' no representa una entrega.
// normalizeText ya convirtió '_' y cualquier otro separador en un espacio:
// los patrones se escriben sobre ese texto normalizado.
// Reprogramaciones (van antes de la regla de incidencias, que las tomaría
// por contener "REPROGRAM"):
//   - "En camino reprogramado": pese al nombre, no está en reparto. Es lo que
//     Mercado Libre marca como reprogramado por el comprador (buyer_rescheduled);
//     ese dato de ML llega más tarde, así que no se espera a tenerlo.
//   - "Reprogramado por meli": Mercado Libre lo marca solo, desde las 23 h
//     aprox., cuando el envío quedó demorado; afecta la reputación.
//   - "Reprogramado por el comprador": el comprador cambió la fecha; no es
//     una falla de la operación.
// "Retirado" y "En planta de procesamiento" (1 y 2) son pasos previos a la
// salida: en el día la operación los pasa en masa a "En camino al
// destinatario", así que cuentan como pendientes.
function classifyStatus(shipment) {
  const status = statusText(shipment);
  if (/^EN CAMINO REPROGRAMAD/.test(status)) return "rescheduled";
  if (/REPROGRAMAD[OA] POR (MELI|MERCADO ?LIBRE|ML)\b/.test(status)) return "delayed";
  if (/REPROGRAMAD[OA] POR (EL )?COMPRADOR/.test(status)) return "rescheduled";
  if (/REPROGRAM|AUSENTE|NADIE|NO ENTREGAD|DEMORAD|RECHAZAD/.test(status)) return "incident";
  if (/CANCEL|ANULAD/.test(status)) return "cancelled";
  if (/^(ENTREGADO|ENTREGADA)\b|^DELIVERED$/.test(status)) return "delivered";
  if (/EN CAMINO|EN TRANSITO|OUT FOR DELIVERY/.test(status)) return "inTransit";
  if (/EN ESPERA|PENDIENT|ASIGNAD|A DESPACHAR|A COLECTAR|EN DEPOSITO|RETIRAD|EN PLANTA/.test(status)) return "pending";
  return "other";
}

function isWaitingStatus(shipment) {
  return /EN ESPERA/.test(statusText(shipment));
}

// Entregado, cancelado o devuelto al cliente: el envío ya no está en el depósito.
function isFinished(shipment, status) {
  return status === "delivered" || status === "cancelled" || /^DEVUELT/.test(statusText(shipment));
}

// Una fecha sin hora queda sin hora (no "00:00"): el recorrido y la última
// entrega no deben inventar una visita a medianoche.
function parseDate(raw) {
  const text = String(raw || "").trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const parsed = parseFechaEstado(dateOnly ? `${text} 00:00:00` : text);
  if (!parsed || !isValidDateKey(parsed.dateKey)) return null;
  if (dateOnly) return { ...parsed, hour: null, minute: null };
  if (parsed.hour !== null && (parsed.hour < 0 || parsed.hour > 23 || parsed.minute < 0 || parsed.minute > 59))
    return null;
  return parsed;
}

// "Sin asignar" y "operación interna" se detectan por el usuario de
// Lightdata; el depósito (Larrazábal / Bermúdez) lo marca la fuente (depotAssigned).
// Un chofer se agrupa por su id de Lynx cuando la fuente lo vinculó (así sus
// alias son una sola fila) y, si no, por el usuario.
function driverIdentity(shipment) {
  const username = String(shipment.driverUsername ?? shipment.driverName ?? "")
    .trim()
    .replace(/\s+/g, " ");
  const key = normalizeText(username);
  if (shipment.depotAssigned) return { id: "__depot__", name: "Depósito", kind: "depot", username };
  if (["", "SIN CHOFER", "SIN ASIGNAR", "NO ASIGNADO", "NINGUNO"].includes(key))
    return { id: "__unassigned__", name: "Sin asignar", kind: "unassigned", username: null };
  // Los usuarios internos vienen sin espacios ("cierrachofer...", "...deposito").
  if (/CIERRA ?CHOFER|DEPOSITO/.test(key))
    return { id: "__internal__", name: "Operación interna / depósito", kind: "internal", username };
  const name = String(shipment.driverName || username)
    .trim()
    .replace(/\s+/g, " ");
  // Sin cuenta en Lynx, el usuario exacto (sin mayúsculas) lo identifica, igual
  // que el cruce con el directorio: "juan.perez" y "juan_perez" son distintos.
  return { id: shipment.driverKey || username.toLowerCase(), name, kind: "driver", username };
}

// collections: envíos con cobro al entregar (no cancelados); los montos van en
// centavos para sumar sin errores de redondeo, como Liquidaciones.
// exchanges / pickups: cambios y retiros (marcados por la fuente).
function emptyCounts() {
  return {
    total: 0,
    delivered: 0,
    inTransit: 0,
    pending: 0,
    waiting: 0,
    incident: 0,
    rejected: 0,
    delayed: 0,
    rescheduled: 0,
    cancelled: 0,
    other: 0,
    flexTotal: 0,
    flexInTransit: 0,
    nonFlexInTransit: 0,
    unknownShipping: 0,
    previousDays: 0,
    flexPreviousDays: 0,
    nonFlexPreviousDays: 0,
    carryover: 0,
    collections: 0,
    collectionCents: 0,
    collectedCents: 0,
    exchanges: 0,
    pickups: 0,
  };
}

function addShipment(counts, shipment) {
  counts.total++;
  counts[shipment.status]++;
  if (shipment.status === "incident" && /RECHAZAD/.test(normalizeText(shipment.rawStatus))) counts.rejected++;
  if (shipment.waiting) counts.waiting++;
  if (shipment.fromPreviousDays) {
    counts.previousDays++;
    if (shipment.shippingUniverse === "FLEX") counts.flexPreviousDays++;
    if (shipment.shippingUniverse === "NON_FLEX") counts.nonFlexPreviousDays++;
  }
  if (shipment.carryover) counts.carryover++;
  if (shipment.shippingUniverse === "FLEX") counts.flexTotal++;
  if (shipment.status === "inTransit" && shipment.shippingUniverse === "FLEX") counts.flexInTransit++;
  if (shipment.status === "inTransit" && shipment.shippingUniverse === "NON_FLEX") counts.nonFlexInTransit++;
  if (shipment.shippingUniverse === "UNKNOWN") counts.unknownShipping++;
  if (shipment.collection > 0 && shipment.status !== "cancelled") {
    const cents = Math.round(shipment.collection * 100);
    counts.collections++;
    counts.collectionCents += cents;
    if (shipment.status === "delivered") counts.collectedCents += cents;
  }
  if (shipment.management === "exchange") counts.exchanges++;
  if (shipment.management === "pickup") counts.pickups++;
}

// Estado del chofer en el día, sobre lo de hoy. Lo reprogramado (por Meli o
// por el comprador) que arrastra de días anteriores se reintenta: cuenta como
// pendiente de salida. Solo un rechazo o una cancelación marcan incidencia;
// una ausencia no.
function driverState(counts, carried) {
  if (counts.inTransit > 0) return "inTransit";
  if (counts.pending > 0 || carried.delayed + carried.rescheduled > 0) return "pending";
  if (counts.cancelled + counts.rejected > 0) return "incident";
  if (counts.other > 0) return "review";
  if (counts.total > 0) return "finished";
  return "idle";
}

// Un chofer o una zona separa lo de hoy (counts) de lo que arrastra de días
// anteriores sin movimiento hoy (carried).
function emptyBucketCounts() {
  return { counts: emptyCounts(), carried: emptyCounts() };
}

function addToBucket(bucket, shipment) {
  addShipment(shipment.carryover ? bucket.carried : bucket.counts, shipment);
}

const bucketTotal = (bucket) => (bucket ? bucket.counts.total + bucket.carried.total : 0);

// La última entrega entre la registrada y este envío. Las fechas llegan como
// "YYYY-MM-DD HH:MM", así que el orden de texto es el orden temporal.
function laterDelivery(current, shipment) {
  if (shipment.status !== "delivered" || !shipment.stateDate) return current;
  return !current || shipment.stateDate > current ? shipment.stateDate : current;
}

function finalize(bucket) {
  return {
    ...bucket,
    progress: bucket.counts.total ? Math.round((bucket.counts.delivered / bucket.counts.total) * 1000) / 10 : 0,
    state: driverState(bucket.counts, bucket.carried),
  };
}

function parseCoordinate(raw, min, max) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const value = Number(String(raw).trim().replace(",", "."));
  return Number.isFinite(value) && value >= min && value <= max ? value : null;
}

// Último día con reparto antes de `dateKey`: el anterior, salvo que sea
// domingo (entonces el sábado).
function previousWorkday(dateKey) {
  const previous = addDaysToKey(dateKey, -1);
  return new Date(`${previous}T12:00:00Z`).getUTCDay() === 0 ? addDaysToKey(dateKey, -2) : previous;
}

function formatParsed(parsed) {
  return `${parsed.dateKey}${parsed.hour === null ? "" : ` ${String(parsed.hour).padStart(2, "0")}:${String(parsed.minute).padStart(2, "0")}`}`;
}

// Qué envíos son "del día" (no es la fecha de asignación, que no existe en
// la fuente actual):
//   - colectados ese día (fecha operativa);
//   - con movimiento ese día (fecha de estado): salieron a reparto, se
//     entregaron o fallaron, aunque se hayan colectado antes;
//   - solo para hoy, la carga activa (en camino, pendiente o reprogramado por
//     meli, que se reintenta) de un chofer,
//     colectada dentro de la ventana que la fuente sigue actualizando
//     (source.carryoverDaysBack) y sin movimiento hoy. Para un día pasado no
//     se calcula: el estado actual no dice qué tenía cada chofer ese día.
//     Lo "en camino" o pendiente solo se arrastra si se movió el último día
//     de reparto: lo más viejo quedó sin cerrar en Lightdata y va a la lista
//     `unclosed`, fuera de los conteos.
// Lo que está en el depósito de Larrazábal (asignado a sus usuarios o "En
// espera", sin entregar, cancelar ni devolver) va al panel `depot`, con el
// mismo arrastre de días anteriores, y no a las zonas de choferes. Lo asignado
// al depósito que ya se cerró solo suma al resumen (quality.depotClosed).
// Un envío de un chofer que ni la localidad ni el CP ubican toma la zona en la
// que ese chofer reparte ese día (zoneFromDriver, marcado con zoneFromDriver).
// El chofer es siempre el actual. `source` describe de dónde salen los
// envíos (ver controlTower.source.js) y se devuelve para que la pantalla no
// tenga que suponerlo.
function buildDashboard(shipments, { date, today, shippingType = "all", source }, now = new Date()) {
  const drivers = new Map();
  const zones = new Map(ZONES.map((zone) => [zone, { zone, ...emptyBucketCounts(), drivers: new Map() }]));
  const summary = emptyCounts();
  // Lo colectado en el día (fecha de colecta), para el Resumen: el número real
  // de hoy, sin lo que se movió hoy ni el arrastre de días anteriores.
  const collected = emptyCounts();
  const collectedExtra = { unassigned: 0, inDepot: 0, drivers: new Set(), activeDrivers: new Set() };
  const depot = { counts: emptyCounts(), shipments: [] };
  const unclosed = [];
  const previousManagements = [];
  const quality = {
    unreadableDates: 0,
    missingCollectionDate: 0,
    unknownZone: 0,
    zoneFromDriver: 0,
    duplicateRows: 0,
    unknownShipping: 0,
    depotClosed: 0,
    // Día pasado: envíos con el estado al cierre de ese día (historial del poller).
    stateFromHistory: 0,
    // Envíos considerados (sin duplicados), para saber qué parte vino del historial.
    shipmentsRead: 0,
  };
  const seen = new Set();
  // Envíos con chofer (u operación interna / sin asignar): se suman después de
  // deducir la zona de los que no tienen, que depende del resto del chofer.
  const assigned = [];
  const carryoverFrom =
    date === today && source?.carryoverDaysBack > 0 ? addDaysToKey(date, -source.carryoverDaysBack) : null;
  const lastWorkday = previousWorkday(date);
  let lastSyncAt = null;
  // Id de respaldo para filas sin lightdata_id ni tracking: un contador propio,
  // único aunque la fila termine en la lista de sin cerrar.
  let anonymousRows = 0;

  for (const input of shipments) {
    const shipping = classifyTowerShipping(input);
    if (!matchesShippingType(shipping, shippingType)) continue;
    const opDate = parseDate(input.operationalDate);
    const stateDate = parseDate(input.stateDate);
    // Sin ninguna fecha legible no se puede ubicar el envío en un día: se
    // informa en vez de usar un criterio no confirmado.
    if (!opDate && !stateDate) {
      quality.unreadableDates++;
      continue;
    }
    const status = classifyStatus(input);
    const { username, ...driver } = driverIdentity(input);
    const inDepot = (driver.kind === "depot" || isWaitingStatus(input)) && !isFinished(input, status);
    const collectedToday = opDate?.dateKey === date;
    const movedToday = stateDate?.dateKey === date;
    // "Reprogramado por meli" (Lightdata lo pone a la noche sobre lo que quedó
    // en "Nadie") se reintenta al día siguiente: es carga del chofer para hoy.
    // Lo reprogramado por el comprador sigue siendo carga del chofer, pero no
    // suma como en reparto.
    const stillActive =
      inDepot ||
      (driver.kind === "driver" &&
        (status === "inTransit" || status === "pending" || status === "delayed" || status === "rescheduled"));
    const carryover =
      !collectedToday &&
      !movedToday &&
      carryoverFrom !== null &&
      stillActive &&
      Boolean(opDate) &&
      opDate.dateKey < date &&
      opDate.dateKey >= carryoverFrom;
    // Cambios, retiros y cobros de un chofer que se cerraron el último día de
    // reparto (entregados, nadie...): no son del día y no suman en nada; van
    // aparte para que "Cambios y cobros" los muestre como de días anteriores.
    // Solo lo que de verdad se cerró: lo que sigue activo no es "de ayer".
    const lastDayManagement =
      !collectedToday &&
      !movedToday &&
      !carryover &&
      !stillActive &&
      driver.kind === "driver" &&
      (input.collection > 0 || Boolean(input.management)) &&
      stateDate?.dateKey === lastWorkday;
    if (!collectedToday && !movedToday && !carryover && !lastDayManagement) continue;
    if (input.key && seen.has(input.key)) {
      quality.duplicateRows++;
      continue;
    }
    if (input.key) seen.add(input.key);
    if (!lastDayManagement) {
      if (!opDate) quality.missingCollectionDate++;
      quality.shipmentsRead++;
      if (input.stateFromHistory) quality.stateFromHistory++;
    }
    const zone = classifyZone(input);
    const latitude = parseCoordinate(input.latitude, -90, 90);
    const longitude = parseCoordinate(input.longitude, -180, 180);
    const hasCoordinates = latitude !== null && longitude !== null && (latitude !== 0 || longitude !== 0);
    const shipment = {
      id: input.key || `row:${anonymousRows++}`,
      tracking: input.tracking || "Sin tracking",
      client: input.client || "Sin cliente",
      address: input.address,
      locality: input.locality,
      postalCode: input.postalCode || "",
      zone,
      rawStatus: input.status || input.mlStatus || "Sin estado",
      status,
      statusLabel: isWaitingStatus(input) ? "En espera" : STATUS_LABELS[status],
      waiting: isWaitingStatus(input),
      shippingUniverse: shipping.universe,
      shippingMode: shipping.mode,
      origin: input.origin || "Sin origen",
      operationalDate: opDate ? formatParsed(opDate) : null,
      stateDate: stateDate ? formatParsed(stateDate) : null,
      latitude: hasCoordinates ? latitude : null,
      longitude: hasCoordinates ? longitude : null,
      fromPreviousDays: Boolean(opDate) && opDate.dateKey < date,
      carryover,
      zoneFromDriver: false,
      collection: input.collection > 0 ? input.collection : null,
      management: input.management || null,
    };
    // Quién recibe y su teléfono, cuando Lightdata los tiene (listas, avisos y
    // direcciones copiadas). Sin dato no viajan, para no agrandar la respuesta.
    if (input.recipient) shipment.recipient = input.recipient;
    if (input.recipientPhone) shipment.recipientPhone = input.recipientPhone;
    if (lastDayManagement) {
      previousManagements.push({ ...shipment, assignedTo: driver.name, driverId: driver.id });
      continue;
    }
    const lastActivity = [opDate?.dateKey, stateDate?.dateKey].filter(Boolean).sort().pop();
    if (carryover && !inDepot && (status === "inTransit" || status === "pending") && lastActivity < lastWorkday) {
      // Con el nombre del directorio (no el usuario de Lightdata) y su id, para
      // que el detalle del chofer también los muestre.
      unclosed.push({
        ...shipment,
        assignedTo: driver.kind === "driver" ? driver.name : input.driverName || input.driverUsername || "Sin chofer",
        ...(driver.kind === "driver" ? { driverId: driver.id } : {}),
      });
      continue;
    }
    if (shipping.universe === "UNKNOWN") quality.unknownShipping++;
    const sync = input.syncedAt && new Date(input.syncedAt);
    if (sync && Number.isFinite(sync.getTime()) && (!lastSyncAt || sync > lastSyncAt)) lastSyncAt = sync;
    addShipment(summary, shipment);
    if (collectedToday) {
      addShipment(collected, shipment);
      if (inDepot) collectedExtra.inDepot++;
      else if (driver.kind === "unassigned") collectedExtra.unassigned++;
      else if (driver.kind === "driver") {
        collectedExtra.drivers.add(driver.id);
        if (status === "inTransit") collectedExtra.activeDrivers.add(driver.id);
      }
    }
    if (inDepot) {
      addShipment(depot.counts, shipment);
      depot.shipments.push({ ...shipment, assignedTo: input.driverName || input.driverUsername || "Sin chofer" });
      continue;
    }
    if (driver.kind === "depot") {
      quality.depotClosed++;
      continue;
    }
    assigned.push({ shipment, driver, username, status });
  }

  const classifiedByDriver = new Map();
  for (const { shipment, driver } of assigned) {
    if (driver.kind !== "driver" || shipment.zone === "Sin clasificar") continue;
    if (!classifiedByDriver.has(driver.id)) classifiedByDriver.set(driver.id, []);
    classifiedByDriver.get(driver.id).push(shipment);
  }
  for (const { shipment, driver } of assigned) {
    if (driver.kind !== "driver" || shipment.zone !== "Sin clasificar") continue;
    const zone = zoneFromDriver(shipment, classifiedByDriver.get(driver.id) || []);
    if (zone) {
      shipment.zone = zone;
      shipment.zoneFromDriver = true;
      quality.zoneFromDriver++;
    }
  }

  for (const { shipment, driver, username, status } of assigned) {
    const { zone } = shipment;
    if (zone === "Sin clasificar") quality.unknownZone++;
    if (!drivers.has(driver.id))
      drivers.set(driver.id, {
        ...driver,
        ...emptyBucketCounts(),
        zones: new Set(),
        usernames: new Set(),
        shipments: [],
        lastDelivery: null,
      });
    const bucket = drivers.get(driver.id);
    addToBucket(bucket, shipment);
    bucket.zones.add(zone);
    if (username) bucket.usernames.add(username);
    bucket.shipments.push(shipment);
    bucket.lastDelivery = laterDelivery(bucket.lastDelivery, shipment);
    const zoneBucket = zones.get(zone);
    addToBucket(zoneBucket, shipment);
    if (!zoneBucket.drivers.has(driver.id))
      zoneBucket.drivers.set(driver.id, { ...driver, ...emptyBucketCounts(), lastDelivery: null });
    const zoneDriver = zoneBucket.drivers.get(driver.id);
    addToBucket(zoneDriver, shipment);
    zoneDriver.lastDelivery = laterDelivery(zoneDriver.lastDelivery, shipment);
  }
  const sortDrivers = (a, b) =>
    b.counts.inTransit - a.counts.inTransit ||
    b.counts.pending - a.counts.pending ||
    a.name.localeCompare(b.name, "es");
  // usernames: los usuarios de Lightdata del chofer, solo para la búsqueda.
  const driverRows = [...drivers.values()]
    .map((b) => finalize({ ...b, zones: [...b.zones], usernames: [...b.usernames] }))
    .sort(sortDrivers);
  // Primero lo que lleva más tiempo en el depósito (colecta más antigua).
  const depotOrder = (a, b) =>
    (a.operationalDate || "9999").localeCompare(b.operationalDate || "9999") || a.tracking.localeCompare(b.tracking);
  const logistics = new Set(source?.logisticsDrivers || []);
  const geoAlerts = detectGeoAlerts(
    driverRows
      .filter((d) => d.kind === "driver")
      .map((d) => ({
        id: d.id,
        name: d.name,
        shipments: d.shipments,
        logistics: [d.name, ...d.usernames].some((name) => logistics.has(compactName(name))),
      })),
    driverRows.flatMap((d) => d.shipments),
  );
  return {
    ok: true,
    date,
    today,
    shippingType,
    generatedAt: now.toISOString(),
    lastSyncAt: lastSyncAt ? lastSyncAt.toISOString() : null,
    includesCarryover: carryoverFrom !== null,
    // Qué días abarca `unclosed`: colectados desde `from` y con el último
    // movimiento hasta `to` (el día antes del último día de reparto).
    unclosedRange: carryoverFrom ? { from: carryoverFrom, to: addDaysToKey(lastWorkday, -1) } : null,
    source: source
      ? {
          name: source.name,
          operationalDateField: source.operationalDateField,
          operationalDateLabel: source.operationalDateLabel,
          countLabel: source.countLabel,
          scopeDescription: source.scopeDescription,
        }
      : null,
    summary: {
      ...summary,
      drivers: driverRows.filter((d) => d.kind === "driver").length,
      activeDrivers: driverRows.filter((d) => d.kind === "driver" && d.counts.inTransit + d.carried.inTransit > 0)
        .length,
      unassigned: bucketTotal(drivers.get("__unassigned__")),
      internal: bucketTotal(drivers.get("__internal__")),
      inDepot: depot.counts.total,
    },
    collectedSummary: {
      ...collected,
      unassigned: collectedExtra.unassigned,
      inDepot: collectedExtra.inDepot,
      internal: 0,
      drivers: collectedExtra.drivers.size,
      activeDrivers: collectedExtra.activeDrivers.size,
    },
    quality,
    zones: [...zones.values()].map((z) => ({
      zone: z.zone,
      counts: z.counts,
      carried: z.carried,
      drivers: [...z.drivers.values()].map(finalize).sort(sortDrivers),
    })),
    drivers: driverRows,
    depot: { counts: depot.counts, shipments: depot.shipments.sort(depotOrder) },
    // En camino o pendientes sin movimiento desde antes del último día de reparto.
    unclosed: unclosed.sort(depotOrder),
    // Cambios, retiros y cobros que se cerraron el último día de reparto.
    previousManagements: previousManagements.sort(depotOrder),
    geoAlerts,
  };
}

module.exports = { buildDashboard, classifyStatus, previousWorkday };
