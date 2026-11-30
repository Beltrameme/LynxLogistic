// evaluateGeocodeCandidate(): reglas puras (sin base de datos, sin red).
// Los casos con datos "reales" están tomados literalmente de una auditoría
// contra LocationIQ real con direcciones de Haedo/Campana (Fase 2, antes de
// fijar cualquier umbral) — ver el comentario de cabecera de confidence.js.

const test = require("node:test");
const assert = require("node:assert/strict");

const { evaluateGeocodeCandidate, LEVEL } = require("../current/delivery/geocoding/confidence");

const inputHaedo = { direccion: "Estrada 500", codigoPostal: "1706", localidad: "Haedo", provincia: "Buenos Aires" };

test("match exacto: housenumber + calle + localidad + CP todos coinciden -> high", () => {
  const candidate = {
    address: "Avenida Rivadavia 15800",
    postalCode: "B1706ELH", // formato CPA real que devuelve LocationIQ
    locality: "Haedo",
    province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "point", matchlevel: "building" } },
  };
  const out = evaluateGeocodeCandidate(inputHaedo, candidate);
  assert.equal(out.level, LEVEL.HIGH);
  assert.ok(out.reasons.includes("housenumber matched"));
  assert.ok(out.reasons.includes("postal code matched"), "B1706ELH normaliza a 1706, igual que el input");
});

test("altura incierta: matchea la calle pero no un número puntual -> medium", () => {
  const candidate = {
    address: "José Manuel Estrada",
    postalCode: "B1706ELH",
    locality: "Haedo",
    province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "centroid", matchlevel: "street" } },
  };
  const out = evaluateGeocodeCandidate(inputHaedo, candidate);
  assert.equal(out.level, LEVEL.MEDIUM);
  assert.ok(out.reasons.includes("housenumber uncertain"));
});

test("CP distinto: housenumber matcheado pero el CP del candidato no coincide -> medium (no high)", () => {
  const candidate = {
    address: "Avenida Rivadavia 15800",
    postalCode: "1900", // La Plata, no Haedo — claramente otro CP
    locality: "Haedo",
    province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "point", matchlevel: "building" } },
  };
  const out = evaluateGeocodeCandidate(inputHaedo, candidate);
  assert.equal(out.level, LEVEL.MEDIUM);
  assert.ok(out.reasons.includes("postal code mismatch"));
});

test("localidad distinta: aunque matchee \"exact\" a nivel calle, si la localidad no coincide es low", () => {
  // Caso real auditado: "Calle Que No Existe..." cayó en "Calle S/N" de
  // Ramallo con matchcode "exact"/matchlevel "street" — hay que cruzar
  // contra la localidad pedida, matchquality solo no alcanza.
  const candidate = {
    address: "Calle S/N",
    postalCode: null,
    locality: null,
    province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "centroid", matchlevel: "street" } },
  };
  const out = evaluateGeocodeCandidate(inputHaedo, candidate);
  assert.equal(out.level, LEVEL.LOW);
  assert.ok(out.reasons.includes("locality mismatch"));
});

test("provincia distinta: mismo criterio que localidad -> low", () => {
  const candidate = {
    address: "Estrada 500",
    postalCode: "1706",
    locality: "Haedo",
    province: "Córdoba",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "point", matchlevel: "building" } },
  };
  const out = evaluateGeocodeCandidate(inputHaedo, candidate);
  assert.equal(out.level, LEVEL.LOW);
  assert.ok(out.reasons.includes("province mismatch"));
});

test("resultado city-level: cae a nivel ciudad/county -> low, aunque la localidad coincida", () => {
  // Caso real auditado: "Ruta Provincial 9 S/N" en Campana cayó a
  // matchlevel "county" (con matchcode "fallback", cubierto aparte). Acá se
  // aísla el motivo "solo nivel ciudad/county" con locality/matchcode OK,
  // para no confundirlo con el motivo "localidad no coincide".
  const candidate = {
    address: null,
    postalCode: null,
    locality: "Campana",
    province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "centroid", matchlevel: "county" } },
  };
  const out = evaluateGeocodeCandidate(
    { direccion: "Ruta Provincial 9 S/N", codigoPostal: "2804", localidad: "Campana", provincia: "Buenos Aires" },
    candidate
  );
  assert.equal(out.level, LEVEL.LOW);
  assert.match(out.reasons.join(" "), /county-level result/);
});

test("resultado city-level SIN localidad en el candidato: también low (por localidad faltante o por nivel, cualquiera de las dos razones es válida)", () => {
  // El caso real auditado ("Ruta Provincial 9 S/N" -> Campana county) no
  // trae locality en absoluto: cae en el chequeo de localidad primero.
  const candidate = {
    address: null,
    postalCode: null,
    locality: null,
    province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "fallback", matchtype: "centroid", matchlevel: "county" } },
  };
  const out = evaluateGeocodeCandidate(
    { direccion: "Ruta Provincial 9 S/N", codigoPostal: "2804", localidad: "Campana", provincia: "Buenos Aires" },
    candidate
  );
  assert.equal(out.level, LEVEL.LOW);
});

test("matchcode fallback a nivel building igual es low: LocationIQ ya está avisando que es una aproximación", () => {
  const candidate = {
    address: "Estrada 500",
    postalCode: "1706",
    locality: "Haedo",
    province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "fallback", matchtype: "point", matchlevel: "building" } },
  };
  const out = evaluateGeocodeCandidate(inputHaedo, candidate);
  assert.equal(out.level, LEVEL.LOW);
  assert.ok(out.reasons.some((r) => r.includes("fallback")));
});

test("sin matchQuality (defensivo): con algo que parece un número de calle, medium; sin nada, low", () => {
  const conAltura = evaluateGeocodeCandidate(inputHaedo, {
    address: "Estrada 500", postalCode: "1706", locality: "Haedo", province: "Buenos Aires", providerMetadata: {},
  });
  assert.equal(conAltura.level, LEVEL.MEDIUM);

  const sinAltura = evaluateGeocodeCandidate(inputHaedo, {
    address: "Estrada", postalCode: null, locality: "Haedo", province: "Buenos Aires", providerMetadata: {},
  });
  assert.equal(sinAltura.level, LEVEL.LOW);
});

test("múltiples candidatos razonables: cada uno se evalúa de forma independiente", () => {
  const buenCandidato = {
    address: "Estrada 500", postalCode: "1706", locality: "Haedo", province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "point", matchlevel: "building" } },
  };
  const candidatoAmbiguo = {
    address: "Estrada", postalCode: "1706", locality: "Morón", province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "centroid", matchlevel: "street" } },
  };
  const out1 = evaluateGeocodeCandidate(inputHaedo, buenCandidato);
  const out2 = evaluateGeocodeCandidate(inputHaedo, candidatoAmbiguo);
  assert.equal(out1.level, LEVEL.HIGH);
  assert.equal(out2.level, LEVEL.LOW, "Morón no es Haedo: localidad no coincide");
});

test("sin CP ni localidad para comparar: no penaliza por ausencia, solo evalúa lo que hay", () => {
  const out = evaluateGeocodeCandidate(
    { direccion: "Estrada 500" }, // sin codigoPostal/localidad/provincia
    {
      address: "Estrada 500", postalCode: "1706", locality: "Haedo", province: "Buenos Aires",
      providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "point", matchlevel: "building" } },
    }
  );
  assert.equal(out.level, LEVEL.HIGH);
});

test("importance NO influye en el resultado (es notoriedad global, no calidad de match)", () => {
  const candidateBase = {
    address: "Estrada 500", postalCode: "1706", locality: "Haedo", province: "Buenos Aires",
    providerMetadata: { matchQuality: { matchcode: "exact", matchtype: "point", matchlevel: "building" } },
  };
  const conImportanceBaja = { ...candidateBase, providerMetadata: { ...candidateBase.providerMetadata, importance: 0.0001 } };
  const conImportanceAlta = { ...candidateBase, providerMetadata: { ...candidateBase.providerMetadata, importance: 0.9 } };
  assert.equal(evaluateGeocodeCandidate(inputHaedo, conImportanceBaja).level, LEVEL.HIGH);
  assert.equal(evaluateGeocodeCandidate(inputHaedo, conImportanceAlta).level, LEVEL.HIGH);
});
