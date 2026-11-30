"use strict";
const { normalizeText } = require("./controlTower.text");

const LOCALITY_TO_ZONE = new Map([
  // CABA
  ["PALERMO", "CABA"],
  ["RECOLETA", "CABA"],
  ["CABALLITO", "CABA"],
  ["BELGRANO", "CABA"],
  ["FLORES", "CABA"],
  ["BALVANERA", "CABA"],
  ["VILLA URQUIZA", "CABA"],
  ["SAN NICOLAS", "CABA"],
  ["ALMAGRO", "CABA"],
  ["NUNEZ", "CABA"],
  ["CABA", "CABA"],
  ["VILLA CRESPO", "CABA"],
  ["VILLA DEL PARQUE", "CABA"],
  ["BARRACAS", "CABA"],
  ["MONTE CASTRO", "CABA"],
  ["MATADEROS", "CABA"],
  ["COGHLAN", "CABA"],
  ["SAAVEDRA", "CABA"],
  ["NUEVA POMPEYA", "CABA"],
  ["SAN CRISTOBAL", "CABA"],
  ["COLEGIALES", "CABA"],
  ["VILLA DEVOTO", "CABA"],
  ["PARQUE PATRICIOS", "CABA"],
  ["LINIERS", "CABA"],
  ["VILLA PUEYRREDON", "CABA"],
  ["RETIRO", "CABA"],
  ["PARQUE CHAS", "CABA"],
  ["PARQUE CHACABUCO", "CABA"],
  ["VILLA LURO", "CABA"],
  ["CONSTITUCION", "CABA"],

  // NORTE
  ["ESCOBAR", "NORTE"],
  ["PILAR", "NORTE"],
  ["CAMPO DE MAYO", "NORTE"],
  ["ARROYO DE LA CRUZ", "NORTE"],
  ["CAMPANA", "NORTE"],
  ["LOS CARDALES", "NORTE"],
  ["GARIN", "NORTE"],
  ["GENERAL PACHECO", "NORTE"],
  ["SAN MIGUEL", "NORTE"],
  ["INGENIERO MASCHWITZ", "NORTE"],
  ["MASCHWITZ", "NORTE"],
  ["BECCAR", "NORTE"],
  ["ZARATE", "NORTE"],
  ["MARTINEZ", "NORTE"],
  ["VILLA ADELINA", "NORTE"],
  ["JOSE CLEMENTE PAZ", "NORTE"],
  ["OLIVOS", "NORTE"],
  ["VICENTE LOPEZ", "NORTE"],
  ["FLORIDA", "NORTE"],
  ["BOULOGNE", "NORTE"],
  ["DON TORCUATO", "NORTE"],
  ["TIGRE", "NORTE"],
  ["SAN ISIDRO", "NORTE"],
  ["DEL VISO", "NORTE"],
  ["SAN FERNANDO", "NORTE"],
  ["BELLA VISTA", "NORTE"],
  ["EL TALAR", "NORTE"],
  ["PRESIDENTE DERQUI", "NORTE"],
  ["GRAND BOURG", "NORTE"],
  ["MUNRO", "NORTE"],
  ["NORDELTA", "NORTE"],
  ["VICTORIA", "NORTE"],
  ["CARAPACHAY", "NORTE"],
  ["DIQUE LUJAN", "NORTE"],
  ["LA LUCILA", "NORTE"],
  ["VILLA DE MAYO", "NORTE"],
  ["VIRREYES", "NORTE"],
  ["BENAVIDEZ", "NORTE"],
  ["FATIMA", "NORTE"],
  ["LOS POLVORINES", "NORTE"],
  ["MANUEL ALBERTI", "NORTE"],
  ["BOULOGNE SUR MER", "NORTE"],
  ["INGENIERO ADOLFO SOURDEAUX", "NORTE"],
  ["ADOLFO SOURDEAUX", "NORTE"],
  ["MUNIZ", "NORTE"],
  ["PABLO NOGUES", "NORTE"],
  ["RINCON DE MILBERG", "NORTE"],
  ["TRONCOS DEL TALAR", "NORTE"],
  ["ACASSUSO", "NORTE"],
  ["RICARDO ROJAS", "NORTE"],
  ["VILLA MARTELLI", "NORTE"],
  ["VILLA ASTOLFI", "NORTE"],
  ["ZELAYA", "NORTE"],
  ["MALVINAS ARGENTINAS", "NORTE"],
  ["SANTA MARIA", "NORTE"],
  ["LOS TRONCOS", "NORTE"],

  // OESTE
  ["LA MATANZA", "OESTE"],
  ["TRES DE FEBRERO", "OESTE"],
  ["MORENO", "OESTE"],
  ["ITUZAINGO", "OESTE"],
  ["CASTELAR", "OESTE"],
  ["CASEROS", "OESTE"],
  ["MERLO", "OESTE"],
  ["HURLINGHAM", "OESTE"],
  ["MORON", "OESTE"],
  ["LUJAN", "OESTE"],
  ["GENERAL RODRIGUEZ", "OESTE"],
  ["HAEDO", "OESTE"],

  // Partido de General San Martín: regla operativa WYNFLEX -> OESTE
  ["GENERAL SAN MARTIN", "OESTE"],
  ["SAN MARTIN", "OESTE"],
  ["VILLA BALLESTER", "OESTE"],
  ["JOSE LEON SUAREZ", "OESTE"],
  ["BILLINGHURST", "OESTE"],
  ["VILLA MAIPU", "OESTE"],
  ["SAN ANDRES", "OESTE"],
  ["SAN ANDRES, SAN MARTIN", "OESTE"],
  ["VILLA LYNCH", "OESTE"],
  ["EL PALOMAR", "OESTE"],
  ["FRANCISCO ALVAREZ", "OESTE"],
  ["CIUDAD JARDIN DEL PALOMAR", "OESTE"],
  ["PASO DEL REY", "OESTE"],
  ["LIBERTAD", "OESTE"],
  ["MARCOS PAZ", "OESTE"],
  ["PARQUE SAN MARTIN", "OESTE"],
  ["CUARTEL V", "OESTE"],
  ["LA REJA", "OESTE"],
  ["MARIANO ACOSTA", "OESTE"],
  ["SAN ANTONIO DE PADUA", "OESTE"],
  ["VILLA SARMIENTO", "OESTE"],
  ["CIUDADELA", "OESTE"],
  ["GONZALEZ CATAN", "OESTE"],
  ["ISIDRO CASANOVA", "OESTE"],
  ["LA TABLADA", "OESTE"],
  ["LAFERRERE", "OESTE"],
  ["LOMAS DEL MIRADOR", "OESTE"],
  ["MERLO NORTE", "OESTE"],
  ["PALOMAR", "OESTE"],
  ["PONTEVEDRA", "OESTE"],
  ["TRUJUI", "OESTE"],
  ["VILLA INSUPERABLE", "OESTE"],
  ["VILLA LUZURIAGA", "OESTE"],
  ["VILLA TESEI", "OESTE"],
  ["VILLA UDAONDO", "OESTE"],
  ["WILLIAM MORRIS", "OESTE"],
  ["VILLA BOSCH", "OESTE"],
  ["VILLA CELINA", "OESTE"],
  ["PABLO PODESTA", "OESTE"],
  ["MARTIN CORONADO", "OESTE"],
  ["PARQUE LELOIR", "OESTE"],
  ["CORTINES", "OESTE"],

  // SUR
  ["LA PLATA", "SUR"],
  ["LANUS", "SUR"],
  ["ALMIRANTE BROWN", "SUR"],
  ["GLEW", "SUR"],
  ["CLAYPOLE", "SUR"],
  ["MONTE VERDE", "SUR"],
  ["MONTE CHINGOLO", "SUR"],
  ["LOMAS DE ZAMORA", "SUR"],
  ["ESTEBAN ECHEVERRIA", "SUR"],
  ["FLORENCIO VARELA", "SUR"],
  ["QUILMES", "SUR"],
  ["BERAZATEGUI", "SUR"],
  ["TEMPERLEY", "SUR"],
  ["CANUELAS", "SUR"],
  ["WILDE", "SUR"],
  ["QUILMES OESTE", "SUR"],
  ["EZEIZA", "SUR"],
  ["BERNAL OESTE", "SUR"],
  ["BANFIELD", "SUR"],
  ["CITY BELL", "SUR"],
  ["BERNAL ESTE", "SUR"],
  ["ENSENADA", "SUR"],
  ["BERISSO", "SUR"],
  ["CANNING", "SUR"],
  ["HUDSON", "SUR"],
  ["INGENIERO BUDGE", "SUR"],
  ["LA UNION", "SUR"],
  ["TRISTAN SUAREZ", "SUR"],
  ["ALEJANDRO KORN", "SUR"],
  ["AVELLANEDA", "SUR"],
  ["BOSQUES", "SUR"],
  ["GERLI", "SUR"],
  ["JUAN MARIA GUTIERREZ", "SUR"],
  ["PRESIDENTE PERON", "SUR"],
  ["VILLA ELISA", "SUR"],
  ["CARLOS SPEGAZZINI", "SUR"],
  ["CENTRO AGRICOLA EL PATO", "SUR"],
  ["DOCK SUD", "SUR"],
  ["GOBERNADOR COSTA", "SUR"],
  ["MONTE GRANDE", "SUR"],
  ["SAN FRANCISCO SOLANO", "SUR"],
  ["SARANDI", "SUR"],
  ["VILLA DOMINICO", "SUR"],
  ["DON BOSCO", "SUR"],
  ["EZPELETA ESTE", "SUR"],
  ["EZPELETA OESTE", "SUR"],
  ["LOS HORNOS", "SUR"],
  ["MELCHOR ROMERO", "SUR"],
  ["PUNTA LARA", "SUR"],
  ["SAN VICENTE", "SUR"],
  ["ADROGUE", "SUR"],
  ["ARTURO SEGUI", "SUR"],
  ["EL JAGUEL", "SUR"],
  ["INGENIERO ALLAN", "SUR"],
  ["LAVALLOL", "SUR"],
  ["LLAVALLOL", "SUR"],
  ["MAXIMO PAZ", "SUR"],
  ["PINEYRO", "SUR"],
  ["RANELAGH", "SUR"],
  ["TURDERA", "SUR"],
  ["VALENTIN ALSINA", "SUR"],
  ["ZEBALLOS", "SUR"],
  ["VILLA CENTENARIO", "SUR"],
  ["VILLA VATTEONE", "SUR"],
  ["PLATANOS", "SUR"],
  ["CRUCECITA", "SUR"],
  ["VILLA ALBERTINA", "SUR"],
  ["VILLA FIORITO", "SUR"],
  ["VILLA ELVIRA", "SUR"],
]);

const LOCALITY_ALIASES = new Map([
  // NORTE
  ["ING MASCHWITZ", "INGENIERO MASCHWITZ"],
  ["PTE DERQUI", "PRESIDENTE DERQUI"],
  ["PILAR CENTRO", "PILAR"],
  ["CARDALES", "LOS CARDALES"],
  ["SAN MIGUEL ARCANGEL", "SAN MIGUEL"],
  ["ADOLFO SURDEAUX", "ADOLFO SOURDEAUX"],
  ["TIGRE EL PALMAR", "TIGRE"],
  ["DON TORCUATO ESTE", "DON TORCUATO"],
  ["LA RETAMA", "PILAR"],
  ["PILAR BARRIO LA LOMITA", "PILAR"],
  ["BARRIO AGUSTONI", "PILAR"],
  ["SAN ALEJO", "PILAR"],
  ["LOMA VERDE", "ESCOBAR"],
  ["ZARATE BARRIO LA EMILIA", "ZARATE"],
  ["JOSE C. PAZ", "JOSE CLEMENTE PAZ"],
  ["JOSE C PAZ", "JOSE CLEMENTE PAZ"],
  ["CAMPANA BARRIO EL PINO", "CAMPANA"],
  ["CAMPAMA", "CAMPANA"],
  ["FLORIDA OESTE", "FLORIDA"],
  ["FLORIDA VICENTE LOPEZ", "FLORIDA"],
  ["GRAL PCHECO", "GENERAL PACHECO"],
  ["LOS POLVORINES, MALVINAS ARGENTINAS", "LOS POLVORINES"],
  ["VILLA LA NATA / DIQUE LUJAN", "DIQUE LUJAN"],
  ["VTE LOPEZ", "VICENTE LOPEZ"],
  ["VILLA ROSA", "PILAR"],
  ["LA LONJA", "PILAR"],
  ["LAGOMARSINO", "PILAR"],
  ["MANZANARES", "PILAR"],
  ["DEL VISO PILAR", "DEL VISO"],
  ["ZELAYA PILAR", "ZELAYA"],
  ["MARTINEZ SAN ISIDRO", "MARTINEZ"],
  ["BELLAS VISTA", "BELLA VISTA"],
  ["LOS TRONCOS DEL TALAR", "TRONCOS DEL TALAR"],
  ["TALAR", "EL TALAR"],
  ["BOULOGNE PARTIDO DE SAN ISIDRO", "BOULOGNE"],
  ["BELEN DE ESCOBAR BARRIO EL CAZADOR", "ESCOBAR"],
  ["MUNRO VICENTE LOPEZ", "MUNRO"],

  // OESTE
  ["MORENO LOMAS DE MARILO", "MORENO"],
  ["LOMAS DE MARILO", "MORENO"],
  ["VILLA SANTOS TESEI", "VILLA TESEI"],
  ["TABLADA", "LA TABLADA"],
  ["22 DE ENERO", "CIUDAD EVITA"],
  ["CASEROS, TRES DE FEBRERO", "CASEROS"],
  ["CASTELAR, MORON", "CASTELAR"],
  ["CIUDAD JARDIN LOMAS DE PALOMAR", "CIUDAD JARDIN DEL PALOMAR"],
  ["EL PALOMAR, TRES DE FEBERERO", "EL PALOMAR"],
  ["GENERAL RODRIGUEZ BARRIO LOS TRONCOS", "GENERAL RODRIGUEZ"],
  ["GREGORIO DE LA FERRERES", "LAFERRERE"],
  ["TRUJUI MORENO", "TRUJUI"],
  ["JAUREGUI JOSE MARIA", "LUJAN"],
  ["BARRIO ESPERANZA, V. DEL PINO KM 39", "LA MATANZA"],
  ["CIUDAD EDUARDO MADERO", "LA MATANZA"],
  ["CIUDAD EVITA", "LA MATANZA"],
  ["LOMA HERMOSA", "TRES DE FEBRERO"],
  ["SAENZ PENA", "TRES DE FEBRERO"],
  ["CIUDAD EVITA BARRIO 22 DE ENERO", "CIUDAD EVITA"],
  ["MORENO TRUJUI", "TRUJUI"],
  ["MORENO TRUJUY", "TRUJUI"],
  ["GREGORIO LAFERRERE", "LAFERRERE"],
  ["LUJAN BARRIO LOS LAURELES ESTACION DE TREN LEZICA Y TORREZURI", "LUJAN"],
  ["TOLOSA", "LA PLATA"],
  ["VICENTE LOPEZ VICENTE LOPEZ", "VICENTE LOPEZ"],
  ["BERAZATEGUI BERAZATEGUI", "BERAZATEGUI"],
  ["BALNEARIO PUNTA LARA", "PUNTA LARA"],
  ["OPEN DOOR", "LUJAN"],
  ["OPENDOOR", "LUJAN"],
  ["JAUREGUI LUJAN", "LUJAN"],
  ["GRAL RODRIGUEZ", "GENERAL RODRIGUEZ"],
  ["VILLA BOSCH TRES DE FEBRERO", "VILLA BOSCH"],
  ["WILLIAM C MORRIS", "WILLIAM MORRIS"],
  ["VILLA CELINA LA MATANZA", "VILLA CELINA"],
  ["LAFERERRE", "LAFERRERE"],
  ["LA FERERRE", "LAFERRERE"],
  ["MERLO BUENOS AIRES", "MERLO"],
  ["CORTINES LUJAN", "CORTINES"],

  // SUR
  ["VILLA ADRIANA ALEJANDRO PETION", "CANUELAS"],
  ["ANGEL ETCHEVERRY", "LA PLATA"],
  ["LISANDRO OLMOS", "LA PLATA"],
  ["LISANDRO OLMOS LA PLATA BS AS", "LA PLATA"],
  ["F VARELA", "FLORENCIO VARELA"],
  ["VILLA BROWN", "FLORENCIO VARELA"],
  ["SOLANO QUILMES", "SAN FRANCISCO SOLANO"],
  ["MOMTE GRANDE", "MONTE GRANDE"],
  ["GUERNICA", "PRESIDENTE PERON"],
  ["JOSE MARMOL", "ALMIRANTE BROWN"],
  ["SAN JOSE TEMPERLEY", "TEMPERLEY"],
  ["CANNIG", "CANNING"],
  ["ADROGUE, ALTE BROWN", "ADROGUE"],
  ["BERNAL", "BERNAL ESTE"],
  ["CANNING EZEIZA", "CANNING"],
  ["EZEIZA, EZEIZA", "EZEIZA"],
  ["LA PLATA VILLA ELVIRA", "LA PLATA"],
  ["LANUS E.", "LANUS"],
  ["LANUS ESTE/MONTE CHINGOLO", "LANUS"],
  ["LANUS, LANUS", "LANUS"],
  ["SARANDI AVELLANEDA", "SARANDI"],
  ["TOLOSA  - LA PLATA", "LA PLATA"],
  ["MANUEL B GONNET", "LA PLATA"],
  ["JOAQUIN GORINA", "LA PLATA"],
  ["SOURIGUES", "BERAZATEGUI"],
  ["PEREYRA", "BERAZATEGUI"],
  ["VICENTE CASARES", "CANUELAS"],
  ["VILLA LA FLORIDA", "QUILMES"],
  ["VILLA ELVIRA LA PLATA", "VILLA ELVIRA"],
  ["JOSE HERNANDEZ", "CITY BELL"],
  ["LANUS OESTE", "LANUS"],
  ["CRUCECITA AVELLANEDA", "AVELLANEDA"],
  ["BERNAL QUILMES", "BERNAL ESTE"],
  ["VILLA CENTENARIO LOMAS DE ZAMORA", "VILLA CENTENARIO"],
  ["VILLA VATTEONE FLORENCIO VARELA", "VILLA VATTEONE"],
  ["PLATANOS BERAZATEGUI", "PLATANOS"],
  ["LAS MARGARITAS BOSQUES", "BOSQUES"],
  ["FLORENCIO VARELA LOS TRONQUITOS", "FLORENCIO VARELA"],
  ["LUIS GUILLON", "ESTEBAN ECHEVERRIA"],
  ["TRISTIAN SUAREZ", "TRISTAN SUAREZ"],
  ["VILLA FIORITO LOMAS DE ZAMORA", "VILLA FIORITO"],
  ["TOLOSA LA PLATA", "LA PLATA"],
  // Localidades que quedaban sin zona en las colectas de octubre de 2026.
  ["AEROPUERTO EZEIZA", "EZEIZA"],
  ["VILLA NUMANCIA", "SAN VICENTE"],
  ["TORTUGUITAS", "MALVINAS ARGENTINAS"],
  ["GONNET", "LA PLATA"],
  ["VILLA ESPANA", "BERAZATEGUI"],
  ["OTAMENDI", "CAMPANA"],
  ["ALEJANDRO PETION", "CANUELAS"],
  ["AVELLANEDA CENTRO", "AVELLANEDA"],
]);

// El centro de control actual prevalece sobre el prototipo de Performance.
// Todo el partido de General San Martín (San Martín, Villa Ballester, José
// León Suárez, Villa Lynch, San Andrés, Billinghurst, Villa Maipú) es Oeste en
// nuestra logística: está en la tabla de arriba. Otras localidades de La
// Matanza siguen en Oeste.
for (const locality of ["MALVINAS ARGENTINAS"]) LOCALITY_TO_ZONE.set(locality, "NORTE");
for (const locality of [
  "RAMOS MEJIA",
  "SAN JUSTO",
  "VIRREY DEL PINO",
  "GREGORIO DE LAFERRERE",
  "RAFAEL CASTILLO",
  "TAPIALES",
  "ALDO BONZI",
  "VILLA MADERO",
  "20 DE JUNIO",
  "PADUA",
  "SANTOS LUGARES",
])
  LOCALITY_TO_ZONE.set(locality, "OESTE");
for (const locality of ["REMEDIOS DE ESCALADA", "BURZACO", "LONGCHAMPS", "EZPELETA"])
  LOCALITY_TO_ZONE.set(locality, "SUR");

const normalizedLocalityToZone = new Map(
  [...LOCALITY_TO_ZONE].map(([locality, zone]) => [normalizeText(locality), zone]),
);
const normalizedAliases = new Map(
  [...LOCALITY_ALIASES].map(([alias, canonical]) => [normalizeText(alias), normalizeText(canonical)]),
);

function zoneForCanonicalName(locality) {
  let canonical = locality;
  const visited = new Set();
  while (normalizedAliases.has(canonical) && !visited.has(canonical)) {
    visited.add(canonical);
    canonical = normalizedAliases.get(canonical);
  }
  return normalizedLocalityToZone.get(canonical) ?? null;
}

function zoneForLocality(locality) {
  const normalized = normalizeText(locality);
  if (!normalized) return null;
  const exact = zoneForCanonicalName(normalized);
  if (exact) return exact;

  // A composite locality such as "Martínez, San Isidro" is safe to reduce to
  // one macro-zone only when it contains at least two known place names and
  // all of them resolve to that same zone. Conflicting signals stay for review.
  const padded = ` ${normalized} `;
  const matchedZones = new Set();
  let matchedNames = 0;
  for (const [name, zone] of normalizedLocalityToZone) {
    if (name && padded.includes(` ${name} `)) {
      matchedNames += 1;
      matchedZones.add(zone);
    }
  }
  for (const [alias, canonicalName] of normalizedAliases) {
    if (!alias || !padded.includes(` ${alias} `)) continue;
    const zone = zoneForCanonicalName(canonicalName);
    if (zone) {
      matchedNames += 1;
      matchedZones.add(zone);
    }
  }
  return matchedNames >= 2 && matchedZones.size === 1 ? [...matchedZones][0] : null;
}

// Distancia de edición (inserción, borrado, cambio o trasposición de dos
// letras vecinas) entre dos textos cortos.
function editDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  }
  return rows[a.length][b.length];
}

const fuzzyCache = new Map();

// Localidad mal escrita ("Villa linch", "Banfiel"): la más parecida de las
// conocidas, con una letra de diferencia hasta 8 letras y dos desde 9. Si dos
// localidades igual de parecidas son de zonas distintas, no decide.
function zoneForLocalityTypo(locality) {
  const normalized = normalizeText(locality);
  if (normalized.length < 5) return null;
  if (fuzzyCache.has(normalized)) return fuzzyCache.get(normalized);
  const allowed = normalized.length >= 9 ? 2 : 1;
  let best = allowed + 1;
  let zones = new Set();
  const consider = (name, zone) => {
    if (!zone || Math.abs(name.length - normalized.length) > allowed) return;
    const distance = editDistance(normalized, name);
    if (distance < best) {
      best = distance;
      zones = new Set([zone]);
    } else if (distance === best) zones.add(zone);
  };
  for (const [name, zone] of normalizedLocalityToZone) consider(name, zone);
  for (const [alias, canonical] of normalizedAliases) consider(alias, zoneForCanonicalName(canonical));
  const zone = best <= allowed && zones.size === 1 ? [...zones][0] : null;
  fuzzyCache.set(normalized, zone);
  return zone;
}

module.exports = { zoneForLocality, zoneForLocalityTypo };
