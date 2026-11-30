// Rótulo simulado de Paq.ar en formato 10x15 (el `labelFormat: "10x15"` del
// manual), armado con los datos reales de la orden. El manual apiPaqAr-v2 no
// trae una imagen del rótulo, solo documenta que /labels devuelve un PDF en
// base64: este layout sigue la estructura estándar de un rótulo de Correo
// (tracking con barras, destinatario grande, remitente, bulto) y declara en
// tres lugares que es un simulado sin valor postal, para que nadie lo pegue
// en un paquete de verdad.
//
// PDF crudo a mano, sin dependencias (mismo criterio que el resto del
// simulador). WinAnsiEncoding para poder escribir acentos en latin-1.

const ANCHO = 283.46; // 10 cm en puntos
const ALTO = 425.2; // 15 cm

function byteLen(texto) {
  return Buffer.byteLength(texto, "latin1");
}

// Texto seguro dentro de un literal PDF: escapa \ ( ) y baja a '?' lo que
// no entra en latin-1 (WinAnsi no lo puede representar).
function esc(texto) {
  return String(texto ?? "")
    .replace(/[\\()]/g, (c) => "\\" + c)
    .replace(/[^\x20-\xff]/g, "?");
}

function num(n) {
  return Number(n).toFixed(2).replace(/\.?0+$/, "");
}

function pesos(valor) {
  const entero = Math.round(Number(valor) || 0)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `$ ${entero}`;
}

function kilos(gramos) {
  const kg = (Number(gramos) || 0) / 1000;
  return `${kg.toFixed(kg < 10 ? 2 : 1).replace(".", ",")} kg`;
}

// Barras decorativas deterministas a partir del tracking: parecen un código
// de barras pero NO codifican nada (el rótulo es simulado; el real lo genera
// Correo). Deterministas para que el mismo TN dibuje siempre lo mismo.
function barras(trackingNumber, x, y, anchoMax, alto) {
  const ANCHOS = [1.6, 0.8, 2.4, 0.8, 1.6, 2.4, 0.8, 1.6];
  const tn = String(trackingNumber);
  const partes = [];
  let cursor = 0;

  const bloques = [[3, 1, 1, 1]]; // guarda inicial
  for (let i = 0; i < tn.length; i += 1) {
    const code = tn.charCodeAt(i);
    bloques.push([
      ANCHOS[(code + i) % 8],
      ANCHOS[(code * 3 + i) % 8] * 0.6,
      ANCHOS[(code * 7 + i * 5) % 8],
      ANCHOS[(code + i * 11) % 8] * 0.6,
    ]);
  }
  bloques.push([1, 1, 3, 1]); // guarda final

  for (const [barra1, espacio1, barra2, espacio2] of bloques) {
    partes.push({ w: barra1, barra: true }, { w: espacio1, barra: false });
    partes.push({ w: barra2, barra: true }, { w: espacio2, barra: false });
  }

  const total = partes.reduce((suma, p) => suma + p.w, 0);
  const escala = anchoMax / total;
  const inicio = x;
  let ops = "0 g\n";

  for (const parte of partes) {
    const w = parte.w * escala;
    if (parte.barra) {
      ops += `${num(inicio + cursor)} ${num(y)} ${num(w)} ${num(alto)} re f\n`;
    }
    cursor += w;
  }

  return ops;
}

function texto(fuente, cuerpo, x, y, contenido, gris) {
  const color = gris === undefined ? "0 g" : `${gris} g`;
  return `BT ${color} /${fuente} ${cuerpo} Tf ${num(x)} ${num(y)} Td (${esc(contenido)}) Tj ET\n`;
}

function textoBlanco(fuente, cuerpo, x, y, contenido) {
  return `BT 1 g /${fuente} ${cuerpo} Tf ${num(x)} ${num(y)} Td (${esc(contenido)}) Tj ET\n`;
}

const SERVICIOS = { CP: "Paq.ar Clasico", EP: "Paq.ar Expreso" };

// `marca` permite reusarlo para otro transportista simulado (Andreani): cambia
// el encabezado, el nombre de los servicios y la última línea del pie.
function generarRotuloPdf({ trackingNumber, payload, creada, marca = null }) {
  const orden = payload?.order ?? {};
  const destinatario = orden.shippingData ?? {};
  const remitente = orden.senderData ?? {};
  const bulto = orden.parcels?.[0] ?? {};
  const dims = bulto.dimensions ?? {};
  const aDomicilio = orden.deliveryType !== "agency";
  const servicio = (marca?.servicios ?? SERVICIOS)[orden.serviceType] ?? `Paq.ar (${orden.serviceType ?? "?"})`;
  const fecha = new Date(creada ?? Date.now());
  const fechaTexto = `${String(fecha.getDate()).padStart(2, "0")}/${String(
    fecha.getMonth() + 1
  ).padStart(2, "0")}/${fecha.getFullYear()}`;

  let c = "";

  // Marca de agua diagonal, primero para quedar detrás de todo.
  c += `BT 0.88 g /F2 50 Tf 0.707 0.707 -0.707 0.707 60 90 Tm (SIMULADO) Tj ET\n`;

  // Borde y encabezado.
  c += `0 g 1 w 8 8 ${num(ANCHO - 16)} ${num(ALTO - 16)} re S\n`;
  c += texto("F2", 12, 16, ALTO - 28, marca?.titulo ?? "CORREO ARGENTINO");
  c += texto("F2", 15, ANCHO - 72, ALTO - 29, marca?.subtitulo ?? "Paq.ar");
  c += `0.5 w 8 ${num(ALTO - 36)} m ${num(ANCHO - 8)} ${num(ALTO - 36)} l S\n`;

  // Banda negra: la aclaración principal de que esto no se impone.
  c += `0 g 8 ${num(ALTO - 56)} ${num(ANCHO - 16)} 16 re f\n`;
  c += textoBlanco("F2", 8.5, 34, ALTO - 51.5, "ROTULO SIMULADO - SIN VALOR POSTAL - NO IMPONER");

  // Servicio y fecha.
  const modalidad = aDomicilio ? "Entrega a domicilio" : `Entrega en sucursal ${orden.agencyId ?? ""}`;
  c += texto("F1", 9, 16, ALTO - 72, `Servicio: ${servicio} (${orden.serviceType ?? "?"})  -  ${modalidad}`);
  c += texto("F1", 8, 16, ALTO - 84, `Fecha de venta: ${fechaTexto}   Orden LynxPack #${orden.shipmentClientId ?? "?"}`);

  // Tracking: barras + número grande.
  c += barras(trackingNumber, 34, ALTO - 128, ANCHO - 68, 36);
  c += texto("F3", 12, 58, ALTO - 143, String(trackingNumber));

  // Destinatario.
  const topeDest = ALTO - 156;
  c += `0.75 w 14 ${num(topeDest - 104)} ${num(ANCHO - 28)} 104 re S\n`;
  c += texto("F2", 7.5, 18, topeDest - 11, "DESTINATARIO", 0.35);
  c += texto("F2", 11.5, 18, topeDest - 26, destinatario.name ?? "");
  if (aDomicilio) {
    const dir = destinatario.address ?? {};
    const pisoDepto = [dir.floor && `Piso ${dir.floor}`, dir.department && `Depto ${dir.department}`]
      .filter(Boolean)
      .join(" - ");
    c += texto("F1", 9.5, 18, topeDest - 40, `${dir.streetName ?? ""} ${dir.streetNumber ?? ""}`);
    if (pisoDepto) c += texto("F1", 9, 18, topeDest - 52, pisoDepto);
    c += texto("F2", 10, 18, topeDest - (pisoDepto ? 66 : 54), `CP ${dir.zipCode ?? ""} - ${dir.cityName ?? ""} (${dir.state ?? ""})`);
  } else {
    c += texto("F1", 9.5, 18, topeDest - 40, `Retira en sucursal: ${orden.agencyId ?? "?"}`);
    c += texto("F1", 8, 18, topeDest - 52, "Presentar DNI para el retiro");
  }
  c += texto("F1", 8.5, 18, topeDest - 82, `Tel: ${destinatario.phoneNumber ?? "-"}`);
  c += texto("F1", 8, 18, topeDest - 94, `${destinatario.email ?? ""}`);

  // Remitente.
  const topeRem = topeDest - 112;
  const dirRem = remitente.address ?? {};
  c += `0.75 w 14 ${num(topeRem - 52)} ${num(ANCHO - 28)} 52 re S\n`;
  c += texto("F2", 7.5, 18, topeRem - 11, "REMITENTE", 0.35);
  c += texto("F1", 9, 18, topeRem - 24, remitente.name ?? "");
  c += texto("F1", 8.5, 18, topeRem - 36, `${dirRem.streetName ?? ""} ${dirRem.streetNumber ?? ""} - CP ${dirRem.zipCode ?? ""} ${dirRem.cityName ?? ""} (${dirRem.state ?? ""})`);
  c += texto("F1", 8, 18, topeRem - 47, `Tel: ${remitente.phoneNumber ?? "-"}`);

  // Bulto.
  c += texto(
    "F1",
    8.5,
    16,
    topeRem - 66,
    `Bulto: ${kilos(bulto.productWeight)}  -  ${dims.height ?? "?"} x ${dims.width ?? "?"} x ${dims.depth ?? "?"} cm  -  Valor declarado: ${pesos(bulto.declaredValue)}`
  );

  // Pie: la explicación pedida, en el documento mismo.
  c += texto("F1", 6.5, 16, 26, "Documento de practica generado por LynxPack en modo simulado: asi se vera el rotulo", 0.35);
  c += texto("F1", 6.5, 16, 18, marca?.pie ?? "real de Paq.ar cuando se conecten las credenciales de Correo. Sin valor postal.", 0.35);

  const objetos = [
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n",
    "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n",
    `3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${num(ANCHO)} ${num(ALTO)}]/Contents 4 0 R` +
      "/Resources<</Font<</F1 5 0 R/F2 6 0 R/F3 7 0 R>>>>>>endobj\n",
    `4 0 obj<</Length ${byteLen(c)}>>stream\n${c}endstream\nendobj\n`,
    "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>endobj\n",
    "6 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica-Bold/Encoding/WinAnsiEncoding>>endobj\n",
    "7 0 obj<</Type/Font/Subtype/Type1/BaseFont/Courier-Bold/Encoding/WinAnsiEncoding>>endobj\n",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [];

  for (const objeto of objetos) {
    offsets.push(byteLen(pdf));
    pdf += objeto;
  }

  const xref = byteLen(pdf);
  pdf += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer<</Size ${objetos.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;

  return Buffer.from(pdf, "latin1").toString("base64");
}

module.exports = { generarRotuloPdf };
