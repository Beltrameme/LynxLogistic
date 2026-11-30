// Etiqueta propia para los bultos que NO vienen de Mercado Libre.
//
// El circuito de planta identifica el bulto escaneando el QR de la etiqueta de
// Mercado Libre. Pero uno de cada diez envíos no es de ML (directos, Tienda
// Nube, turbo): hoy los etiqueta LightData, el sistema externo que estamos
// reemplazando. Desde acá los etiqueta Lynx.
//
// El código se ve así: LP00000123 4  ->  `LP` + 8 dígitos de la secuencia + un
// dígito verificador (Luhn). El verificador está para que un tipeo mal hecho
// no caiga sobre OTRO envío: sin él, `LP00000124` sería un bulto válido y el
// operador estantearía el paquete equivocado sin enterarse.
//
// El QR lleva `LYNX:PKG:<código>`, con el mismo prefijo que las estanterías
// (`LYNX:SHELF:`), así el escáner distingue por formato sin preguntar nada:
// JSON o número largo = Mercado Libre, LYNX:SHELF: = estantería,
// LYNX:PKG: = bulto nuestro.

const QRCode = require("qrcode-svg");
const { resolvePrice } = require("../tariff");

const PKG_PREFIX = "LYNX:PKG:";
const CODE_RE = /^LP(\d{8})(\d)$/;

class LabelError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "LabelError";
    this.statusCode = statusCode;
  }
}

/* ---------- reglas puras ---------- */

// Luhn sobre los 8 dígitos del cuerpo. Es el mismo algoritmo de las tarjetas:
// barato, y atrapa el 100 % de los errores de un dígito y casi todas las
// transposiciones de dos dígitos vecinos, que es como se tipea mal un código.
function checkDigit(body) {
  const digits = String(body).split("").map(Number);
  let sum = 0;
  // Se recorre de derecha a izquierda y se duplica uno de cada dos.
  for (let i = digits.length - 1, double = true; i >= 0; i--, double = !double) {
    let d = digits[i];
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

function codeFromSequence(n) {
  const body = String(Number(n)).padStart(8, "0");
  if (body.length > 8) throw new LabelError("La secuencia de códigos se pasó de 8 dígitos", 500);
  return `LP${body}${checkDigit(body)}`;
}

// Acepta el QR entero, el código pelado, en minúscula o con espacios/guiones
// que alguien haya agregado al dictarlo. Devuelve el código canónico o null.
function parsePackageCode(payload) {
  let s = String(payload ?? "").trim().toUpperCase();
  if (!s) return null;
  if (s.startsWith(PKG_PREFIX)) s = s.slice(PKG_PREFIX.length).trim();
  s = s.replace(/[\s-]/g, "");
  const m = CODE_RE.exec(s);
  if (!m) return null;
  return checkDigit(m[1]) === Number(m[2]) ? s : null;
}

// Distingue «esto no es una etiqueta nuestra» de «es la nuestra pero esta mal
// escrita»: sin esto, un codigo tipeado con un digito de mas devolvia el mismo
// «no se pudo leer» que un QR de otra cosa, y el operador no sabia si el bulto
// no era de Lynx o si se habia equivocado el.
function looksLikePackageCode(payload) {
  const s = String(payload ?? "").trim().toUpperCase();
  if (!s) return false;
  const body = s.startsWith(PKG_PREFIX) ? s.slice(PKG_PREFIX.length).trim() : s;
  return /^LP[\d\s-]+$/.test(body);
}

const qrPayload = (code) => `${PKG_PREFIX}${code}`;

// El QR suelto (sin la etiqueta alrededor), con el MISMO contenido y nivel de
// corrección que el de la etiqueta térmica -- para mostrarlo en pantalla. SVG
// responsivo (viewBox), sin tamaño fijo. Pura: no consulta ni escribe nada.
function qrSvg(code) {
  return new QRCode({
    content: qrPayload(code), padding: 1, width: 256, height: 256, ecl: "M", join: true, container: "svg-viewbox", xmlDeclaration: false,
  }).svg();
}

/* ---------- código en la base ---------- */

// Idempotente a propósito: pedir la etiqueta dos veces (el vendedor la imprime
// y después la planta la reimprime porque llegó rota) tiene que dar SIEMPRE el
// mismo código, o el bulto termina con dos identidades.
async function ensureCode(db, deliveryId) {
  const id = Number(deliveryId);
  if (!Number.isInteger(id) || id <= 0) throw new LabelError("Envío inválido");

  const existing = await db.query(
    `SELECT id::int AS id, lynx_code FROM public.deliveries WHERE id = $1`, [id]
  );
  if (!existing.rows.length) throw new LabelError(`El envío ${id} no existe`, 404);
  if (existing.rows[0].lynx_code) return existing.rows[0].lynx_code;

  const { rows } = await db.query(`SELECT nextval('public.lynx_code_seq') AS n`);
  const code = codeFromSequence(rows[0].n);

  // El WHERE lynx_code IS NULL es la carrera: si otra request lo asignó entre
  // el SELECT y el UPDATE, no se pisa y se devuelve el que quedó.
  const upd = await db.query(
    `UPDATE public.deliveries SET lynx_code = $2 WHERE id = $1 AND lynx_code IS NULL RETURNING lynx_code`,
    [id, code]
  );
  if (upd.rows.length) return upd.rows[0].lynx_code;

  const again = await db.query(`SELECT lynx_code FROM public.deliveries WHERE id = $1`, [id]);
  return again.rows[0]?.lynx_code ?? null;
}

async function findByCode(db, code) {
  const canonical = parsePackageCode(code);
  if (!canonical) return null;
  const { rows } = await db.query(
    `SELECT id::int AS id, tracking, lynx_code FROM public.deliveries WHERE lynx_code = $1`, [canonical]
  );
  return rows[0] ?? null;
}

/* ---------- la etiqueta ---------- */

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cut = (s, n) => (String(s ?? "").length > n ? String(s).slice(0, n - 1) + "…" : String(s ?? ""));

// Corta en dos renglones por la última palabra que entra antes de `maxChars`
// -- para observaciones largas ("timbre roto, llamar al llegar") que un
// cut() de una sola línea dejaba comidas a la mitad.
function wrapTwoLines(text, maxChars) {
  const s = String(text ?? "").trim();
  if (!s) return [];
  if (s.length <= maxChars) return [s];
  let breakAt = s.lastIndexOf(" ", maxChars);
  if (breakAt < Math.floor(maxChars * 0.4)) breakAt = maxChars;
  const line1 = s.slice(0, breakAt).trim();
  const rest = cut(s.slice(breakAt).trim(), maxChars);
  return [line1, rest];
}

// Plata en formato "$ 12.345" -- sin decimales (son pesos, no USD), con
// separador de miles. Nunca se usa para persistir ni para cálculo, solo
// para el texto de la etiqueta.
function formatMoney(n) {
  return "$" + Math.round(Number(n)).toLocaleString("es-AR");
}

// Zona (CABA/GBA1/GBA2/GBA3): se resuelve EN VIVO con el mismo resolvePrice()
// que ya usan POST /quote y POST /deliveries del External API (ver
// current/tariff.js) -- esta función no conoce reglas de zona ni de precio,
// solo repite el mismo lookup de 2 pasos (tarifa de la Store -> tier del CP,
// o del polígono si el envío tiene coordenadas y la configuración lo pide)
// que ya existe. Si la Store no tiene tarifa, o el CP no está cubierto, o el
// envío no tiene Store (alta manual sin store_id), se devuelve null: la
// etiqueta se imprime igual, solo sin banda de zona.
async function resolveZona(db, { storeId, postalCode, lat = null, lng = null }) {
  if (!storeId || !postalCode) return null;
  try {
    const storeRow = await db.query(`SELECT tarifa_id FROM public.store_data WHERE id = $1`, [storeId]);
    const tariffId = storeRow.rows[0]?.tarifa_id ?? null;
    if (!tariffId) return null;
    const cotizacion = await resolvePrice(db, tariffId, postalCode, { lat, lng });
    return cotizacion.covered ? cotizacion.tier : null;
  } catch {
    return null;
  }
}

// dd/mm/aaaa a mano (sin Intl/toLocaleString) porque fecha_wynflex es un
// timestamp SIN zona: node-postgres ya lo parsea con los componentes
// literales guardados (hora Argentina, ver TZ del proceso), así que leer
// getDate()/getMonth() directo es correcto -- cualquier formateo con
// locale/zona horaria de más podría correrlo un día.
function formatFechaCorta(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${d.getFullYear()}`;
}

// LabelData: la ÚNICA representación de "qué va en la etiqueta de este
// bulto", armada en un solo lugar a partir de la fila que ya trae
// labelFor() (zona/cobranza/teléfono/bultos/fecha ya resueltos ahí -- esta
// función es pura, no toca la base). Los dos renderers (térmica 100x150 y
// A4) consumen EXACTAMENTE este mismo objeto: ninguno vuelve a leer la
// delivery ni recalcula zona/cobranza/bultos por su cuenta, así que no hay
// forma de que la térmica y la A4 de un mismo bulto digan cosas distintas.
function toLabelData(delivery, { bultoNumero = 1, bultoTotal = 1 } = {}) {
  const localidadProvincia = [delivery.localidad, delivery.provincia].filter(Boolean).join(", ");
  const importeCobranza = delivery.importe_cobranza != null ? Number(delivery.importe_cobranza) : null;
  // Id para los clipPath del render A4 -- lynx_code es siempre LP + 9
  // dígitos (alfanumérico), pero se sanea igual por las dudas, nunca se
  // confía en que un dato de base sea válido como id de XML.
  const safeId = `${String(delivery.lynx_code ?? "x").replace(/[^a-zA-Z0-9]/g, "")}-${bultoNumero}`;
  return {
    code: String(delivery.lynx_code ?? ""),
    safeId,
    zona: delivery.zona || null,
    receiver: delivery.receiver || "",
    telefono: delivery.telefono || null,
    direccion: delivery.direccion || "",
    localidadProvincia: localidadProvincia || null,
    postal: delivery.postal_code_norm || delivery.codigo_postal || "—",
    observaciones: delivery.comentario_destino || delivery.aditional_notes || null,
    cobra: Number(importeCobranza) > 0,
    importeCobranza,
    bultoNumero,
    bultoTotal,
    fecha: formatFechaCorta(delivery.fecha_wynflex),
    store: delivery.store || null,
    accountName: delivery.account_name || null,
    externalReference: delivery.external_reference || null,
  };
}

// Apila secciones de arriba hacia abajo y reparte el espacio SOBRANTE como
// separación extra entre ellas -- así una etiqueta sin observación ni
// cobranza no deja una columna de vacío al final (queja real sobre la
// versión anterior), sino que lo que sí hay queda más espaciado y ocupa
// todo el alto real de la hoja. Las secciones ausentes (zona/observación/
// cobranza cuando no aplican) ni siquiera entran al arreglo -- no reservan
// altura.
function stackLayout(sections, { width, top, bottom, baseGap = 16 }) {
  const active = sections.filter(Boolean);
  if (!active.length) return "";
  const contentHeight = active.reduce((sum, s) => sum + s.h, 0);
  const minGaps = (active.length - 1) * baseGap;
  const extra = Math.max(0, bottom - top - contentHeight - minGaps);
  const gap = active.length > 1 ? baseGap + extra / (active.length - 1) : 0;
  let y = top;
  let out = "";
  for (const s of active) {
    out += s.draw(y, width);
    y += s.h + gap;
  }
  return out;
}

const FONT = "Helvetica, Arial, sans-serif";

// Térmica 100x150mm -- lienzo 400x600 (escala 4u = 1mm) para que el viewBox
// coincida exactamente con la hoja física. Blanco y negro puro a propósito
// (ver "LYNX — etiquetas, corrección de criterio visual"): sin colores,
// para que se vea igual de nítida en cualquier impresora térmica, y la
// jerarquía se construye con tamaño/peso/contraste (bandas negras), no con
// color. Inspirada en la estructura de la referencia LightData (zona en
// banda, QR grande, destinatario/dirección con protagonismo) pero sin
// copiarla gráficamente: tipografía propia, sin logo ajeno, y la cobranza
// -- que ahí era una línea más dentro de "Campos extra" -- acá es la
// sección más grande y de mayor contraste de toda la etiqueta.
// Una sola composición siempre (ver "LYNX — etiquetas, pasada visual
// final"): nunca hay una variante "simple" y otra "completa" -- es este
// mismo layout, y las secciones sin dato (zona/observación/cobranza, el
// badge de bulto) desaparecen solas por stackLayout/el condicional de
// abajo, nunca reservan hueco. baseGap subido a 16 (antes 12) a pedido
// explícito de más aire entre bloques; la línea fina antes de
// DESTINATARIO separa visualmente el bloque QR/metadata del bloque de
// datos del destinatario.
function renderThermalLabel(data) {
  const W = 400, H = 600;
  const MX = 20;
  const contentW = W - MX * 2;
  const QR_SIZE = 145;

  const qr = new QRCode({
    content: qrPayload(data.code), padding: 0, width: QR_SIZE, height: QR_SIZE, ecl: "M", join: true, container: "none",
  }).svg();

  const sections = [
    {
      h: 32,
      draw: (y) =>
        `<text x="${MX}" y="${y + 24}" font-family="${FONT}" font-size="28" font-weight="800" letter-spacing="1" fill="#111111">LYNX</text>`,
    },
    data.zona && {
      h: 42,
      draw: (y) =>
        `<rect x="0" y="${y}" width="${W}" height="42" fill="#111111"/>` +
        `<text x="${W / 2}" y="${y + 28}" text-anchor="middle" font-family="${FONT}" font-size="22" font-weight="700" letter-spacing="1" fill="#FFFFFF">${esc(data.zona)}</text>`,
    },
    {
      h: 182,
      draw: (y) => {
        const metaX = MX + QR_SIZE + 18;
        const metaLines = [
          data.fecha && `${data.fecha}`,
          data.store && `Tienda: ${cut(data.store, 24)}`,
          data.accountName && `Cuenta: ${cut(data.accountName, 24)}`,
          data.externalReference && `Ref: ${cut(data.externalReference, 22)}`,
        ].filter(Boolean);
        const metaSvg = metaLines
          .map((line, i) => `<text x="${metaX}" y="${y + 18 + i * 24}" font-family="${FONT}" font-size="13.5" fill="#000000">${esc(line)}</text>`)
          .join("");
        return (
          `<g transform="translate(${MX},${y})">${qr}</g>` +
          `<text x="${MX + QR_SIZE / 2}" y="${y + QR_SIZE + 24}" text-anchor="middle" font-family="${FONT}" font-size="18" font-weight="700" fill="#111111">${esc(data.code)}</text>` +
          metaSvg
        );
      },
    },
    {
      h: 54,
      draw: (y) =>
        `<line x1="${MX}" y1="${y}" x2="${W - MX}" y2="${y}" stroke="#D6D6D6" stroke-width="1.5"/>` +
        `<text x="${MX}" y="${y + 20}" font-family="${FONT}" font-size="11.5" font-weight="700" letter-spacing="1" fill="#000000">DESTINATARIO</text>` +
        `<text x="${MX}" y="${y + 46}" font-family="${FONT}" font-size="21" font-weight="700" fill="#111111">${esc(cut(data.receiver, 26))}</text>` +
        (data.telefono
          ? `<text x="${MX + contentW}" y="${y + 46}" text-anchor="end" font-family="${FONT}" font-size="14.5" font-weight="700" fill="#111111">${esc(data.telefono)}</text>`
          : ""),
    },
    {
      h: 54,
      draw: (y) =>
        `<text x="${MX}" y="${y + 12}" font-family="${FONT}" font-size="11.5" font-weight="700" letter-spacing="1" fill="#000000">DIRECCIÓN</text>` +
        `<text x="${MX}" y="${y + 33}" font-family="${FONT}" font-size="15" fill="#111111">${esc(cut(data.direccion, 42))}</text>` +
        `<text x="${MX}" y="${y + 51}" font-family="${FONT}" font-size="13" fill="#000000">${esc(data.localidadProvincia ? `${cut(data.localidadProvincia, 30)} · CP ${data.postal}` : `CP ${data.postal}`)}</text>`,
    },
    data.observaciones && {
      h: 38,
      draw: (y) => {
        const lines = wrapTwoLines(data.observaciones, 52);
        return (
          `<text x="${MX}" y="${y + 10}" font-family="${FONT}" font-size="11" font-weight="700" letter-spacing="1" fill="#000000">OBSERVACIÓN</text>` +
          lines.map((line, i) => `<text x="${MX}" y="${y + 25 + i * 15}" font-family="${FONT}" font-size="12" fill="#000000">${esc(line)}</text>`).join("")
        );
      },
    },
    data.cobra && {
      h: 70,
      draw: (y) =>
        `<rect x="0" y="${y}" width="${W}" height="70" fill="#111111"/>` +
        `<text x="${W / 2}" y="${y + 26}" text-anchor="middle" font-family="${FONT}" font-size="15" font-weight="700" letter-spacing="2" fill="#FFFFFF">COBRAR AL ENTREGAR</text>` +
        `<text x="${W / 2}" y="${y + 58}" text-anchor="middle" font-family="${FONT}" font-size="34" font-weight="800" fill="#FFFFFF">${esc(formatMoney(data.importeCobranza))}</text>`,
    },
  ];

  const bultoBadge =
    data.bultoTotal > 1
      ? `<rect x="${W - 100}" y="8" width="84" height="26" rx="13" fill="#111111"/>` +
        `<text x="${W - 58}" y="26" text-anchor="middle" font-family="${FONT}" font-size="14" font-weight="700" fill="#FFFFFF">BULTO ${data.bultoNumero}/${data.bultoTotal}</text>`
      : "";

  const body = stackLayout(sections, { width: contentW, top: 16, bottom: H - 16 });

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Bulto ${esc(data.code)}">
  <rect x="0" y="0" width="${W}" height="${H}" fill="#FFFFFF" stroke="#111111" stroke-width="3"/>
  ${body}
  ${bultoBadge}
</svg>`;
}

// A4 -- celda horizontal compacta pensada para varias por página, NO la
// etiqueta térmica escalada: layout propio de 3 columnas con límites
// REALES (ver "LYNX — etiquetas, pasada visual final": corrige overlaps
// confirmados -- dirección invadía la columna de zona/metadata, y el
// badge de bulto se superponía con la banda de zona). Cada columna tiene
// su propio clipPath (id derivado de data.safeId, único por bulto) como
// garantía dura: aunque un texto mida más de lo estimado, no puede
// invadir la columna vecina, nunca depende solo de contar caracteres.
// BULTO x/N se movió a la franja superior (junto a LYNX, lado opuesto) --
// ya no comparte columna con la zona, así que no hay con qué pisarse.
// Columnas B y C usan el mismo stackLayout() que la térmica: ninguna
// combinación de secciones opcionales puede superponerse entre sí.
function renderA4Cell(data) {
  const W = 540, H = 210;
  const id = data.safeId;

  const qr = new QRCode({
    content: qrPayload(data.code), padding: 0, width: 104, height: 104, ecl: "M", join: true, container: "none",
  }).svg();

  // Columnas: A (QR+código) 16-136, B (destinatario/dirección/obs) 150-382,
  // C (zona/metadata/cobranza) 396-524. 14px de aire entre columnas.
  const colA = { x: 16, w: 120 };
  const colB = { x: 150, w: 232 };
  const colC = { x: 396, w: 128 };
  const contentTop = 34, contentBottom = H - 14;

  const colBSections = [
    {
      h: 38,
      draw: (y) =>
        `<text x="${colB.x}" y="${y + 15}" font-family="${FONT}" font-size="15" font-weight="700" fill="#111111">${esc(cut(data.receiver, 30))}</text>` +
        (data.telefono ? `<text x="${colB.x}" y="${y + 33}" font-family="${FONT}" font-size="12" fill="#000000">${esc(data.telefono)}</text>` : ""),
    },
    {
      h: 44,
      draw: (y) =>
        `<text x="${colB.x}" y="${y + 14}" font-family="${FONT}" font-size="13" fill="#111111">${esc(cut(data.direccion, 36))}</text>` +
        `<text x="${colB.x}" y="${y + 32}" font-family="${FONT}" font-size="11.5" fill="#000000">${esc(data.localidadProvincia ? `${cut(data.localidadProvincia, 26)} · CP ${data.postal}` : `CP ${data.postal}`)}</text>`,
    },
    data.observaciones && {
      h: 34,
      draw: (y) => {
        const lines = wrapTwoLines(data.observaciones, 40).slice(0, 2);
        return (
          `<text x="${colB.x}" y="${y + 10}" font-family="${FONT}" font-size="9.5" font-weight="700" letter-spacing="0.5" fill="#000000">OBSERVACIÓN</text>` +
          lines.map((line, i) => `<text x="${colB.x}" y="${y + 23 + i * 12}" font-family="${FONT}" font-size="10.5" fill="#000000">${esc(line)}</text>`).join("")
        );
      },
    },
  ];

  const colCSections = [
    data.zona && {
      h: 26,
      draw: (y) =>
        `<rect x="${colC.x}" y="${y}" width="${colC.w}" height="26" fill="#111111"/>` +
        `<text x="${colC.x + colC.w / 2}" y="${y + 18}" text-anchor="middle" font-family="${FONT}" font-size="13" font-weight="700" letter-spacing="0.5" fill="#FFFFFF">${esc(data.zona)}</text>`,
    },
    (data.fecha || data.store || data.accountName || data.externalReference) && {
      h: [data.fecha, data.store, data.accountName, data.externalReference].filter(Boolean).length * 14,
      draw: (y) => {
        const lines = [
          data.fecha,
          data.store && `Tienda: ${cut(data.store, 18)}`,
          data.accountName && `Cuenta: ${cut(data.accountName, 18)}`,
          data.externalReference && `Ref: ${cut(data.externalReference, 16)}`,
        ].filter(Boolean);
        return lines
          .map((line, i) => `<text x="${colC.x}" y="${y + 9 + i * 14}" font-family="${FONT}" font-size="10" fill="#000000">${esc(line)}</text>`)
          .join("");
      },
    },
    data.cobra && {
      h: 40,
      draw: (y) =>
        `<rect x="${colC.x}" y="${y}" width="${colC.w}" height="40" fill="#111111"/>` +
        `<text x="${colC.x + colC.w / 2}" y="${y + 16}" text-anchor="middle" font-family="${FONT}" font-size="9.5" font-weight="700" letter-spacing="1" fill="#FFFFFF">COBRAR</text>` +
        `<text x="${colC.x + colC.w / 2}" y="${y + 33}" text-anchor="middle" font-family="${FONT}" font-size="15" font-weight="800" fill="#FFFFFF">${esc(formatMoney(data.importeCobranza))}</text>`,
    },
  ];

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Bulto ${esc(data.code)}">
  <defs>
    <clipPath id="clipA-${id}"><rect x="${colA.x}" y="${contentTop}" width="${colA.w}" height="${contentBottom - contentTop}"/></clipPath>
    <clipPath id="clipB-${id}"><rect x="${colB.x}" y="${contentTop}" width="${colB.w}" height="${contentBottom - contentTop}"/></clipPath>
    <clipPath id="clipC-${id}"><rect x="${colC.x}" y="${contentTop}" width="${colC.w}" height="${contentBottom - contentTop}"/></clipPath>
  </defs>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" fill="#FFFFFF" stroke="#111111" stroke-width="1.5"/>

  <text x="16" y="22" font-family="${FONT}" font-size="17" font-weight="800" letter-spacing="1" fill="#111111">LYNX</text>
  ${data.bultoTotal > 1
    ? `<rect x="460" y="8" width="66" height="18" rx="9" fill="#111111"/><text x="493" y="20.5" text-anchor="middle" font-family="${FONT}" font-size="10" font-weight="700" fill="#FFFFFF">BULTO ${data.bultoNumero}/${data.bultoTotal}</text>`
    : ""}
  <line x1="0" y1="30" x2="${W}" y2="30" stroke="#E4E4E4" stroke-width="1"/>

  <g clip-path="url(#clipA-${id})">
    <g transform="translate(${colA.x},${contentTop})">${qr}</g>
    <text x="${colA.x + colA.w / 2}" y="${contentTop + 104 + 16}" text-anchor="middle" font-family="${FONT}" font-size="12" font-weight="700" fill="#111111">${esc(data.code)}</text>
  </g>

  <g clip-path="url(#clipB-${id})">
    ${stackLayout(colBSections, { width: colB.w, top: contentTop, bottom: contentBottom, baseGap: 10 })}
  </g>

  <g clip-path="url(#clipC-${id})">
    ${stackLayout(colCSections, { width: colC.w, top: contentTop, bottom: contentBottom, baseGap: 10 })}
  </g>
</svg>`;
}

// Documento descargable listo para imprimir, para integradores de la
// External API (GET /v2/store/external/deliveries/:id/label?format=).
// Nunca genera un SVG nuevo -- recibe exactamente los `svgs`/`a4Cells` que
// ya arma labelFor() y solo los envuelve en el HTML/CSS de página. El CSS
// de acá replica a propósito (nunca se reimplementa la regla, se copia
// literal) el de src/lib/labelPrint.ts -- ese archivo es del bundle de
// React y este es Node, no hay forma de importarlo directo sin armar un
// paquete compartido nuevo (fuera de alcance de este cambio). Es la ÚNICA
// duplicación real que introduce esto, y es pura presentación (el shell
// HTML/CSS de la página), nunca LabelData ni una regla de negocio: si el
// día de mañana cambia el CSS de impresión de un lado, hay que replicarlo
// acá a mano -- documentado para que no se pierda.
function buildDownloadableDocument(svgPages, format, title) {
  const styles =
    format === "a4"
      ? `@page { size: A4; margin: 10mm; } * { box-sizing: border-box; } body { margin: 0; font-family: system-ui, sans-serif; } .labels-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6mm; } .label-cell { aspect-ratio: 540 / 210; break-inside: avoid; page-break-inside: avoid; } .label-cell svg { width: 100%; height: 100%; display: block; }`
      : `@page { size: 100mm 150mm; margin: 0; } * { box-sizing: border-box; } body { margin: 0; font-family: system-ui, sans-serif; } .label-page { width: 100%; height: 100vh; display: flex; align-items: center; justify-content: center; break-after: page; page-break-after: always; } .label-page:last-of-type { break-after: auto; page-break-after: auto; } .label-page svg { width: 100%; height: 100%; display: block; }`;
  const body =
    format === "a4"
      ? `<div class="labels-grid">${svgPages.map((svg) => `<div class="label-cell">${svg}</div>`).join("")}</div>`
      : svgPages.map((svg) => `<div class="label-page">${svg}</div>`).join("");
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${styles}</style></head><body>${body}</body></html>`;
}

// Backward-compat: el mismo labelSvg(delivery, opts) de siempre (tests/
// label-rules.test.js lo llama directo con un objeto suelto, sin pasar por
// labelFor/la base) -- ahora es un wrapper fino sobre toLabelData +
// renderThermalLabel, nunca un segundo generador de SVG.
function labelSvg(delivery, opts) {
  return renderThermalLabel(toLabelData(delivery, opts));
}

// Genera el código si falta y devuelve todo lo que hace falta para
// imprimir -- incluidos los N SVG de los N bultos del Delivery (ver
// migración `cantidad_bultos`), que es la ÚNICA lista que consumen tanto
// la impresión individual (delivery.js POST/GET /:id/label) como la
// masiva (POST /labels/print) como el External API: ninguna arma un SVG
// por su cuenta, todas piden esto. `svg` queda como el bulto 1 por
// compatibilidad con quien ya leía ese campo antes de que existiera
// `svgs` (cantidad_bultos=1 es, a propósito, exactamente lo mismo que
// devolvía esta función antes de este cambio).
async function labelFor(db, deliveryId) {
  const code = await ensureCode(db, deliveryId);
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.lynx_code, d.tracking, d.nombre_fantasia AS store,
            d.nombre_destinatario AS receiver, d.telefono_destinatario AS telefono,
            d.direccion, d.codigo_postal, d.postal_code_norm, d.localidad, d.provincia,
            d.comentario_destino, d.aditional_notes, d.cantidad_bultos, d.external_reference,
            d.store_id::int AS store_id, d.tipo_envio, d.delivery_latitude, d.delivery_longitude,
            df.importe_cobranza,
            a.display_name AS account_name,
            ds.fecha_wynflex
       FROM public.deliveries d
       LEFT JOIN public.delivery_financials df ON df.delivery_id = d.id
       LEFT JOIN public.account_data a ON a.id = d.account_id
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.id = $1`,
    [deliveryId]
  );
  const delivery = rows[0];
  if (!delivery) throw new LabelError(`El envío ${deliveryId} no existe`, 404);

  delivery.zona = await resolveZona(db, {
    storeId: delivery.store_id,
    postalCode: delivery.postal_code_norm ?? delivery.codigo_postal,
    lat: delivery.delivery_latitude,
    lng: delivery.delivery_longitude,
  });

  const bultoTotal = Number(delivery.cantidad_bultos) > 0 ? Number(delivery.cantidad_bultos) : 1;
  const svgs = [];
  const a4Cells = [];
  for (let bultoNumero = 1; bultoNumero <= bultoTotal; bultoNumero++) {
    const data = toLabelData(delivery, { bultoNumero, bultoTotal });
    svgs.push(renderThermalLabel(data));
    a4Cells.push(renderA4Cell(data));
  }

  return {
    delivery_id: delivery.id,
    code,
    qr_payload: qrPayload(code),
    store_id: delivery.store_id,
    receiver: delivery.receiver,
    postal_code: delivery.postal_code_norm ?? delivery.codigo_postal,
    zona: delivery.zona,
    cantidad_bultos: bultoTotal,
    importe_cobranza: delivery.importe_cobranza != null ? Number(delivery.importe_cobranza) : null,
    svg: svgs[0],
    svgs,
    a4Cells,
  };
}

// Etapa C: la PRIMERA vez que la tienda pide la etiqueta (por la API externa
// o imprimiéndola de a uno desde el panel) el envío pasa a TO_PICKUP
// («en preparación»). No es un estado operativo: public_status lo deriva de
// label_printed_at mientras ops_status sigue ENTERED (publicStatus.js), así
// que no se escribe ningún evento en delivery_ops_events.
//
// - Solo la primera vez: `label_printed_at IS NULL` en el mismo UPDATE. Dos
//   pedidos simultáneos no marcan dos veces; pedirla de nuevo no cambia la
//   fecha ni encola otro aviso.
// - Solo mientras ENTERED y solo etiquetas Lynx (LYNX_LABEL_CANDIDATE).
// - Marca y aviso en UNA sentencia: no puede quedar marcado sin su webhook.
// - No la llaman la vista previa del admin (trackingLinkService), la
//   reimpresión del depósito (warehouse.js) ni el escaneo. La impresión
//   masiva ya marca por su lado con /labels/mark-printed.
// - Sin backfill: los envíos viejos quedan como estaban.
//
// Devuelve true si esta llamada fue la que marcó.
async function markFirstRequest(db, deliveryId) {
  const { rows } = await db.query(
    `WITH marked AS (
       UPDATE public.delivery_status ds
          SET label_printed_at = NOW()
        WHERE ds.delivery_id = $1
          AND ds.label_printed_at IS NULL
          AND ds.ops_status = 'ENTERED'
          AND EXISTS (SELECT 1 FROM public.deliveries d WHERE d.id = ds.delivery_id AND ${LYNX_LABEL_CANDIDATE})
        RETURNING ds.delivery_id
     ), queued AS (
       INSERT INTO public.delivery_webhook_pending (delivery_id)
       SELECT delivery_id FROM marked
       ON CONFLICT (delivery_id) DO NOTHING
     )
     SELECT count(*)::int AS n FROM marked`,
    [deliveryId]
  );
  return rows[0].n > 0;
}

// Candidato a etiqueta Lynx (alias `d` de public.deliveries): sin tracking de
// Mercado Libre Y sin etiqueta de LightData. Un envío Directo/Tienda Nube que
// entró desde LightData no tiene tracking pero el bulto ya viene etiquetado
// por LightData (delivery_external_refs provider 'lightdata'): no se le
// imprime otra.
const LYNX_LABEL_CANDIDATE = `d.tracking IS NULL AND NOT EXISTS (
  SELECT 1 FROM public.delivery_external_refs r WHERE r.delivery_id = d.id AND r.provider = 'lightdata')`;

module.exports = {
  LabelError, PKG_PREFIX, LYNX_LABEL_CANDIDATE,
  checkDigit, codeFromSequence, parsePackageCode, looksLikePackageCode, qrPayload,
  ensureCode, findByCode, labelSvg, labelFor, markFirstRequest, qrSvg,
  toLabelData, renderThermalLabel, renderA4Cell, buildDownloadableDocument,
};
