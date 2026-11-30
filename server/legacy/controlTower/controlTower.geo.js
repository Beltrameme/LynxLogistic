"use strict";
// Geometría de la Torre: distancias entre envíos con coordenadas. Funciones
// puras; reciben envíos ya armados por controlTower.logic.js ({ latitude,
// longitude } en grados, o null si no tienen ubicación).

const EARTH_RADIUS_KM = 6371;

function hasLocation(shipment) {
  return (
    shipment.latitude !== null &&
    shipment.latitude !== undefined &&
    shipment.longitude !== null &&
    shipment.longitude !== undefined
  );
}

// Distancia en km por el círculo máximo (haversine).
function distanceKm(a, b) {
  const rad = (degrees) => (degrees * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

// Envío sin zona de un chofer real: va a la zona donde ese chofer reparte
// hoy. Una sola zona -> esa; varias -> la de su envío más cercano por
// coordenadas; sin coordenadas para comparar -> la zona con más envíos suyos.
// `classified` son los otros envíos del mismo chofer con zona. Sin ninguno,
// null: el envío sigue por revisar.
function zoneFromDriver(shipment, classified) {
  if (!classified.length) return null;
  const counts = new Map();
  for (const other of classified) counts.set(other.zone, (counts.get(other.zone) || 0) + 1);
  if (counts.size === 1) return classified[0].zone;
  if (hasLocation(shipment)) {
    let nearest = null;
    let nearestKm = Infinity;
    for (const other of classified) {
      if (!hasLocation(other)) continue;
      const km = distanceKm(shipment, other);
      if (km < nearestKm) {
        nearestKm = km;
        nearest = other.zone;
      }
    }
    if (nearest) return nearest;
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "es"))[0][0];
}

// --- Alertas geográficas: envíos asignados lejos del núcleo de su chofer
// (mismo criterio que la Torre original). Es una sugerencia de posible
// despacho cruzado, no una confirmación. Se mira el reparto completo del día:
// un envío ya entregado o fallido sigue siendo un punto anómalo.

// La operación es en AMBA y alrededores; fuera de este marco suele ser una
// geolocalización fallida (mar, otro país, provincia incorrecta).
const OPERATING_AREA = { minLat: -37.2, maxLat: -32.0, minLon: -62.0, maxLon: -55.0 };
const MIN_CORE_SHIPMENTS = 4;
const MAIN_KM = 30;
const MAIN_KM_LOGISTICS = 40;
const GROUP_KM = 8;
// Un envío lejos del núcleo pero dentro de otro concentrado del mismo chofer
// (al menos 3 puntos distintos a GROUP_KM o menos) es una segunda zona de
// trabajo, no un error. Varios paquetes en el mismo domicilio cuentan como un
// solo punto: no forman un concentrado.
const MIN_CONCENTRATION_POINTS = 3;
const pointKey = (s) => `${s.latitude.toFixed(4)},${s.longitude.toFixed(4)}`;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function inOperatingArea(s) {
  return (
    s.latitude >= OPERATING_AREA.minLat &&
    s.latitude <= OPERATING_AREA.maxLat &&
    s.longitude >= OPERATING_AREA.minLon &&
    s.longitude <= OPERATING_AREA.maxLon
  );
}

const round1 = (km) => Math.round(km * 10) / 10;

// Geolocalización fallida: cuando Lightdata no encuentra la dirección suele
// ubicar el envío en el centro de Buenos Aires (Obelisco, microcentro). Ese
// punto parece "lejos del reparto" pero no es un despacho cruzado. Se detecta
// porque cae en medio de otra zona: hay al menos 3 envíos a CHECK_KM o menos
// (con zona por su propia localidad o CP) y casi ninguno es de la zona del
// envío. Es mayoría y no "ninguno" porque otros envíos mal geolocalizados de
// la misma zona caen en el mismo centro y se respaldarían entre sí.
// Solo cuenta como evidencia una zona que sale de la localidad o el CP del
// envío; la deducida por el chofer (zoneFromDriver) no dice dónde queda.
const CHECK_KM = 2;
const OWN_ZONE_MAX_SHARE = 0.15;
const hasOwnZone = (s) => Boolean(s.zone) && s.zone !== "Sin clasificar" && !s.zoneFromDriver;

// Índice por celdas para buscar vecinos a CHECK_KM o menos sin recorrer todos
// los envíos del día. 0.025° es más que 2 km en latitud y en longitud en AMBA,
// así que alcanza con mirar la celda del punto y sus 8 vecinas.
const CELL_DEGREES = 0.025;
const cellOf = (s) => [Math.floor(s.latitude / CELL_DEGREES), Math.floor(s.longitude / CELL_DEGREES)];

function buildZoneIndex(reference) {
  const cells = new Map();
  for (const s of reference) {
    if (!hasOwnZone(s) || !hasLocation(s)) continue;
    const key = cellOf(s).join(":");
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(s);
  }
  return cells;
}

function contradictsOwnZone(shipment, index) {
  if (!hasOwnZone(shipment)) return false;
  const [row, col] = cellOf(shipment);
  let near = 0;
  let sameZone = 0;
  for (let dr = -1; dr <= 1; dr++)
    for (let dc = -1; dc <= 1; dc++)
      for (const other of index.get(`${row + dr}:${col + dc}`) || []) {
        if (other === shipment || distanceKm(shipment, other) > CHECK_KM) continue;
        near++;
        if (other.zone === shipment.zone) sameZone++;
      }
  return near >= 3 && sameZone <= near * OWN_ZONE_MAX_SHARE;
}

// drivers: [{ id, name, logistics, shipments }] con los envíos del día.
// reference: todos los envíos del día, para validar las coordenadas.
function detectGeoAlerts(drivers, reference = []) {
  const zoneIndex = buildZoneIndex(reference);
  const items = [];
  for (const driver of drivers) {
    const located = [];
    for (const shipment of driver.shipments) {
      if (hasLocation(shipment) && inOperatingArea(shipment)) {
        located.push(shipment);
        continue;
      }
      items.push({
        id: `${driver.id}:${shipment.id}`,
        driverId: driver.id,
        driverName: driver.name,
        logistics: driver.logistics,
        severity: "noLocation",
        shipment,
        distanceKm: null,
        usualRadiusKm: null,
        thresholdKm: null,
        groupSize: null,
        center: null,
        reason: "No tiene una ubicación válida dentro del área operativa.",
      });
    }
    const flex = located.filter((s) => s.shippingUniverse === "FLEX");
    const core = flex.length >= MIN_CORE_SHIPMENTS ? flex : located;
    if (core.length < MIN_CORE_SHIPMENTS) continue;
    const center = { latitude: median(core.map((s) => s.latitude)), longitude: median(core.map((s) => s.longitude)) };
    const usualRadius = median(core.map((s) => distanceKm(center, s)));
    const mainKm = driver.logistics ? MAIN_KM_LOGISTICS : MAIN_KM;
    const lightKm = Math.max(15, Math.min(mainKm - 5, usualRadius * 3.5));
    for (const shipment of located) {
      const km = distanceKm(center, shipment);
      if (km < lightKm) continue;
      const group = located.filter((other) => other === shipment || distanceKm(shipment, other) <= GROUP_KM);
      if (new Set(group.map(pointKey)).size >= MIN_CONCENTRATION_POINTS) continue;
      const groupSize = group.length;
      const doubtful = contradictsOwnZone(shipment, zoneIndex);
      items.push({
        id: `${driver.id}:${shipment.id}`,
        driverId: driver.id,
        driverName: driver.name,
        logistics: driver.logistics,
        // Una ubicación dudosa (geolocalización fallida) no es error de
        // despacho; si no, superar el límite es principal y lo demás, leve.
        severity: doubtful ? "doubtfulLocation" : km >= mainKm ? "main" : "light",
        shipment,
        distanceKm: round1(km),
        usualRadiusKm: round1(usualRadius),
        thresholdKm: mainKm,
        groupSize,
        center: { latitude: center.latitude, longitude: center.longitude },
        reason: doubtful
          ? `Sus coordenadas caen en otra zona que su dirección (${shipment.zone}): parece una geolocalización fallida, no un despacho cruzado.`
          : `Está a ${km.toFixed(1)} km del núcleo de su reparto, lejos de sus otros envíos${groupSize === 1 ? "." : ` (${groupSize} envíos en ese punto o muy cerca).`}`,
      });
    }
  }
  const rank = { main: 0, light: 1, doubtfulLocation: 2, noLocation: 3 };
  items.sort(
    (a, b) =>
      rank[a.severity] - rank[b.severity] ||
      (a.shipment.shippingUniverse !== "FLEX") - (b.shipment.shippingUniverse !== "FLEX") ||
      (b.distanceKm || 0) - (a.distanceKm || 0) ||
      a.driverName.localeCompare(b.driverName, "es"),
  );
  const main = items.filter((i) => i.severity === "main");
  return {
    items,
    summary: {
      main: main.length,
      light: items.filter((i) => i.severity === "light").length,
      noLocation: items.filter((i) => i.severity === "noLocation").length,
      doubtfulLocation: items.filter((i) => i.severity === "doubtfulLocation").length,
      flexMain: main.filter((i) => i.shipment.shippingUniverse === "FLEX").length,
      drivers: new Set(main.map((i) => i.driverId)).size,
    },
    criteria: `Envíos lejos del núcleo de su chofer y de cualquier otro concentrado suyo. Principal desde ${MAIN_KM} km (${MAIN_KM_LOGISTICS} km en logísticas).`,
  };
}

module.exports = { distanceKm, zoneFromDriver, detectGeoAlerts };
