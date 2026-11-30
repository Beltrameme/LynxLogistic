// QR de la etiqueta de Mercado Libre que imprimió la tienda, para verlo en
// Lista de envíos.
//
// Hay que guardarlo mientras se puede: ML entrega la etiqueta
// (/shipment_labels) solo mientras el envío está ready_to_ship, y en prod la
// mitad de los paquetes sale unas dos horas después de impresa (medido el
// 3-nov-2026: 10 % antes de 12 min, 90 % antes de 6 h). Entra por dos caminos
// y gana el primero que llega (nunca se pisa):
//   - la tarea (labelQrJob): pide en ZPL las etiquetas que la tienda YA
//     imprimió (delivery_ml_data.date_first_printed) y que todavía no salieron.
//     Ya impresas, ML las deja reimprimir: pedirlas no cambia nada para la
//     tienda. Las que no se imprimieron no se piden nunca.
//   - el escaneo (resolveScan): el texto del QR leído de la etiqueta física.
//     Cubre lo que salió antes de la tarea y lo que entra por LightData.

const JSZip = require("jszip");
const QRCode = require("qrcode-svg");
const { ML_API, bearer } = require("../../utils/ml/client");
const { validToken } = require("../../utils/ml/tokens");

const SOURCES = { LABEL: "ml_label", SCAN: "scan" };
const BATCH_SIZE = 50;      // tope de /shipment_labels por llamada
const MAX_ATTEMPTS = 6;     // y cada intento a no menos de RETRY_MINUTES del anterior
const RETRY_MINUTES = 10;
const LABEL_TIMEOUT_MS = Number(process.env.ML_HTTP_TIMEOUT_MS) || 20000;

/* ---------- reglas puras ---------- */

// Número de envío que trae el texto de un QR de ML. Se carga recién acá
// (resolveScan requiere este archivo).
function qrShipmentId(text) {
  const ml = require("../scan/resolveScan").parseMlQr(text);
  return ml ? ml.tracking : null;
}

// ¿Es el texto de un QR de etiqueta de ML (JSON o query-string)? Un número
// solo es un tracking tipeado: no es el QR.
function isLabelQrText(raw) {
  const s = String(raw ?? "").trim();
  if (!s || /^\d+$/.test(s)) return false;
  return qrShipmentId(s) !== null;
}

// ^FH: los caracteres van como _hh (hexa) dentro del campo.
function decodeFieldHex(data, indicator = "_") {
  const esc = indicator.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return data.replace(new RegExp(`${esc}([0-9A-Fa-f]{2})`, "g"), (_, h) => String.fromCharCode(parseInt(h, 16)));
}

// El campo de un ^BQ arranca con «<corrección><modo>,»: QA, (automático),
// o en modo manual QM,A / QM,N (+ el texto) o QM,B0123 (bytes con largo).
function stripQrFieldPrefix(data) {
  const m = data.match(/^[HQML]([AM]),/);
  if (!m) return data;
  let rest = data.slice(m[0].length);
  if (m[1] === "M") {
    if (/^B\d{4}/.test(rest)) rest = rest.slice(5);
    else if (/^[ANK]/.test(rest)) rest = rest.slice(1);
  }
  return rest;
}

// Los QR de un texto ZPL: [{ payload, shipmentId }] por etiqueta (^XA…^XZ).
// shipmentId sale del propio QR (JSON de ML) o, si el QR no lo trae y la
// etiqueta tiene un solo QR, del primer número de envío impreso que figure
// en `expectedIds`.
function qrsFromZpl(zpl, expectedIds = []) {
  const out = [];
  const text = String(zpl ?? "");
  const labelsZpl = text.split(/\^XZ/i).filter((s) => /\^XA/i.test(s));
  for (const label of labelsZpl) {
    const found = [];
    // Un ^BQ y el ^FD…^FS que le sigue; el ^FH puede venir antes del ^FD.
    const re = /\^BQ[^\^]*((?:\^(?!FD)[A-Z0-9]{2}[^\^]*)*)\^FD([\s\S]*?)\^FS/gi;
    let m;
    while ((m = re.exec(label)) !== null) {
      const fh = m[1].match(/\^FH(.?)/i);
      let data = m[2];
      if (fh) data = decodeFieldHex(data, fh[1] && fh[1] !== "^" ? fh[1] : "_");
      const payload = stripQrFieldPrefix(data).trim();
      if (payload) found.push(payload);
    }
    for (const payload of found) {
      let shipmentId = qrShipmentId(payload);
      if (!shipmentId && found.length === 1) shipmentId = expectedIds.find((id) => label.includes(String(id))) ?? null;
      out.push({ payload, shipmentId });
    }
  }
  return out;
}

// La respuesta de /shipment_labels?response_type=zpl2 es un .zip con el .txt
// adentro; si viniera el texto suelto, se usa tal cual.
async function zplFromResponse(buffer) {
  const buf = Buffer.from(buffer);
  if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) { // «PK»
    const zip = await JSZip.loadAsync(buf);
    const parts = [];
    for (const name of Object.keys(zip.files).sort()) {
      if (zip.files[name].dir) continue;
      parts.push(await zip.files[name].async("string"));
    }
    return parts.join("\n");
  }
  return buf.toString("utf8");
}

// El QR dibujado para el panel: SVG con viewBox en módulos, un trazo por
// tramo horizontal de negros (unos 3 KB; el .svg() de qrcode-svg pesa ~56 KB
// por QR y la página pide veinte). 4 módulos de margen, como pide el estándar.
function qrSvg(payload) {
  const { modules, moduleCount: n } = new QRCode({ content: String(payload), ecl: "M", padding: 0 }).qrcode;
  const quiet = 4;
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!modules[y][x]) continue;
      let w = 1;
      while (x + w < n && modules[y][x + w]) w++;
      d += `M${x + quiet} ${y + quiet}h${w}v1h-${w}z`;
      x += w - 1;
    }
  }
  const size = n + quiet * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

/* ---------- Mercado Libre ---------- */

// Pide las etiquetas en ZPL con el token de la tienda. Un error trae
// upstreamStatus y el `error` de ML (p. ej. not_printable_status).
async function fetchLabelsZpl(sellerId, shipmentIds, { fetchImpl = fetch, token = validToken } = {}) {
  const { access_token } = await token(sellerId);
  const url = `${ML_API}/shipment_labels?shipment_ids=${shipmentIds.map(encodeURIComponent).join(",")}&response_type=zpl2`;
  let res;
  try {
    res = await fetchImpl(url, { headers: bearer(access_token), signal: AbortSignal.timeout(LABEL_TIMEOUT_MS) });
  } catch (e) {
    const err = new Error(`Mercado Libre no respondió: ${e.message}`);
    err.statusCode = 502;
    throw err;
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (!res.ok) {
    let data = null;
    try { data = JSON.parse(body.toString("utf8")); } catch { data = null; }
    const err = new Error(data?.message || data?.error || `Mercado Libre respondió ${res.status}`);
    err.statusCode = 502;
    err.upstreamStatus = res.status;
    err.mlError = data?.error ?? null;
    throw err;
  }
  return zplFromResponse(body);
}

/* ---------- contra la base ---------- */

// Guarda el QR si el envío todavía no tiene uno. Devuelve true si lo guardó.
async function saveQr(db, deliveryId, payload, source) {
  const { rowCount } = await db.query(
    `INSERT INTO public.delivery_label_qr (delivery_id, payload, source, obtained_at, updated_at)
     VALUES ($1, $2, $3, NOW(), NOW())
     ON CONFLICT (delivery_id) DO UPDATE
        SET payload = EXCLUDED.payload, source = EXCLUDED.source, obtained_at = NOW(), updated_at = NOW(), last_error = NULL
      WHERE public.delivery_label_qr.payload IS NULL`,
    [deliveryId, payload, source]
  );
  return rowCount > 0;
}

// Un intento fallido de la tarea (para espaciar y cortar los reintentos).
async function recordAttempt(db, deliveryId, error) {
  await db.query(
    `INSERT INTO public.delivery_label_qr (delivery_id, attempts, last_attempt_at, last_error, updated_at)
     VALUES ($1, 1, NOW(), $2, NOW())
     ON CONFLICT (delivery_id) DO UPDATE
        SET attempts = public.delivery_label_qr.attempts + 1, last_attempt_at = NOW(),
            last_error = EXCLUDED.last_error, updated_at = NOW()
      WHERE public.delivery_label_qr.payload IS NULL`,
    [deliveryId, String(error ?? "").slice(0, 300)]
  );
}

// Lo leído al escanear un paquete. Solo el texto de un QR de ML (no un
// tracking tipeado). Nunca rompe el escaneo: el que llama ignora el error.
async function saveScanned(db, deliveryId, raw) {
  if (!deliveryId || !isLabelQrText(raw)) return false;
  return saveQr(db, deliveryId, String(raw).trim(), SOURCES.SCAN);
}

// Envíos de ML con la etiqueta ya impresa, todavía sin salir y sin QR
// guardado (o con un intento fallido que ya se puede repetir). Arranca por
// delivery_status.status_ml (los que no salieron son pocos) para no leer el
// crudo de ML de cada envío en cada pasada.
async function pendingLabels(db, { limit = 500 } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS delivery_id, d.tracking::text AS shipment_id,
            COALESCE(d.usuario_ml_id::text, m.raw_shipment->>'sender_id') AS seller_id
       FROM public.deliveries d
       JOIN public.delivery_ml_data m ON m.delivery_id = d.id
       LEFT JOIN public.delivery_label_qr q ON q.delivery_id = d.id
      WHERE d.id IN (SELECT st.delivery_id FROM public.delivery_status st WHERE st.status_ml = 'ready_to_ship')
        AND m.date_first_printed IS NOT NULL
        AND d.tracking IS NOT NULL
        AND COALESCE(d.usuario_ml_id::text, m.raw_shipment->>'sender_id') IS NOT NULL
        AND (q.delivery_id IS NULL
             OR (q.payload IS NULL AND q.attempts < $2
                 AND (q.last_attempt_at IS NULL OR q.last_attempt_at < NOW() - make_interval(mins => $3))))
      ORDER BY m.date_first_printed
      LIMIT $1`,
    [limit, MAX_ATTEMPTS, RETRY_MINUTES]
  );
  return rows;
}

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

// Una pasada de la tarea. Agrupa por tienda (un token por tienda) y pide de a
// 50; si ML rechaza el lote entero, prueba uno por uno para que un envío que
// ya salió no frene a los demás.
async function tick(db, { fetchLabels = fetchLabelsZpl, limit = 500, log = console } = {}) {
  const pending = await pendingLabels(db, { limit });
  const out = { checked: pending.length, saved: 0, failed: 0 };
  const bySeller = new Map();
  for (const p of pending) {
    if (!bySeller.has(p.seller_id)) bySeller.set(p.seller_id, []);
    bySeller.get(p.seller_id).push(p);
  }

  async function saveFrom(zpl, group) {
    const qrs = qrsFromZpl(zpl, group.map((g) => g.shipment_id));
    for (const g of group) {
      const qr = qrs.find((q) => q.shipmentId === g.shipment_id);
      if (qr) {
        if (await saveQr(db, g.delivery_id, qr.payload, SOURCES.LABEL)) out.saved++;
      } else {
        await recordAttempt(db, g.delivery_id, "La etiqueta de Mercado Libre no trajo el QR de este envío");
        out.failed++;
      }
    }
  }

  for (const [sellerId, items] of bySeller) {
    for (const group of chunk(items, BATCH_SIZE)) {
      try {
        await saveFrom(await fetchLabels(sellerId, group.map((g) => g.shipment_id)), group);
      } catch (err) {
        if (group.length > 1 && err.upstreamStatus >= 400 && err.upstreamStatus < 500) {
          for (const g of group) {
            try { await saveFrom(await fetchLabels(sellerId, [g.shipment_id]), [g]); }
            catch (e) { await recordAttempt(db, g.delivery_id, e.mlError ?? e.message); out.failed++; }
          }
        } else {
          for (const g of group) await recordAttempt(db, g.delivery_id, err.mlError ?? err.message);
          out.failed += group.length;
          log.error?.(`[label-qr] tienda ${sellerId}: ${err.message}`);
        }
      }
    }
  }
  return out;
}

// Los QR guardados de varios envíos, con el dibujo listo para el panel.
async function forDeliveries(db, ids) {
  const { rows } = await db.query(
    `SELECT delivery_id::int AS delivery_id, payload, source, obtained_at
       FROM public.delivery_label_qr
      WHERE delivery_id = ANY($1::bigint[]) AND payload IS NOT NULL`,
    [ids]
  );
  return rows.map((r) => ({ ...r, svg: qrSvg(r.payload) }));
}

module.exports = {
  SOURCES, MAX_ATTEMPTS,
  isLabelQrText, qrsFromZpl, zplFromResponse, qrSvg, decodeFieldHex,
  fetchLabelsZpl, saveQr, saveScanned, pendingLabels, tick, forDeliveries,
};
