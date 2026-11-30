// Novedades Push de Andreani: los avisos de cambio de estado de los envíos.
//
// Etapa 1 — SOLO REGISTRAR. Todavía no sabemos qué forma tiene el cuerpo,
// así que cada aviso se guarda TAL COMO LLEGA en lynxpack_carrier_events y
// no mueve ninguna orden. Con los primeros avisos reales se ve el formato y
// recién ahí se conectan los estados a las órdenes.
//
// La URL es pública: el que llama tiene que traer el token compartido con
// Andreani (lo valida webhooks.js antes de llegar acá). Aun así lo que se
// guarda pasa por una lista blanca: de los encabezados solo los que sirven
// para diagnosticar, y ninguna credencial completa, ni en los encabezados
// ni en la query.

const CARRIER = "andreani";

// Encabezados que se guardan. El resto (cookies, otras credenciales, los
// que agregan los proxies) no hace falta para leer el aviso.
const ENCABEZADOS_GUARDADOS = new Set([
  "content-type",
  "user-agent",
  "x-forwarded-for",
  "x-request-id",
]);

// Claves de la query que pueden traer una credencial.
const CLAVE_SENSIBLE = /token|key|secret|auth|pass|sign/i;

// Se guarda que vino y su largo; del valor, solo el esquema si lo trae
// (p. ej. "Bearer"), nunca un pedazo del secreto.
function enmascarar(valor) {
  const texto = String(valor ?? "");
  const esquema = /^([A-Za-z]+) \S/.exec(texto);
  if (!esquema) return `*** (${texto.length} car.)`;
  return `${esquema[1]}… (${texto.length} car.)`;
}

// `encabezadoAuth` es el que trae el token (ANDREANI_WEBHOOK_HEADER): se
// guarda enmascarado, para ver que vino y con qué esquema.
function sanearEncabezados(headers = {}, { encabezadoAuth = "authorization" } = {}) {
  const auth = String(encabezadoAuth).toLowerCase();
  const saneados = {};
  for (const [nombre, valor] of Object.entries(headers ?? {})) {
    const clave = nombre.toLowerCase();
    if (clave === auth) saneados[nombre] = enmascarar(valor);
    else if (ENCABEZADOS_GUARDADOS.has(clave)) saneados[nombre] = valor;
  }
  return saneados;
}

function sanearQuery(query = {}) {
  const saneada = {};
  for (const [clave, valor] of Object.entries(query ?? {})) {
    saneada[clave] = CLAVE_SENSIBLE.test(clave)
      ? enmascarar(typeof valor === "object" ? JSON.stringify(valor) : valor)
      : valor;
  }
  return saneada;
}

// El cuerpo llega como objeto si Andreani manda JSON (lo parsea express.json)
// o como texto si manda otra cosa; un texto que es JSON válido se guarda
// como objeto, y si no, envuelto para que entre en la columna JSONB.
function normalizarCuerpo(body) {
  if (body == null || body === "") return null;
  if (typeof body === "object" && !Buffer.isBuffer(body)) return body;

  const texto = Buffer.isBuffer(body) ? body.toString("utf8") : String(body);
  try {
    const parseado = JSON.parse(texto);
    return parseado !== null && typeof parseado === "object" ? parseado : { raw: texto };
  } catch {
    return { raw: texto };
  }
}

// Número de envío para poder buscar los avisos de una orden. Los nombres
// salen de la API de Andreani (numeroDeEnvio en el alta y en /trazas); el
// formato del aviso no está confirmado, así que se prueba en el primer nivel
// y en un objeto `envio` anidado. Si no aparece queda NULL: el aviso igual
// se guarda entero.
const CLAVES_NUMERO = ["numeroDeEnvio", "numeroEnvio", "numero_de_envio", "numeroAndreani", "trackingNumber"];

function numeroDeEnvio(cuerpo) {
  if (!cuerpo || typeof cuerpo !== "object") return null;

  for (const fuente of [cuerpo, cuerpo.envio, cuerpo.Envio]) {
    if (!fuente || typeof fuente !== "object") continue;
    for (const clave of CLAVES_NUMERO) {
      const valor = fuente[clave];
      if (valor != null && valor !== "" && typeof valor !== "object") {
        return String(valor).slice(0, 64);
      }
    }
  }
  return null;
}

async function registrarNovedad(db, { headers, query, body, ip, encabezadoAuth }) {
  const cuerpo = normalizarCuerpo(body);
  const numero = numeroDeEnvio(cuerpo);

  const { rows } = await db.query(
    `INSERT INTO public.lynxpack_carrier_events
       (carrier, tracking_number, headers, query, body, remote_ip)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      CARRIER,
      numero,
      JSON.stringify(sanearEncabezados(headers, { encabezadoAuth })),
      JSON.stringify(sanearQuery(query)),
      cuerpo == null ? null : JSON.stringify(cuerpo),
      ip ?? null,
    ]
  );

  return { id: rows[0]?.id ?? null, trackingNumber: numero };
}

module.exports = {
  registrarNovedad,
  sanearEncabezados,
  sanearQuery,
  normalizarCuerpo,
  numeroDeEnvio,
};
