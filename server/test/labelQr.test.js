// QR de la etiqueta de ML (labelQrService): leer el ZPL de /shipment_labels,
// la pasada de la tarea y lo que guarda el escaneo. Sin DB real: base de
// mentira que anota lo que se escribió.
const test = require("node:test");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const svc = require("../current/delivery/labelQrService");
const scan = require("../current/scan/resolveScan");

const qrJson = (id, extra = {}) => JSON.stringify({ id: String(id), sender_id: 1000002, hash_code: `h${id}`, security_digit: "0", ...extra });
const label = (id, field) => `^XA^CI28^FO40,40^A0N,30,30^FDEnvío ${id}^FS^FO420,60^BQN,2,6${field}^FS^XZ`;

test("ZPL: el QR de una etiqueta (QA, automático) sale entero y con su envío", () => {
  const out = svc.qrsFromZpl(label("45000000001", `^FDQA,${qrJson("45000000001")}`));
  assert.equal(out.length, 1);
  assert.equal(out[0].shipmentId, "45000000001");
  assert.deepEqual(JSON.parse(out[0].payload).hash_code, "h45000000001");
});

test("ZPL: varias etiquetas en un archivo, con ^FH (hexa) y corrección L", () => {
  const hex = qrJson("45000000003").replace(/[{}]/g, (c) => `_${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const zpl = [
    label("45000000002", `^FDLA,${qrJson("45000000002")}`),
    label("45000000003", `^FH^FDQA,${hex}`),
    "^XA^FO10,10^BCN,80^FD45000000004^FS^XZ", // solo código de barras: sin QR
  ].join("\n");
  const out = svc.qrsFromZpl(zpl);
  assert.deepEqual(out.map((q) => q.shipmentId), ["45000000002", "45000000003"]);
  assert.equal(out[1].payload, qrJson("45000000003"));
});

test("ZPL: un QR que no dice el envío se asigna por el número impreso en esa etiqueta", () => {
  const out = svc.qrsFromZpl(label("45000000005", "^FDQA,ML-QR-OPACO-123"), ["45000000099", "45000000005"]);
  assert.deepEqual(out, [{ payload: "ML-QR-OPACO-123", shipmentId: "45000000005" }]);
});

test("respuesta zpl2: el .zip se abre y el texto suelto se usa tal cual", async () => {
  const zpl = label("45000000006", `^FDQA,${qrJson("45000000006")}`);
  const zip = new JSZip();
  zip.file("Etiqueta de envio.txt", zpl);
  assert.equal(await svc.zplFromResponse(await zip.generateAsync({ type: "nodebuffer" })), zpl);
  assert.equal(await svc.zplFromResponse(Buffer.from(zpl)), zpl);
});

test("¿texto de QR de ML?: JSON y query-string sí; un tracking tipeado o basura no", () => {
  assert.equal(svc.isLabelQrText(qrJson("45000000007")), true);
  assert.equal(svc.isLabelQrText("https://x/?id=45000000007&sender_id=9"), true);
  assert.equal(svc.isLabelQrText("45000000007"), false);
  assert.equal(svc.isLabelQrText("hola"), false);
  assert.equal(svc.isLabelQrText(""), false);
});

test("el dibujo del QR es un SVG con viewBox", () => {
  const svg = svc.qrSvg(qrJson("45000000008"));
  assert.match(svg, /<svg[^>]*viewBox=/);
});

// Base de mentira para la tarea: `pending` son los candidatos; anota los QR
// guardados y los intentos fallidos.
function fakeDb(pending) {
  const db = { saved: [], attempts: [] };
  db.query = async (sql, params) => {
    if (/FROM public\.deliveries d\s+JOIN public\.delivery_ml_data/.test(sql)) return { rows: pending };
    if (/INSERT INTO public\.delivery_label_qr \(delivery_id, payload/.test(sql)) { db.saved.push({ id: params[0], payload: params[1], source: params[2] }); return { rowCount: 1 }; }
    if (/INSERT INTO public\.delivery_label_qr \(delivery_id, attempts/.test(sql)) { db.attempts.push({ id: params[0], error: params[1] }); return { rowCount: 1 }; }
    throw new Error(`consulta inesperada: ${sql.slice(0, 80)}`);
  };
  return db;
}
const row = (delivery_id, shipment_id, seller_id) => ({ delivery_id, shipment_id, seller_id });
const silentLog = { log: () => {}, error: () => {} };

test("tarea: pide por tienda, de a lote, y guarda cada QR en su envío", async () => {
  const db = fakeDb([row(1, "45000000011", "S1"), row(2, "45000000012", "S1"), row(3, "45000000013", "S2")]);
  const calls = [];
  const fetchLabels = async (seller, ids) => { calls.push([seller, ids]); return ids.map((id) => label(id, `^FDQA,${qrJson(id)}`)).join("\n"); };
  const out = await svc.tick(db, { fetchLabels, log: silentLog });
  assert.deepEqual(calls, [["S1", ["45000000011", "45000000012"]], ["S2", ["45000000013"]]]);
  assert.deepEqual(db.saved.map((s) => [s.id, s.source]), [[1, "ml_label"], [2, "ml_label"], [3, "ml_label"]]);
  assert.equal(JSON.parse(db.saved[1].payload).id, "45000000012");
  assert.deepEqual(out, { checked: 3, saved: 3, failed: 0 });
});

test("tarea: si ML rechaza el lote, prueba uno por uno y anota el que no se pudo", async () => {
  const db = fakeDb([row(1, "45000000021", "S1"), row(2, "45000000022", "S1")]);
  const fetchLabels = async (_seller, ids) => {
    if (ids.includes("45000000022")) {
      const e = new Error("Estado no permitido"); e.upstreamStatus = 400; e.mlError = "not_printable_status"; throw e;
    }
    return label(ids[0], `^FDQA,${qrJson(ids[0])}`);
  };
  const out = await svc.tick(db, { fetchLabels, log: silentLog });
  assert.deepEqual(db.saved.map((s) => s.id), [1]);
  assert.deepEqual(db.attempts, [{ id: 2, error: "not_printable_status" }]);
  assert.deepEqual(out, { checked: 2, saved: 1, failed: 1 });
});

test("tarea: sin token o ML caído se anota el intento de todos, sin reintentar uno por uno", async () => {
  const db = fakeDb([row(1, "45000000031", "S9"), row(2, "45000000032", "S9")]);
  let calls = 0;
  const fetchLabels = async () => { calls++; const e = new Error("User not authenticated"); e.statusCode = 404; throw e; };
  const out = await svc.tick(db, { fetchLabels, log: silentLog });
  assert.equal(calls, 1);
  assert.deepEqual(db.attempts.map((a) => a.id), [1, 2]);
  assert.equal(out.failed, 2);
});

test("tarea: una etiqueta sin el QR del envío queda como intento fallido", async () => {
  const db = fakeDb([row(1, "45000000041", "S1")]);
  const out = await svc.tick(db, { fetchLabels: async () => "^XA^FO10,10^BCN,80^FD45000000041^FS^XZ", log: silentLog });
  assert.equal(db.saved.length, 0);
  assert.equal(db.attempts.length, 1);
  assert.equal(out.failed, 1);
});

test("escaneo: guarda el texto del QR de ML; un tracking tipeado no", async () => {
  const db = fakeDb([]);
  assert.equal(await svc.saveScanned(db, 7, `  ${qrJson("45000000051")} `), true);
  assert.equal(await svc.saveScanned(db, 7, "45000000051"), false);
  assert.deepEqual(db.saved, [{ id: 7, payload: qrJson("45000000051"), source: "scan" }]);
});

test("escaneo: el resolvedor pasa el QR de ML a guardar y un error ahí no frena la operación", async () => {
  const pool = {
    async query(sql, params) {
      if (/WHERE tracking = \$1::bigint/.test(sql)) return { rows: params[0] === "45000000061" ? [{ id: 61 }] : [] };
      if (/SELECT tracking::text AS tracking, tipo_envio/.test(sql)) return { rows: [{ tracking: "45000000061", tipo_envio: "directo", usuario_ml_id: null }] };
      if (/account_data/.test(sql)) return { rows: [] };
      throw new Error(`consulta inesperada: ${sql.slice(0, 80)}`);
    },
  };
  const got = [];
  const raw = qrJson("45000000061");
  const r = await scan.resolveScan(pool, raw, { deps: { saveLabelQr: async (_db, id, text) => got.push([id, text]) } });
  assert.equal(r.deliveryId, 61);
  assert.deepEqual(got, [[61, raw]]);

  const original = console.error;
  console.error = () => {};
  try {
    const r2 = await scan.resolveScan(pool, raw, { deps: { saveLabelQr: async () => { throw new Error("tabla inexistente"); } } });
    assert.equal(r2.deliveryId, 61);
  } finally { console.error = original; }
});
