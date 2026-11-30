// colectaImport.js: normalización de TARIFA/DESCUENTO, matching Cliente ->
// Store y aplicación de la configuración "clean". Puro donde se puede
// (normalización/matching, sin DB); applyCleanConfig se prueba contra
// Postgres real con Stores sintéticos propios (mismo patrón dbAvailable
// que el resto de server/test/).
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeTarifa,
  normalizeDescuento,
  buildMatchIndex,
  matchClienteToStore,
  classifyRows,
  applyCleanConfig,
} = require("../legacy/liquidaciones/colectaImport");

// --- normalizeTarifa ---------------------------------------------------

test("normalizeTarifa - BA/BF/BC/ST (con espacios) son los únicos mapeos automáticos", () => {
  assert.deepEqual(normalizeTarifa("BA"), { kind: "STANDARD", value: "BA" });
  assert.deepEqual(normalizeTarifa(" bc "), { kind: "STANDARD", value: "BC" });
  assert.deepEqual(normalizeTarifa("st"), { kind: "STANDARD", value: "ST" });
});

test("normalizeTarifa - TARIFA CERO / DRESS / TARIFA STANDARD nunca se mapean a BA/BF/BC/ST", () => {
  assert.equal(normalizeTarifa("TARIFA CERO").kind, "TARIFA_CERO");
  assert.equal(normalizeTarifa("Dress").kind, "DRESS");
  assert.equal(normalizeTarifa("tarifa standard").kind, "TARIFA_STANDARD");
});

test("normalizeTarifa - el 0 numérico de PARTICULAR no es una tarifa", () => {
  const r = normalizeTarifa(0);
  assert.equal(r.kind, "NUMERIC_ZERO_OR_OTHER");
  assert.notEqual(r.kind, "STANDARD");
});

test("normalizeTarifa - vacío/undefined es EMPTY, no se inventa una tarifa", () => {
  assert.equal(normalizeTarifa(undefined).kind, "EMPTY");
  assert.equal(normalizeTarifa("").kind, "EMPTY");
  assert.equal(normalizeTarifa("   ").kind, "EMPTY");
});

// --- normalizeDescuento -------------------------------------------------

test("normalizeDescuento - números pasan tal cual (0, 0.05, 0.1, 0.15, 0.2)", () => {
  for (const v of [0, 0.05, 0.1, 0.15, 0.2]) {
    assert.deepEqual(normalizeDescuento(v), { kind: "NUMERIC", value: v });
  }
});

test("normalizeDescuento - EN REVISION nunca es 0", () => {
  const r = normalizeDescuento("EN REVISION");
  assert.equal(r.kind, "EN_REVISION");
  assert.notEqual(r.kind, "NUMERIC");
});

test("normalizeDescuento - vacío/undefined nunca es 0 confirmado", () => {
  assert.equal(normalizeDescuento(undefined).kind, "EMPTY");
  assert.equal(normalizeDescuento("").kind, "EMPTY");
});

// --- matchClienteToStore -------------------------------------------------

function fixtureIndex() {
  return buildMatchIndex(
    [
      { legacy_nombre_fantasia: "LOVE IS BACK", store_id: 1 },
      { legacy_nombre_fantasia: "LOVE IS BACK 1", store_id: 1 },
      { legacy_nombre_fantasia: "PPB", store_id: 2 },
    ],
    [
      { id: 1, nombre_fantasia: "Love Is Back" },
      { id: 2, nombre_fantasia: "Pensado por Bebés" },
      { id: 3, nombre_fantasia: "SQUADRA" },
    ]
  );
}

test("match - resuelve primero por legacy_store_map exacto", () => {
  const idx = fixtureIndex();
  const r = matchClienteToStore("PPB", idx);
  assert.equal(r.storeId, "2");
  assert.equal(r.method, "legacy_store_map_exact");
});

test("match - si no hay alias legacy, resuelve por nombre exacto de Store", () => {
  const idx = fixtureIndex();
  const r = matchClienteToStore("SQUADRA", idx);
  assert.equal(r.storeId, "3");
  assert.equal(r.method, "store_name_exact");
});

test("match - TRIM+UPPERCASE solo resuelve si hay un único candidato inequívoco", () => {
  const idx = fixtureIndex();
  const r = matchClienteToStore("squadra", idx); // minúsculas: no exact, cae al normalizado
  assert.equal(r.storeId, "3");
  assert.equal(r.method, "normalized_unambiguous");
});

test("match - un nombre que no está en ningún lado no se inventa (no_match)", () => {
  const idx = fixtureIndex();
  const r = matchClienteToStore("CLIENTE INEXISTENTE", idx);
  assert.equal(r.storeId, null);
  assert.equal(r.method, "no_match");
});

// --- classifyRows: clean vs excepción -------------------------------------

test("classifyRows - match + tarifa estándar + descuento numérico = clean", () => {
  const [r] = classifyRows(
    [{ cliente: "PPB", tarifaRaw: "ST", descuentoRaw: 0 }],
    { legacyMapRows: [{ legacy_nombre_fantasia: "PPB", store_id: 2 }], storeRows: [{ id: 2, nombre_fantasia: "Pensado por Bebés" }] }
  );
  assert.equal(r.clean, true);
});

test("classifyRows - sin Store, tarifa especial o descuento no numérico nunca es clean", () => {
  const ctx = { legacyMapRows: [{ legacy_nombre_fantasia: "PPB", store_id: 2 }], storeRows: [{ id: 2, nombre_fantasia: "Pensado por Bebés" }] };
  const [sinStore] = classifyRows([{ cliente: "DESCONOCIDO", tarifaRaw: "ST", descuentoRaw: 0 }], ctx);
  const [tarifaEspecial] = classifyRows([{ cliente: "PPB", tarifaRaw: "TARIFA CERO", descuentoRaw: 0 }], ctx);
  const [descuentoRevision] = classifyRows([{ cliente: "PPB", tarifaRaw: "ST", descuentoRaw: "EN REVISION" }], ctx);
  assert.equal(sinStore.clean, false);
  assert.equal(tarifaEspecial.clean, false);
  assert.equal(descuentoRevision.clean, false);
});

// --- applyCleanConfig: contra DB real, con Stores sintéticos propios -----

const { pool } = require("../config/database");
let dbAvailable = true;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});

test.after(async () => {
  await pool.end();
});

test("applyCleanConfig - aplica solo las filas clean, deja las excepciones sin tocar, es idempotente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const stamp = Date.now();
  const nameOk = `TEST COLECTA OK ${stamp}`;
  const nameException = `TEST COLECTA EXCEPCION ${stamp}`;
  let storeIdOk, storeIdException;

  try {
    const insertedOk = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, NULL) RETURNING id`, [nameOk]);
    storeIdOk = insertedOk.rows[0].id;
    const insertedExc = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, NULL) RETURNING id`, [nameException]);
    storeIdException = insertedExc.rows[0].id;

    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const tariffIdByName = new Map([["ST", tariffRow.rows[0].id]]);

    const classified = classifyRows(
      [
        { cliente: nameOk, tarifaRaw: "ST", descuentoRaw: 0.1 },
        { cliente: nameException, tarifaRaw: "TARIFA CERO", descuentoRaw: 0.1 },
      ],
      {
        legacyMapRows: [],
        storeRows: [
          { id: storeIdOk, nombre_fantasia: nameOk },
          { id: storeIdException, nombre_fantasia: nameException },
        ],
      }
    );

    const { applied, skipped } = await applyCleanConfig(pool, classified, { tariffIdByName });
    assert.equal(applied.length, 1);
    assert.equal(applied[0].cliente, nameOk);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].cliente, nameException);

    const after = await pool.query(
      `SELECT s.tarifa_id, COALESCE(fc.descuento,0)::float AS descuento
         FROM public.store_data s LEFT JOIN public.legacy_store_financial_config fc ON fc.store_id = s.id
        WHERE s.id = ANY($1::int[]) ORDER BY s.id`,
      [[storeIdOk, storeIdException]]
    );
    assert.equal(String(after.rows[0].tarifa_id), String(tariffRow.rows[0].id), "el Store clean debe tener la tarifa asignada");
    assert.equal(after.rows[0].descuento, 0.1);
    assert.equal(after.rows[1].tarifa_id, null, "el Store con excepción NUNCA se toca");

    // Idempotencia: correr de nuevo no debe fallar ni duplicar.
    const second = await applyCleanConfig(pool, classified, { tariffIdByName });
    assert.equal(second.applied.length, 1);
    const config = await pool.query(`SELECT count(*) FROM public.legacy_store_financial_config WHERE store_id = $1`, [storeIdOk]);
    assert.equal(config.rows[0].count, "1", "no debe duplicar la fila de config al reaplicar");
  } finally {
    if (storeIdOk) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeIdOk]);
    if (storeIdException) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeIdException]);
  }
});
