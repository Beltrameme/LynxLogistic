// Datos de ejemplo que comparten las pruebas del planificador: un depósito,
// tres puntos, su matriz, un formulario y una respuesta.
const pl = require("./index");

const DEP = { id: "larrazabal", lat: -34.6, lng: -58.5 };
const A = { lat: -34.61, lng: -58.51 };
const B = { lat: -34.62, lng: -58.52 };
const C = { lat: -34.63, lng: -58.53 };

// Matriz chica: depósito, A, B, C. Tiempos en segundos, distancias en metros.
function matriz() {
  const puntos = [[DEP.lat, DEP.lng], [A.lat, A.lng], [B.lat, B.lng], [C.lat, C.lng]];
  const T = [
    [0, 600, 1200, 1800],
    [600, 0, 600, 1200],
    [1200, 600, 0, 600],
    [1800, 1200, 600, 0],
  ];
  const D = T.map((fila) => fila.map((s) => s * 10)); // 10 m por segundo
  return pl.crearMatriz({ puntos, tiempos: T, distancias: D });
}

function problema(over = {}) {
  const reglas = { ...pl.reglasPorDefecto(), ...(over.reglas || {}) };
  return {
    version: "1",
    fecha: "2026-11-25",
    deposito: DEP,
    reglas,
    envios: over.envios || [
      { id: "e1", ...A, zona: null, cp: "1702", bultos: 1 },
      { id: "e2", ...B, zona: null, cp: "1704", bultos: 1 },
      { id: "e3", ...C, zona: "CABA", cp: "1425", bultos: 1 },
      { id: "e4", lat: null, lng: null, zona: null, cp: null, bultos: 1 },
    ],
    choferes: over.choferes || [
      { id: "c1", tipo: "chofer", vehiculo: "auto", deposito_id: "larrazabal", pago_por_envio: 2000 },
      { id: "c2", tipo: "chofer", vehiculo: "moto", deposito_id: "larrazabal", pago_por_envio: 1500 },
    ],
  };
}

function respuesta(recorridos, sinAsignar = [{ envio_id: "e4", motivo: "SIN_COORDENADAS" }]) {
  return { version: "1", fecha: "2026-11-25", motor: { nombre: "prueba" }, recorridos, sin_asignar: sinAsignar };
}

module.exports = { DEP, matriz, problema, respuesta };
