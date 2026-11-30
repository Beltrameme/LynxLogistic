// Procesamiento masivo de geolocalización (Fase 2, cierre), contra un
// Postgres REAL. batchGeocodeService.runConfirm abre sus PROPIAS conexiones
// (pool.connect() por ítem, a propósito: nada de una transacción larga
// sosteniendo la espera de LocationIQ ni abortando todo el lote por un
// error individual), así que estas pruebas usan fixtures COMMITEADOS con
// limpieza explícita al final — no el patrón tx()-y-rollback que usan las
// otras pruebas de Geo, porque una transacción externa sin commitear sería
// invisible para las conexiones separadas que abre runConfirm.
//
// LocationIQ va mockeado a nivel de geocodeService.searchAddress: ninguna
// prueba acá sale a internet.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 5,
  });
}

const geo = require("../current/delivery/geoService");
const shelves = require("../current/warehouse/shelfService");
const geocodeService = require("../current/delivery/geocoding/geocodeService");
const batch = require("../current/delivery/geocoding/batchGeocodeService");
const batchStore = require("../current/delivery/geocoding/batchStore");

// runPreview() geocodifica TODOS los pendientes de la base (no solo los que
// crea cada prueba): si dos pruebas del mismo archivo dejaran filas pending
// con la misma dirección mockeada, se contaminarían entre sí. Por eso cada
// prueba limpia sus PROPIOS envíos al terminar (try/finally), en vez de
// esperar al final del archivo — la limpieza global queda como red de
// seguridad si una prueba corta antes de tiempo.
const creados = [];
async function crearDelivery({
  direccion, codigoPostal, confirmedPostalCode = null, localidad = "Haedo", provincia = "Buenos Aires",
  opsStatus = "ENTERED", shelfId = null,
}) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, origen, nombre_fantasia, nombre_destinatario, direccion, codigo_postal, confirmed_postal_code, localidad, provincia, tipo_envio)
     VALUES ('external','tienda','Tienda Prueba','Destinatario',$1,$2,$3,$4,$5,'otro') RETURNING id::int AS id`,
    [direccion, codigoPostal, confirmedPostalCode, localidad, provincia]
  );
  const id = rows[0].id;
  creados.push(id);
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, updated_by, fecha_wynflex, ops_status, geo_status, shelf_id)
     VALUES ($1,'test',NOW(),$2,'pending',$3)`,
    [id, opsStatus, shelfId]
  );
  return id;
}

async function limpiar(ids) {
  if (ids.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::bigint[])`, [ids]);
}

test.after(async () => {
  if (!pool) return;
  if (creados.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::bigint[])`, [creados]);
  await pool.end();
});

// Reemplaza geocodeService.searchAddress por una tabla direccion -> candidatos,
// contando las llamadas. Se restaura al final de cada prueba.
function withMockGeocoder(table, fn) {
  const original = geocodeService.searchAddress;
  const calls = [];
  geocodeService.searchAddress = async (input) => {
    calls.push(input.direccion);
    const entry = table[input.direccion];
    if (entry === "error") throw new geocodeService.GeocodeError("geocoder caído");
    return entry || [];
  };
  return Promise.resolve(fn(calls)).finally(() => { geocodeService.searchAddress = original; });
}

const candidateHigh = (overrides = {}) => [{
  latitude: -34.61, longitude: -58.62, displayName: "Calle Alta 100, Haedo", address: "Calle Alta 100",
  postalCode: "1706", locality: "Haedo", province: "Buenos Aires", providerMetadata: {},
  confidence: { level: "high", reasons: ["street matched", "housenumber matched"] },
  ...overrides,
}];
const candidateMedium = [{
  latitude: -34.62, longitude: -58.63, displayName: "Calle Media 200, Haedo", address: "Calle Media 200",
  postalCode: "1706", locality: "Haedo", province: "Buenos Aires", providerMetadata: {},
  confidence: { level: "medium", reasons: ["housenumber uncertain"] },
}];
const candidateLow = [{
  latitude: -34.63, longitude: -58.64, displayName: "Otra Provincia", address: null,
  postalCode: "9999", locality: "Otra", province: "Otra Provincia", providerMetadata: {},
  confidence: { level: "low", reasons: ["province mismatch"] },
}];

test("preview: no modifica ninguna fila de deliveries/delivery_status", { skip }, async () => {
  const ids = [];
  try {
    const id = await crearDelivery({ direccion: "Calle Alta 100", codigoPostal: "1706" });
    ids.push(id);
    await withMockGeocoder({ "Calle Alta 100": candidateHigh() }, async () => {
      await batch.runPreview(pool, { actor: "admin1" });
    });
    const row = (await pool.query(
      `SELECT d.confirmed_postal_code, d.delivery_latitude, d.delivery_longitude, ds.geo_status
         FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [id]
    )).rows[0];
    assert.equal(row.geo_status, "pending");
    assert.equal(row.delivery_latitude, null);
    assert.equal(row.delivery_longitude, null);
    assert.equal(row.confirmed_postal_code, null);
  } finally {
    await limpiar(ids);
  }
});

test("preview: clasifica alta/media/baja y un error individual no rompe el resto del lote", { skip }, async () => {
  const ids = [];
  try {
    const idHigh = await crearDelivery({ direccion: "Calle Alta 100", codigoPostal: "1706" });
    const idMedium = await crearDelivery({ direccion: "Calle Media 200", codigoPostal: "1706" });
    const idLow = await crearDelivery({ direccion: "Calle Baja 300", codigoPostal: "1706" });
    const idError = await crearDelivery({ direccion: "Calle Error 400", codigoPostal: "1706" });
    ids.push(idHigh, idMedium, idLow, idError);

    const out = await withMockGeocoder(
      { "Calle Alta 100": candidateHigh(), "Calle Media 200": candidateMedium, "Calle Baja 300": candidateLow, "Calle Error 400": "error" },
      () => batch.runPreview(pool, { actor: "admin1" })
    );

    // Se filtra por los propios deliveryId: runPreview procesa TODOS los
    // pendientes de la base compartida, no solo los de esta prueba.
    const byId = Object.fromEntries(out.items.map((it) => [it.deliveryId, it]));
    assert.equal(byId[idHigh].level, "high");
    assert.equal(byId[idMedium].level, "medium");
    assert.equal(byId[idLow].level, "low");
    assert.equal(byId[idError].level, "error");
    assert.ok(byId[idError].error);

    batchStore.remove(out.previewId);
  } finally {
    await limpiar(ids);
  }
});

test("confirm: aplica EXACTAMENTE el candidato del preview, nunca vuelve a geocodificar", { skip }, async () => {
  const ids = [];
  try {
    const id = await crearDelivery({ direccion: "Calle Alta 100", codigoPostal: "1706" });
    ids.push(id);

    const preview = await withMockGeocoder({ "Calle Alta 100": candidateHigh() }, () => batch.runPreview(pool, { actor: "admin1" }));
    const own = preview.items.find((it) => it.deliveryId === id);
    assert.equal(own.level, "high");

    // Si confirm volviera a geocodificar, este segundo mock (con coordenadas
    // distintas) sería el que ganaría — y el assert de abajo lo detectaría.
    const out = await withMockGeocoder({ "Calle Alta 100": [{ ...candidateHigh()[0], latitude: -1, longitude: -1 }] }, (calls) =>
      batch.runConfirm(pool, { previewId: preview.previewId, deliveryIds: [id], actor: "admin1" }).then((r) => ({ r, calls }))
    );
    assert.equal(out.calls.length, 0, "confirm no debe llamar al geocoder");
    assert.equal(out.r.confirmed.length, 1);
    assert.equal(out.r.confirmed[0].deliveryId, id);

    const row = (await pool.query(`SELECT delivery_latitude, delivery_longitude FROM public.deliveries WHERE id = $1`, [id])).rows[0];
    assert.equal(Number(row.delivery_latitude), -34.61);
    assert.equal(Number(row.delivery_longitude), -58.62);
  } finally {
    await limpiar(ids);
  }
});

test("confirm: escribe geo_status/geo_resolved_at/geo_resolved_by/geo_source y no toca codigo_postal", { skip }, async () => {
  const ids = [];
  try {
    const id = await crearDelivery({ direccion: "Calle Alta 100", codigoPostal: "ILEGIBLE-PERO-CONFIRMADO", confirmedPostalCode: "1706" });
    ids.push(id);

    const preview = await withMockGeocoder({ "Calle Alta 100": candidateHigh() }, () => batch.runPreview(pool, { actor: "admin1" }));
    const result = await batch.runConfirm(pool, { previewId: preview.previewId, deliveryIds: [id], actor: "admin2" });
    assert.equal(result.confirmed.length, 1);
    assert.equal(result.confirmed[0].deliveryId, id);

    const row = (await pool.query(
      `SELECT d.codigo_postal, d.confirmed_postal_code, ds.geo_status, ds.geo_source, ds.geo_resolved_at, ds.geo_resolved_by
         FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [id]
    )).rows[0];
    assert.equal(row.codigo_postal, "ILEGIBLE-PERO-CONFIRMADO", "el CP recibido nunca se toca");
    assert.equal(row.confirmed_postal_code, "1706", "el CP confirmado preexistente se respeta, batch no lo pisa");
    assert.equal(row.geo_status, "resolved");
    assert.equal(row.geo_source, "manual");
    assert.ok(row.geo_resolved_at);
    assert.equal(row.geo_resolved_by, "admin2");
  } finally {
    await limpiar(ids);
  }
});

test("confirm: un envío resuelto por otro proceso entre preview y confirm se saltea y no se pisa", { skip }, async () => {
  const ids = [];
  try {
    const id = await crearDelivery({ direccion: "Calle Alta 100", codigoPostal: "1706" });
    ids.push(id);

    const preview = await withMockGeocoder({ "Calle Alta 100": candidateHigh() }, () => batch.runPreview(pool, { actor: "admin1" }));

    // Otro operador lo resuelve a mano mientras tanto, con una ubicación bien distinta.
    await geo.resolveManually(pool, id, { latitude: -10, longitude: -10, actor: "picker-otro" });

    const result = await batch.runConfirm(pool, { previewId: preview.previewId, deliveryIds: [id], actor: "admin1" });
    assert.equal(result.confirmed.length, 0);
    assert.equal(result.already_resolved.length, 1);
    assert.equal(result.already_resolved[0].deliveryId, id);

    const row = (await pool.query(`SELECT delivery_latitude, delivery_longitude, geo_resolved_by FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id=d.id WHERE d.id = $1`, [id])).rows[0];
    assert.equal(Number(row.delivery_latitude), -10, "la resolución del otro proceso no se pisa");
    assert.equal(row.geo_resolved_by, "picker-otro");
  } finally {
    await limpiar(ids);
  }
});

test("confirm: ejecuta reclassifyIfShelved sin mover shelf_id — queda detectable como Fuera de lugar", { skip }, async () => {
  const ids = [];
  let shelfId = null;
  try {
    const wid = await shelves.defaultWarehouseId(pool);
    await pool.query(`INSERT INTO public.postal_codes (code) VALUES ('1706') ON CONFLICT DO NOTHING`);
    const correcta = await shelves.createShelf(pool, { code: `B${Date.now().toString(36)}`, name: "Le corresponde" });
    shelfId = correcta.id;
    await shelves.replacePostalCodes(pool, correcta.id, "1706");
    const sinClas = await shelves.unclassifiedShelf(pool, wid);

    const id = await crearDelivery({
      direccion: "Calle Alta 100", codigoPostal: "1706", opsStatus: "SHELVED", shelfId: sinClas.id,
    });
    ids.push(id);

    const preview = await withMockGeocoder({ "Calle Alta 100": candidateHigh() }, () => batch.runPreview(pool, { actor: "admin1" }));
    const result = await batch.runConfirm(pool, { previewId: preview.previewId, deliveryIds: [id], actor: "admin1" });
    assert.equal(result.confirmed.length, 1);
    assert.equal(result.confirmed[0].misplaced, true);

    const row = (await pool.query(`SELECT shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
    assert.equal(row.shelf_id, sinClas.id, "shelf_id nunca se mueve automáticamente");

    const bandeja = await shelves.misplacedTray(pool, wid);
    assert.ok(bandeja.some((d) => d.id === id));
  } finally {
    await limpiar(ids);
    if (shelfId) await pool.query(`DELETE FROM public.warehouse_shelves WHERE id = $1`, [shelfId]);
  }
});

test("confirm: MEDIUM y LOW nunca entran al conjunto confirmable aunque se pase su deliveryId explícitamente", { skip }, async () => {
  const ids = [];
  try {
    const idMedium = await crearDelivery({ direccion: "Calle Media 200", codigoPostal: "1706" });
    const idLow = await crearDelivery({ direccion: "Calle Baja 300", codigoPostal: "1706" });
    ids.push(idMedium, idLow);

    const preview = await withMockGeocoder(
      { "Calle Media 200": candidateMedium, "Calle Baja 300": candidateLow },
      () => batch.runPreview(pool, { actor: "admin1" })
    );
    const result = await batch.runConfirm(pool, {
      previewId: preview.previewId, deliveryIds: [idMedium, idLow], actor: "admin1",
    });
    assert.equal(result.confirmed.length, 0);

    const rows = (await pool.query(`SELECT geo_status FROM public.delivery_status WHERE delivery_id = ANY($1::bigint[])`, [[idMedium, idLow]])).rows;
    assert.ok(rows.every((r) => r.geo_status === "pending"));
  } finally {
    await limpiar(ids);
  }
});

test("confirm: preview expirado o inexistente devuelve un error claro (410), no revienta", { skip }, async () => {
  await assert.rejects(
    () => batch.runConfirm(pool, { previewId: "no-existe", actor: "admin1" }),
    (err) => { assert.equal(err.statusCode, 410); return true; }
  );
});
