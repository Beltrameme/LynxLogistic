// Confianza de un candidato de geocodificación: qué tan defendible es como
// propuesta automática para el operador. Módulo puro, testeable, separado
// de geocodeService.js (que arma la búsqueda) y de GeoResolutionPanel (que
// solo pinta el resultado).
//
// AUDITADO CONTRA RESPUESTAS REALES de LocationIQ antes de escribir esto
// (Fase 2, direcciones de Haedo/Campana). Dos hallazgos que cambiaron el
// diseño respecto de lo que se hubiera armado a priori:
//
//   1. `importance` NO es una señal de calidad del match: es el ranking de
//      notoriedad global de OSM (qué tan "importante" es el lugar en el
//      mundo). Una casa exacta con housenumber matcheado dio importance
//      0.0001 (el piso); un resultado a nivel ciudad/county dio 0.10–0.25
//      (más alto que la casa exacta). Usarlo como score de confianza
//      habría premiado justo los peores resultados. No se usa acá.
//
//   2. `matchquality` (matchlevel/matchcode) SÍ es una señal real y
//      confiable, pero hay que pedirla explícitamente con el parámetro
//      `matchquality=1` — sin eso, LocationIQ no la incluye. matchlevel
//      observado: "building" (matcheó altura), "street" (matcheó la calle,
//      sin altura), "city"/"county" (cayó a algo mucho más amplio).
//      matchcode observado: "exact" vs "fallback". Importante: "exact" a
//      nivel "street" puede matchear un nombre de calle genérico ("Calle
//      S/N") en una localidad TOTALMENTE distinta a la pedida — por eso
//      nunca alcanza con matchquality solo, hace falta cruzar contra la
//      localidad/provincia pedidas.
//
// No se usa boundingbox todavía: es información real pero decidir un
// umbral de tamaño sería inventar un número sin evidencia. Queda en
// providerMetadata para cuando haga falta.

const { normalizePostalCode } = require("../geoService");

const LEVEL = { HIGH: "high", MEDIUM: "medium", LOW: "low" };

// Niveles de matchlevel observados/documentados, de más a menos específico.
const BUILDING_LEVELS = new Set(["building", "point", "address", "house"]);
const STREET_LEVELS = new Set(["street", "road"]);
const BROAD_LEVELS = new Set(["city", "town", "village", "suburb", "county", "state", "country", "region"]);

function normText(v) {
  return String(v ?? "").trim().toLowerCase();
}

// ¿Son compatibles? Alcanza con que una contenga a la otra: Nominatim a
// veces devuelve "Campana Partido" para "Campana", por ejemplo.
// null = no había con qué comparar (no penaliza). false = contradicción real.
function locationTextMatches(inputText, candidateText) {
  const a = normText(inputText);
  const b = normText(candidateText);
  if (!a) return null;
  if (!b) return false;
  return a.includes(b) || b.includes(a);
}

function postalMatches(inputPostal, candidatePostal) {
  const a = normalizePostalCode(inputPostal);
  const b = normalizePostalCode(candidatePostal);
  if (!a || !b) return null;
  return a === b;
}

/**
 * input: { direccion, codigoPostal, localidad, provincia } — lo que se mandó
 *        a buscar (texto tal cual, mismos campos que geocodeService.searchAddress).
 * candidate: un candidato YA normalizado al contrato de Lynx (address,
 *        postalCode, locality, province, providerMetadata) — nunca la
 *        respuesta cruda del proveedor.
 *
 * Devuelve { level: 'high'|'medium'|'low', reasons: string[] }.
 */
function evaluateGeocodeCandidate(input = {}, candidate = {}) {
  const meta = candidate?.providerMetadata && typeof candidate.providerMetadata === "object"
    ? candidate.providerMetadata
    : {};
  const mq = meta.matchQuality && typeof meta.matchQuality === "object" ? meta.matchQuality : null;
  const matchLevel = mq?.matchlevel ? normText(mq.matchlevel) : null;
  const matchCode = mq?.matchcode ? normText(mq.matchcode) : null;

  const localityOk = locationTextMatches(input.localidad, candidate.locality);
  const provinceOk = locationTextMatches(input.provincia, candidate.province);
  const postalOk = postalMatches(input.codigoPostal, candidate.postalCode);

  // Una localidad o provincia que contradice lo pedido invalida cualquier
  // otra señal: puede matchear "exact" a nivel calle y ser, aun así, un
  // lugar completamente distinto (confirmado con datos reales).
  if (localityOk === false || provinceOk === false) {
    const reasons = [];
    if (localityOk === false) reasons.push("locality mismatch");
    if (provinceOk === false) reasons.push("province mismatch");
    return { level: LEVEL.LOW, reasons };
  }

  if (!matchLevel) {
    // No debería faltar si lo pedimos, pero no confiamos ciegamente: usamos
    // la presencia de un número en el address normalizado como proxy débil.
    const looksLikeHouseMatch = Boolean(candidate.address && /\d/.test(candidate.address));
    return looksLikeHouseMatch
      ? { level: LEVEL.MEDIUM, reasons: ["no match-quality metadata", "address looks specific"] }
      : { level: LEVEL.LOW, reasons: ["no match-quality metadata", "no housenumber in result"] };
  }

  if (BROAD_LEVELS.has(matchLevel)) {
    return { level: LEVEL.LOW, reasons: [`only ${matchLevel}-level result`] };
  }

  if (matchCode === "fallback") {
    return { level: LEVEL.LOW, reasons: [`fallback match at ${matchLevel} level`] };
  }

  if (BUILDING_LEVELS.has(matchLevel)) {
    const reasons = ["street matched", "housenumber matched"];
    if (localityOk) reasons.push("locality matched");
    if (postalOk === false) {
      reasons.push("postal code mismatch");
      return { level: LEVEL.MEDIUM, reasons };
    }
    if (postalOk === true) reasons.push("postal code matched");
    return { level: LEVEL.HIGH, reasons };
  }

  if (STREET_LEVELS.has(matchLevel)) {
    const reasons = ["street matched", "housenumber uncertain"];
    if (localityOk) reasons.push("locality matched");
    if (postalOk === false) reasons.push("postal code mismatch");
    return { level: LEVEL.MEDIUM, reasons };
  }

  // matchlevel con un valor no contemplado en la auditoría: conservador.
  return { level: LEVEL.MEDIUM, reasons: [`unrecognized match level: ${matchLevel}`] };
}

module.exports = { evaluateGeocodeCandidate, LEVEL };
