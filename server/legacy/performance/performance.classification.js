// Reglas de clasificación de Performance operativa.
//
// IMPORTANTE: `legacy.envios.estado` / `estado_ml` son texto libre sin
// enum ni CHECK (ver server/config/database.js). La auditoría previa del
// repo no encontró en ningún lado una lista canónica de valores reales —
// el único código en producción que reconoce algo de esto es:
//   - `isDelivered()` en src/utils/driverDeliveries.ts (busca "entreg")
//   - `resolveStatusTone()` en src/pages/SellerDeliveries.tsx (busca
//     "demorado", "reprogramado", "nadie", "pendiente")
// Estas son las ÚNICAS heurísticas ya validadas en código existente; se
// reusan tal cual acá en vez de inventar nuevas. NO existe en el repo
// ningún indicio de un estado "anulado por demora" — ver
// `CANCELLED_BY_DELAY_NOT_AVAILABLE` más abajo y las queries sugeridas en
// el servicio.

function normalizeText(value) {
  return String(value || "").toLowerCase();
}

function classifyEstado(estado, estadoMl) {
  const combined = `${normalizeText(estado)} ${normalizeText(estadoMl)}`;

  const delivered = combined.includes("entreg");
  const absent = combined.includes("nadie");
  const rescheduled = combined.includes("reprogramado");
  const delayed = combined.includes("demorado");
  const incident = absent || rescheduled || delayed;

  return {
    delivered,
    absent,
    rescheduled,
    delayed,
    incident,
    // "Correcto" = se entregó y no quedó ninguna incidencia conocida en el
    // texto de estado (cubre compuestos como "ENTREGADO CON DEMORA", si
    // existieran). "Incorrecto" = matchea una incidencia conocida,
    // entregado o no. Todo lo que no es ni una cosa ni la otra (en camino,
    // pendiente, asignado, vacío, etc.) queda afuera de ambos conteos y se
    // reporta como "other" a nivel agregado — no se fuerza a que todo
    // estado sea correcto/incorrecto.
    correct: delivered && !incident,
    incorrect: incident,
  };
}

module.exports = {
  classifyEstado,
};
