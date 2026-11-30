// Traduce el contrato externo y estable que habla el collector de
// Lightdata (JSON camelCase) al modelo interno de columnas de
// legacy.envios que consume el repository. Esta es la ÚNICA fuente de
// verdad de esa correspondencia — ni el service ni el repository conocen
// los nombres del otro lado.
//
//   payload Lightdata (camelCase)
//         ↓
//   lightdata.mapper.js   <- estás acá
//         ↓
//   modelo interno (nombres de columna de legacy.envios)
//         ↓
//   lightdata.repository.js (SQL)
//
// Si mañana Lightdata cambia un nombre de campo, o el día que reemplacemos
// esta fuente por integración directa con ML, el único archivo que debería
// cambiar es este.

// Identificador externo del envío. Se maneja aparte del resto del mapping
// porque tiene semántica especial (identifica el conflicto del UPSERT),
// no es un dato "operativo" más.
const IDENTIFIER_FIELD = "lightdataId";

// contract field (camelCase) -> columna interna de legacy.envios
const FIELD_MAP = {
  tracking: "numero_tracking",
  mlSaleId: "id_venta_ml",
  mlUserId: "usuario_ml_id",
  saleDate: "fecha_venta",
  collectionDate: "fecha_colecta",
  wynFlexDate: "fecha_wyn_flex",
  shippingMethod: "metodo_envio",
  clientCode: "cod_cliente",
  businessName: "razon_social",
  tradeName: "nombre_fantasia",
  accountName: "nombre_cuenta",
  recipientName: "nombre_destinatario",
  recipientPhone: "tel_destinatario",
  recipientEmail: "email_destinatario",
  address: "direccion",
  postalCode: "cp",
  city: "localidad",
  province: "provincia",
  latitude: "latitud",
  longitude: "longitud",
  status: "estado",
  mlStatus: "estado_ml",
  statusDate: "fecha_estado",
  statusBy: "quien_estado",
  shippingCost: "costo_envio",
  driver: "cadete",
  assignmentDate: "fecha_asignacion",
  zone: "zonas",
  zoneCosts: "zonas_costos",
  observations: "observaciones",
  trackingUrl: "url_tracking",
  origin: "origen",
  total: "total",
  driverCost: "precio_chofer",
};

// Campos que el listado real de Lightdata NO trae de forma consistente
// (no están en la exportación fija de columnas del Excel — ver el
// listado original relevado con el negocio). El collector puede omitir
// estos del snapshot sin que el batch se rechace.
const OPTIONAL_FIELDS = new Set(["recipientPhone", "recipientEmail"]);

// Esta integración es de SNAPSHOT, no de PATCH parcial: el collector
// manda, para cada lightdataId, el estado completo de la fila tal como
// la exporta Lightdata en ese momento. Por eso todo campo del contrato
// que SÍ forma parte de esa exportación fija se exige presente como
// propiedad en cada delivery — su VALOR puede ser null o "" (Lightdata
// puede legítimamente no tener el dato todavía), pero la ausencia de la
// propiedad es un error de contrato, no "no cambió": si se permitiera,
// un payload parcial podría borrar silenciosamente datos vigentes en un
// UPDATE (ver toInternalModel más abajo, que no usa COALESCE).
const REQUIRED_FIELDS = Object.keys(FIELD_MAP).filter((field) => !OPTIONAL_FIELDS.has(field));

const ALLOWED_CONTRACT_FIELDS = new Set([IDENTIFIER_FIELD, ...Object.keys(FIELD_MAP)]);

// Campos que un delivery NO debería traer bajo el contrato actual.
// Sirve para dar un mensaje de error explícito en vez de simplemente
// "campo desconocido" cuando alguien manda por error el nombre interno
// o un campo que deliberadamente todavía no se acepta.
function findUnknownFields(item) {
  return Object.keys(item).filter((key) => !ALLOWED_CONTRACT_FIELDS.has(key));
}

// Campos requeridos del snapshot que faltan como PROPIEDAD en el item.
// OJO: `null` o `""` cuentan como presentes (Lightdata sin dato para esa
// columna); solo la ausencia de la key es lo que se rechaza acá.
function findMissingRequiredFields(item) {
  return REQUIRED_FIELDS.filter((field) => !Object.prototype.hasOwnProperty.call(item, field));
}

// Convierte UN delivery del contrato Lightdata al modelo interno
// (nombres de columna de legacy.envios + lightdata_id). Copia tal cual
// el valor de cada campo presente en el item — incluido `null` — sin
// COALESCE ni "si no viene, dejo el anterior": el service ya garantizó
// (vía findMissingRequiredFields) que todo campo requerido del snapshot
// está presente, así que un `null` acá es una limpieza real pedida por
// Lightdata, no un hueco de datos. Los campos opcionales ausentes
// simplemente no se incluyen (el repository los trata como NULL).
function toInternalModel(item) {
  const internal = { lightdata_id: item[IDENTIFIER_FIELD] };
  for (const [contractField, internalField] of Object.entries(FIELD_MAP)) {
    if (Object.prototype.hasOwnProperty.call(item, contractField)) {
      internal[internalField] = item[contractField];
    }
  }
  return internal;
}

module.exports = {
  IDENTIFIER_FIELD,
  FIELD_MAP,
  OPTIONAL_FIELDS,
  REQUIRED_FIELDS,
  ALLOWED_CONTRACT_FIELDS,
  findUnknownFields,
  findMissingRequiredFields,
  toInternalModel,
};
