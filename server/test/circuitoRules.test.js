// Reglas puras del circuito operativo: el resolvedor único de escaneo (qué es
// lo escaneado), la categoría de la conciliación, el día operativo y los
// avisos después del COMMIT. Sin base ni red.

const test = require("node:test");
const assert = require("node:assert/strict");

const scan = require("../current/scan/resolveScan");
require("../integrations/lightdata"); // registra la etiqueta de LightData
const labels = require("../current/delivery/labelService");
const rec = require("../integrations/lightdata/reconciliation");
const { todayAr } = require("../current/routes/claimService");
const { outbox } = require("../current/utils/outbox");

// Un código Lynx válido (con su dígito verificador), armado con la misma regla.
function validLynxCode() {
  for (let d = 0; d <= 9; d++) {
    const c = labels.parsePackageCode(`LP00012345${d}`);
    if (c) return c;
  }
  throw new Error("no encontré un código válido");
}

test("clasifica las tres etiquetas y la estantería", () => {
  const ld = scan.classify('{"local":"x","did":1600274,"cliente":812,"empresa":72}');
  assert.equal(ld.type, "provider");
  assert.equal(ld.provider, "lightdata");
  assert.equal(ld.parsed.externalId, "1600274");
  assert.equal(ld.parsed.foreign, false);

  const ml = scan.classify('{"id":"45678901234","sender_id":123,"hash_code":"x"}');
  assert.deepEqual([ml.type, ml.tracking, ml.sender_id], ["ml", "45678901234", "123"]);

  const code = validLynxCode();
  assert.deepEqual(scan.classify(code), { type: "lynx", code });
  assert.equal(scan.classify("LP1234").type, "lynx_typo", "empieza con LP pero no pasa el dígito");

  const shelf = scan.classify("LYNX:SHELF:3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90");
  assert.equal(shelf.type, "shelf");
});

test("LightData tipeado con prefijo LD: no se confunde con un tracking corto", () => {
  for (const raw of ["LD:1600274", "ld 1600274", "LD-1600274", "LD#1600274"]) {
    const c = scan.classify(raw);
    assert.equal(c.type, "provider", raw);
    assert.equal(c.parsed.externalId, "1600274", raw);
  }
  // Sin prefijo, un número corto sigue siendo el «tracking» de siempre.
  assert.deepEqual(scan.classify("1600274"), { type: "ml", tracking: "1600274", sender_id: null });
});

test("etiqueta de LightData de otra empresa: ajena", () => {
  const c = scan.classify('{"did":5,"empresa":99}');
  assert.equal(c.type, "provider");
  assert.equal(c.parsed.foreign, true);
});

test("vacío, campo tracking aparte y basura", () => {
  assert.equal(scan.classify("").type, "empty");
  assert.deepEqual(scan.classify(null, { tracking: "45678901234" }), { type: "ml", tracking: "45678901234", sender_id: null });
  assert.equal(scan.classify("hola mundo").type, "unknown");
  assert.equal(scan.classify('{"foo":1}').type, "unknown");
});

test("resolver: los errores de formato no tocan la base", async () => {
  const pool = { query: () => { throw new Error("no debería consultar"); } };
  await assert.rejects(() => scan.resolveScan(pool, ""), (e) => e.code === "EMPTY" && e.statusCode === 400);
  await assert.rejects(() => scan.resolveScan(pool, "basura"), (e) => e.code === "UNKNOWN_FORMAT");
  await assert.rejects(() => scan.resolveScan(pool, "LP1234"), (e) => e.code === "LYNX_CHECK_DIGIT");
  await assert.rejects(() => scan.resolveScan(pool, "LYNX:SHELF:3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90"), (e) => e.code === "SHELF_QR");
  const s = await scan.resolveScan(pool, "LYNX:SHELF:3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90", { allowShelf: true });
  assert.equal(s.kind, "shelf");
  await assert.rejects(() => scan.resolveScan(pool, '{"did":5,"empresa":99}'), (e) => e.code === "FOREIGN_LABEL");
});

test("resolver: el mismo envío por su etiqueta de Lynx, de LightData o de ML", async () => {
  const code = validLynxCode();
  // Base de mentira: deliveries 77 tiene ese código, el tracking 45678901234 y la ref lightdata 1600274.
  const pool = {
    async query(sql, params) {
      if (/lynx_code = \$1/.test(sql)) return { rows: params[0] === code ? [{ id: 77, tracking: "45678901234", lynx_code: code }] : [] };
      if (/FROM public.delivery_external_refs/.test(sql)) return { rows: params[0] === "lightdata" && params[1] === "1600274" ? [{ delivery_id: 77 }] : [] };
      if (/WHERE tracking = \$1::bigint/.test(sql)) return { rows: params[0] === "45678901234" ? [{ id: 77 }] : [] };
      if (/SELECT tracking::text AS tracking, tipo_envio/.test(sql)) return { rows: [{ tracking: "45678901234", tipo_envio: "directo", usuario_ml_id: null }] };
      if (/account_data/.test(sql)) return { rows: [] }; // ¿gobernado por LightData? no
      throw new Error(`consulta inesperada: ${sql.slice(0, 80)}`);
    },
  };
  const a = await scan.resolveScan(pool, code);
  const b = await scan.resolveScan(pool, '{"did":1600274,"empresa":72}');
  const c = await scan.resolveScan(pool, '{"id":"45678901234","sender_id":1}');
  assert.deepEqual([a.deliveryId, b.deliveryId, c.deliveryId], [77, 77, 77]);
  assert.deepEqual([a.via, b.via, c.via], ["lynx", "lightdata", "mercadolibre"]);
});

test("resolver: un Flex con OAuth se le pregunta a ML aunque se escanee con la etiqueta de LightData", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      if (/FROM public.delivery_external_refs/.test(sql)) return { rows: [{ delivery_id: 9 }] };
      if (/SELECT tracking::text AS tracking, tipo_envio/.test(sql)) return { rows: [{ tracking: "45678901234", tipo_envio: "flex", usuario_ml_id: "555" }] };
      throw new Error(`consulta inesperada: ${sql.slice(0, 80)}`);
    },
  };
  const r = await scan.resolveScan(pool, '{"did":1600274,"empresa":72}', { deps: { updateDeliveryMLStatus: async (u, t) => calls.push([u, t]) } });
  assert.equal(r.deliveryId, 9);
  assert.deepEqual(calls, [["555", "45678901234"]]);
});

test("conciliación: categoría de cada fila", () => {
  const since = "2026-10-15T16:00:00Z";
  const base = { origen: "Directo", store_ids: [5], first_seen_at: "2026-10-16T10:00:00Z" };
  const cat = (extra) => rec.categorize({ ...base, ...extra }, { since });
  assert.equal(cat({ ld_delivery_id: 1 }), "IN_CURRENT");
  assert.equal(cat({ ml_delivery_id: 1 }), "UNLINKED");
  assert.equal(cat({ excluded: true }), "EXCLUDED");
  assert.equal(cat({ decision: "SKIPPED_TERMINAL" }), "CLOSED_AT_SIGHT", "un cerrado al verlo es un faltante (Nico, 18-oct)");
  assert.equal(rec.CATEGORIES.CLOSED_AT_SIGHT.missing, true);
  assert.equal(cat({ store_ids: [] }), "STORE_UNMAPPED");
  assert.equal(cat({ store_ids: [1, 2] }), "STORE_AMBIGUOUS");
  assert.equal(cat({ origen: "MercadoLibre", decision: "OAUTH_PENDING" }), "OAUTH_PENDING");
  assert.equal(cat({ decision: "ERROR" }), "ERROR");
  assert.equal(cat({ candidate_delivery_id: 3 }), "STORE_LOADED");
  assert.equal(cat({ origen: "MercadoLibre", candidate_delivery_id: 3 }), "NOT_EVALUATED", "un ML no se vincula por destinatario");
  assert.equal(cat({ decision: "IMPORTED" }), "INCONSISTENT");
  assert.equal(cat({ first_seen_at: "2026-10-14T10:00:00Z" }), "BEFORE_ACTIVATION");
  assert.equal(cat({}), "NOT_EVALUATED");
});

test("conciliación: CSV con comillas y comas", () => {
  const csv = rec.toCsv([{ did: "1", cliente: 'Bazar "Don Tito", Morón', category: "STORE_UNMAPPED", missing: true }]);
  const [head, line] = csv.trim().split("\n");
  assert.equal(head, rec.CSV_COLUMNS.join(","));
  assert.ok(line.includes('"Bazar ""Don Tito"", Morón"'));
});

test("día operativo: Buenos Aires, no UTC", () => {
  // 23:30 de Buenos Aires del 17 = 02:30 UTC del 18
  assert.equal(todayAr(new Date("2026-10-18T02:30:00Z")), "2026-10-17");
  assert.equal(todayAr(new Date("2026-10-18T03:30:00Z")), "2026-10-18");
});

test("avisos: salen al vaciar la cola, y se descartan si la transacción falla", async () => {
  const sent = [];
  const box = outbox({ notify: async (u, m) => sent.push(["u", u, m.title]), notifyAdmins: async (m) => sent.push(["a", m.title]) });
  await box.notify(7, { title: "oferta" });
  box.add([{ userId: 8, message: { title: "otra" } }, { admins: true, message: { title: "alerta" } }]);
  assert.equal(sent.length, 0, "nada sale antes del flush");
  await box.flush();
  assert.deepEqual(sent, [["u", 7, "oferta"], ["u", 8, "otra"], ["a", "alerta"]]);
  await box.notify(9, { title: "x" });
  box.discard();
  await box.flush();
  assert.equal(sent.length, 3);
});
