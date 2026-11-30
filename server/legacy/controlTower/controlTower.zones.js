"use strict";
const { zoneForLocality, zoneForLocalityTypo } = require("./controlTower.zone-rules");
const { DERIVED_CP_TO_ZONE } = require("./controlTower.cp-zones");
const { normalizeText } = require("./controlTower.text");

// Fallback a códigos postales contrastados con localidades conocidas del mismo
// conjunto operativo. Se usa cuando la localidad no se reconoce (vacía,
// genérica, variante o barrio); estos CP revisados a mano tienen prioridad
// sobre los derivados de controlTower.cp-zones.js.
const REVIEWED_CP_TO_ZONE = new Map([
  ["1603", "NORTE"],
  ["1605", "NORTE"],
  ["1609", "NORTE"],
  ["1617", "NORTE"],
  ["1618", "NORTE"],
  ["1619", "NORTE"],
  ["1623", "NORTE"],
  ["1625", "NORTE"],
  ["1627", "NORTE"],
  ["1629", "NORTE"],
  ["1638", "NORTE"],
  ["1640", "NORTE"],
  ["1661", "NORTE"],
  ["1642", "NORTE"],
  ["1646", "NORTE"],
  ["1663", "NORTE"],
  ["1665", "NORTE"],
  ["1667", "NORTE"],
  ["1669", "NORTE"],
  ["2800", "NORTE"],
  ["2804", "NORTE"],
  ["2814", "NORTE"],
  // Partido de General San Martín (Oeste en nuestra logística).
  ["1650", "OESTE"],
  ["1651", "OESTE"],
  ["1653", "OESTE"],
  ["1655", "OESTE"],
  ["1672", "OESTE"],
  ["1682", "OESTE"],
  ["1686", "OESTE"],
  ["1702", "OESTE"],
  ["1714", "OESTE"],
  ["1722", "OESTE"],
  ["1727", "OESTE"],
  ["1744", "OESTE"],
  ["1748", "OESTE"],
  ["1752", "OESTE"],
  ["1755", "OESTE"],
  ["1757", "OESTE"],
  ["1765", "OESTE"],
  ["1766", "OESTE"],
  ["1772", "OESTE"],
  ["1778", "OESTE"],
  ["1684", "OESTE"],
  ["1687", "OESTE"],
  ["1688", "OESTE"],
  ["1708", "OESTE"],
  ["6700", "OESTE"],
  ["1806", "SUR"],
  ["1807", "SUR"],
  ["1816", "SUR"],
  ["1824", "SUR"],
  ["1828", "SUR"],
  ["1832", "SUR"],
  ["1834", "SUR"],
  ["1836", "SUR"],
  ["1838", "SUR"],
  ["1842", "SUR"],
  ["1846", "SUR"],
  ["1856", "SUR"],
  ["1862", "SUR"],
  ["1873", "SUR"],
  ["1876", "SUR"],
  ["1878", "SUR"],
  ["1881", "SUR"],
  ["1884", "SUR"],
  ["1888", "SUR"],
  ["1892", "SUR"],
  ["1896", "SUR"],
  ["1900", "SUR"],
  ["1901", "SUR"],
  ["1906", "SUR"],
  ["1914", "SUR"],
  // La Plata y alrededores (Arana, Villa Elisa, Gorina).
  ["1905", "SUR"],
  ["1907", "SUR"],
  ["1909", "SUR"],
]);

// Recibe un envío normalizado por controlTower.source.js.
function classifyZone(shipment) {
  const locality = normalizeText(shipment.locality);
  const known = zoneForLocality(locality);
  if (known) return known;
  // La Matanza Sur pertenece a Oeste en la torre de referencia.
  if (locality.includes("LA MATANZA")) return "OESTE";
  const explicit = normalizeText(`${shipment.zoneHint || ""} ${shipment.province || ""}`);
  if (explicit.includes("LA MATANZA")) return "OESTE";
  if (/CABA|CAPITAL FEDERAL|CIUDAD AUTONOMA/.test(explicit)) return "CABA";
  const matches = ["NORTE", "SUR", "OESTE"].filter((zone) => new RegExp(`\\b${zone}\\b`).test(explicit));
  if (matches.length === 1) return matches[0];
  const cp = String(shipment.postalCode || "").match(/\d{4}/)?.[0] || "";
  // "Castillo" solo es demasiado ambiguo; el CP 1755 confirma Rafael Castillo.
  if (locality === "CASTILLO" && cp === "1755") return "OESTE";
  if (locality === "SAN JOSE" && cp === "1834") return "SUR";
  if (/^\d{4}$/.test(cp) && Number(cp) >= 1000 && Number(cp) <= 1499) return "CABA";
  // Localidad no reconocida (vacía, genérica, variante o barrio privado): el CP
  // decide si está en una tabla revisada. Los CP repartidos entre zonas no
  // están en ninguna, así que esos envíos siguen por revisar.
  const cpZone = REVIEWED_CP_TO_ZONE.get(cp) || DERIVED_CP_TO_ZONE.get(cp);
  if (cpZone) return cpZone;
  // Sin CP que decida, una localidad mal escrita toma la zona de la conocida
  // más parecida ("Villa linch" -> Villa Lynch). Si el CP decide, manda el CP.
  return zoneForLocalityTypo(locality) || "Sin clasificar";
}

module.exports = { classifyZone };
