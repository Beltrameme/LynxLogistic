// Reglas del planificador: todo sale de config.json (horarios, topes, carga,
// modo y matriz del motor, depósito y qué es cada cuenta de LightData).
// Se cambia ahí, sin tocar código; cada día se puede pisar pasando `reglas`
// o `cuentas` a buildFromSnapshot.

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
function salidaDeZona(reglas, zona) {
  const generales = reglas.salidas.filter((s) => !s.zonas || s.zonas.length === 0);
  const base = Math.min(...(generales.length ? generales : reglas.salidas).map((s) => hhmmASeg(s.hora)));
  const propias = reglas.salidas.filter((s) => zona && s.zonas && s.zonas.includes(zona));
  return propias.length ? Math.max(...propias.map((s) => hhmmASeg(s.hora))) : base;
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
  VEHICULOS,
  reglasPorDefecto,
  hhmmASeg,
  segAHhmm,
  normalizarVehiculo,
  salidaDeZona,
};
