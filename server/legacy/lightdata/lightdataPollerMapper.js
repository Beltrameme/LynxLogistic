// Traduce el contrato CRUDO de Lightdata (GET /externa/envios-colectados,
// snake_case, tal como lo devuelve la API real) al modelo interno de
// columnas de legacy.envios que consume el repository.
//
// Distinto de lightdata.mapper.js: ese sirve al contrato ya transformado
// que manda el collector externo por POST /v1/lightdata/sync (camelCase,
// con campos como accountName/total/driverCost que el endpoint real NO
// trae). Este archivo es la traducción para la fuente cruda nueva — ver la
// auditoría previa a esta implementación para el detalle campo por campo.
//
//   item crudo de Lightdata (snake_case)
//         ↓
//   lightdataPollerMapper.js   <- estás acá
//         ↓
//   modelo interno (columnas de legacy.envios, subconjunto POLLER_FIELDS)
//         ↓
//   lightdata.repository.js (SQL, upsertPollerBatch)
//
// A propósito NO reutiliza mapper.FIELD_MAP: son dos contratos externos
// distintos que solo coinciden en apuntar a la misma tabla.
//
// Esta integración es TOLERANTE, no de snapshot estricto (a diferencia del
// POST /sync): Lightdata es una fuente externa cruda sin control de Lynx
// sobre su calidad fila por fila. El único requisito duro es `idEnvio`
// válido — todo lo demás puede faltar sin que la fila se rechace (ver
// validateRawItem). Una fila inválida se SALTEA, nunca tira el batch
// completo (ver lightdataPollerService.js).

// LightData.cliente representa el Store/vendedor de Lynx (confirmado por el
// negocio, corrige la hipótesis inicial de la auditoría de que era el
// destinatario) — por eso mapea a nombre_fantasia, no a nombre_destinatario.
// No se resuelve ni se crea ningún Store acá: sigue viviendo como texto
// suelto en legacy.envios, igual que hoy. La asociación formal
// cliente -> Store es una etapa futura, fuera de este alcance.
//
// LightData.destinatario (campo nuevo del contrato real, no existía cuando
// se construyó este poller) SÍ es el receptor final del envío — mapea a
// nombre_destinatario. Nunca se confunde con `cliente`/`nombre_fantasia`:
// son dos personas/entidades distintas (Store vs. quien recibe el paquete).

function normText(value) {
  if (value === undefined || value === null) return null;
  const s = String(value);
  return s.length ? s : null;
}

// direccion_entrega.calle + .numero -> un único string "direccion", igual
// que el resto de la tabla (una sola columna de texto libre). Si ambos
// faltan, no se inventa un string vacío: queda NULL.
function joinAddress(calle, numero) {
  const parts = [calle, numero].map((v) => (v === undefined || v === null ? "" : String(v).trim())).filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}

// Único requisito duro: idEnvio presente y un entero positivo. Es el mismo
// criterio que ya usa lightdata.service.js para lightdataId (Number.isInteger,
// > 0) — mismo tipo de identificador, misma validación.
function validateRawItem(item) {
  if (item === null || typeof item !== "object" || Array.isArray(item)) {
    return { valid: false, reason: "el elemento no es un objeto" };
  }
  const raw = item.idEnvio;
  if (raw === undefined || raw === null || raw === "") {
    return { valid: false, reason: "falta idEnvio" };
  }
  const id = Number(raw);
  if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
    return { valid: false, reason: `idEnvio inválido: ${JSON.stringify(raw)}` };
  }
  return { valid: true, id };
}

// Convierte UN item crudo ya validado (ver validateRawItem) al modelo
// interno. Copia tal cual (incluido null/"" -> NULL vía normText): esta
// fuente es de estado ACTUAL, no de patch — cada corrida manda el estado
// completo del envío tal como lo tiene Lightdata en ese momento.
function toInternalModel(item) {
  const direccion = item.direccion_entrega || {};
  return {
    lightdata_id: Number(item.idEnvio),
    lightdata_empresa_id: normText(item.idEmpresa),
    numero_tracking: normText(item.shipment_id),
    id_venta_ml: normText(item.id_venta),
    origen: normText(item.origen),
    metodo_envio: normText(item.metodo_envio),
    estado: normText(item.estado),
    // Se copia LITERAL, sin reformatear ni parsear: performance.periods.js ya
    // tolera tanto "YYYY-MM-DD HH:MM[:SS]" como "DD/MM/YYYY HH:MM[:SS]" —
    // reformatear acá arriesgaría introducir un tercer formato no reconocido
    // por ese parser. Ver informe de implementación, punto de fecha_estado.
    fecha_estado: normText(item.fecha_estado),
    nombre_fantasia: normText(item.cliente),
    cadete: normText(item.chofer_asignado),
    fecha_colecta: normText(item.fecha_colectado),
    fecha_envio: normText(item.fecha_envio),
    fecha_venta: normText(item.fecha_venta),
    nombre_destinatario: normText(item.destinatario),
    tel_destinatario: normText(item.telefono),
    email_destinatario: normText(item.email),
    direccion: joinAddress(direccion.calle, direccion.numero),
    cp: normText(direccion.cp),
    localidad: normText(direccion.localidad),
    ciudad: normText(direccion.ciudad),
    latitud: normText(direccion.latitud),
    longitud: normText(direccion.longitud),
    observaciones: normText(item.comentarios),
    zonas_costos: normText(item.zona_costo),
    costo_envio: normText(item.costo_envio),
    bultos: normText(item.bultos),
    estado_ml: normText(item.estado_ml),
    subestado_ml: normText(item.subestado_ml),
    // Nueva respuesta de LightData: turbo="Si"/"No" (fuente oficial de
    // Turbo real, ver pricing.service.js/isRealTurbo) y total_cobranza
    // (dinero del Seller cobrado en la entrega, ver liquidaciones.service.js).
    // Copiados LITERAL, igual que el resto de la fila — el parseo a
    // booleano/número pasa recién donde se usan, nunca en la ingesta.
    turbo: normText(item.turbo),
    total_cobranza: normText(item.total_cobranza),
  };
}

// Mapea un batch crudo completo: separa filas válidas (mapeadas al modelo
// interno) de filas salteadas (con motivo, sin volcar el objeto completo —
// evita loguear teléfono/email/dirección de filas que ni siquiera se van a
// persistir).
function mapBatch(rawItems) {
  const items = [];
  const skipped = [];
  rawItems.forEach((raw, index) => {
    const check = validateRawItem(raw);
    if (!check.valid) {
      skipped.push({ index, idEnvio: raw?.idEnvio ?? null, reason: check.reason });
      return;
    }
    items.push(toInternalModel(raw));
  });
  return { items, skipped };
}

module.exports = { validateRawItem, toInternalModel, mapBatch, joinAddress };
