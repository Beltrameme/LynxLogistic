// Reglas del planificador: todo sale de config.json (horarios, topes, carga,
// modo y matriz del motor, depósito y qué es cada cuenta de LightData).
// Se cambia ahí, sin tocar código; cada día se puede pisar pasando `reglas`
// o `cuentas` a buildFromSnapshot.

const { haversineKm } = require("../routes/routeOrder");

const CONFIG = Object.freeze(require("./config.json"));

const TIPOS_CUENTA = Object.freeze(["chofer", "sublogistica", "no_chofer"]);

function cuentasDe(tipo, cuentas = CONFIG.cuentas) {
  return Object.keys(cuentas).filter((k) => cuentas[k].tipo === tipo);
}

// Cuentas que no son choferes (depósitos, esperas, cierres): sus envíos no
// entran al formulario ni a la línea base.
const CUENTAS_NO_CHOFER = Object.freeze(cuentasDe("no_chofer"));

// Sublogísticas: sin tope diario y fuera de la carga objetivo de los choferes.
const SUBLOGISTICAS = Object.freeze(Object.fromEntries(cuentasDe("sublogistica").map((k) => [k, CONFIG.cuentas[k].nombre])));

const DEPOSITO_LARRAZABAL = Object.freeze({ ...CONFIG.deposito });

// Nombre de una estantería del depósito -> grupo (hoy, el partido). Las de un
// mismo grupo están juntas, así que retirar de varias no cuesta.
// "LOMAS DE ZAMORA - Temperley" -> "LOMAS DE ZAMORA"; "Comuna 4" -> "CABA";
// "GBA - Partido Tres De Febrero" -> "TRES DE FEBRERO"; "Sin clasificar" -> null.
function grupoDeEstanteria(nombre) {
  const partes = String(nombre || "").split(" - ").map((x) => x.trim());
  const crudo = /^GBA$/i.test(partes[0]) && partes[1] ? partes[1].replace(/^Partido\s+/i, "") : partes[0];
  const g = crudo.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/\s*\(.*$/, "").replace(/\s+/g, " ").trim();
  if (!g || g === "SIN CLASIFICAR" || /^ESTANTERIA \d+$/.test(g)) return null;
  return /^COMUNA \d+$/.test(g) ? "CABA" : g;
}

function zonaDeGrupo(grupo, zonas = CONFIG.zonas) {
  if (!grupo) return null;
  for (const [zona, grupos] of Object.entries(zonas)) if (grupos.includes(grupo)) return zona;
  return null;
}

// ¿La ubicación sirve para planificar? LightData manda 0,0 cuando no pudo
// ubicar la dirección, y a veces un punto en otra provincia. Lo que quede a
// más de `radioKm` del depósito cuenta como sin ubicación: un solo punto así
// hace que el servicio de mapas rechace la matriz de todo el día.
function ubicacionValida(lat, lng, deposito = CONFIG.deposito, radioKm = CONFIG.radio_maximo_km) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return haversineKm({ lat, lng }, deposito) <= radioKm;
}

const VEHICULOS = Object.freeze(["moto", "auto", "utilitario", "utilitario++"]);

function reglasPorDefecto() {
  return JSON.parse(JSON.stringify(CONFIG.reglas));
}

// "15:30" -> segundos desde medianoche.
function hhmmASeg(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm));
  if (!m) throw new Error(`Hora inválida: ${hhmm}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60;
}

function segAHhmm(seg) {
  const s = Math.max(0, Math.round(seg));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// Vehículo cargado a mano en driver_data ("Moto 110", "auto", "") -> tipo.
// Sin dato cuenta como auto (supuesto de Lean, 26-nov).
function normalizarVehiculo(texto) {
  const t = String(texto || "").trim().toLowerCase();
  if (!t) return "auto";
  if (/utilitario\s*\+\+|utilitario\s*grande|furg[oó]n|master/.test(t)) return "utilitario++";
  const primera = t.split(/\s+/)[0];
  if (primera.startsWith("moto")) return "moto";
  if (primera.startsWith("util") || primera.startsWith("camioneta") || primera.startsWith("kangoo")) return "utilitario";
  return "auto";
}

// Hora de salida que corresponde a un envío según su zona (la ola más tardía
// que nombra esa zona; si ninguna la nombra, la general = la más temprana).
// Las salidas anticipadas (09:30, 12:30) no cuentan acá: ver salidasAnticipadas.
function salidaDeZona(reglas, zona) {
  const normales = reglas.salidas.filter((s) => !s.anticipada);
  const todas = normales.length ? normales : reglas.salidas;
  const generales = todas.filter((s) => !s.zonas || s.zonas.length === 0);
  const base = Math.min(...(generales.length ? generales : todas).map((s) => hhmmASeg(s.hora)));
  const propias = todas.filter((s) => zona && s.zonas && s.zonas.includes(zona));
  return propias.length ? Math.max(...propias.map((s) => hhmmASeg(s.hora))) : base;
}

// Salidas anticipadas, en segundos y de la más temprana a la más tardía: antes
// de la general sale una parte de los choferes con lo que ya está en el depósito.
function salidasAnticipadas(reglas) {
  const general = salidaDeZona(reglas, null);
  const horas = reglas.salidas.filter((s) => s.anticipada).map((s) => hhmmASeg(s.hora)).filter((h) => h < general);
  return [...new Set(horas)].sort((a, b) => a - b);
}

// ¿El envío ya está en el depósito para una salida anticipada del día `fecha`?
// Tiene que haber ingresado al menos `minutos_cierre_de_salida` antes (10 por
// defecto; Nico, 1-dic-2026). Sin hora de ingreso, no.
function ingresadoPara(envio, fecha, salidaSeg, reglas) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(String(envio.ingreso || ""));
  if (!m) return false;
  if (m[1] !== fecha) return m[1] < fecha;
  const cierre = Math.round((reglas.minutos_cierre_de_salida ?? 10) * 60);
  return Number(m[2]) * 3600 + Number(m[3]) * 60 + cierre <= salidaSeg;
}

module.exports = {
  CONFIG,
  TIPOS_CUENTA,
  cuentasDe,
  CUENTAS_NO_CHOFER,
  SUBLOGISTICAS,
  DEPOSITO_LARRAZABAL,
  grupoDeEstanteria,
  zonaDeGrupo,
  ubicacionValida,
  VEHICULOS,
  reglasPorDefecto,
  hhmmASeg,
  segAHhmm,
  normalizarVehiculo,
  salidaDeZona,
  salidasAnticipadas,
  ingresadoPara,
};
