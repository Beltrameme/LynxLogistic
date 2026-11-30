// Tests unitarios puros del mapper (sin DB, sin HTTP): el contrato
// camelCase del collector debe traducirse 1 a 1 a las columnas internas
// de legacy.envios, y detectar campos que no pertenecen al contrato.
const test = require("node:test");
const assert = require("node:assert/strict");
const mapper = require("../legacy/lightdata/lightdata.mapper");

test("toInternalModel - mapea lightdataId a lightdata_id", () => {
  const internal = mapper.toInternalModel({ lightdataId: 123 });
  assert.equal(internal.lightdata_id, 123);
});

test("toInternalModel - accountName -> nombre_cuenta", () => {
  const internal = mapper.toInternalModel({ lightdataId: 1, accountName: "Cuenta Lynx" });
  assert.equal(internal.nombre_cuenta, "Cuenta Lynx");
});

test("toInternalModel - mlStatus -> estado_ml", () => {
  const internal = mapper.toInternalModel({ lightdataId: 1, mlStatus: "delivered" });
  assert.equal(internal.estado_ml, "delivered");
});

test("toInternalModel - mapea todos los campos del contrato a su columna interna", () => {
  const payload = {
    lightdataId: 1459254,
    tracking: "123456789",
    mlSaleId: "987654321",
    mlUserId: "123456",
    saleDate: "2026-08-01",
    collectionDate: "2026-08-02",
    wynFlexDate: "2026-08-02",
    shippingMethod: "flex",
    clientCode: "CL-1",
    businessName: "Razon SA",
    tradeName: "Fantasia",
    accountName: "Cuenta X",
    recipientName: "Juan Perez",
    recipientPhone: "1122334455",
    recipientEmail: "juan@mail.com",
    address: "Calle Falsa 123",
    postalCode: "1414",
    city: "CABA",
    province: "Buenos Aires",
    latitude: "-34.6",
    longitude: "-58.4",
    status: "Entregado",
    mlStatus: "delivered",
    statusDate: "2026-08-03",
    statusBy: "sistema",
    shippingCost: "1000",
    driver: "Juan",
    assignmentDate: "2026-08-02",
    zone: "CABA",
    zoneCosts: "500",
    observations: "sin novedad",
    trackingUrl: "https://track/123",
    origin: "particular",
    total: "1500",
    driverCost: "800",
  };

  const internal = mapper.toInternalModel(payload);

  assert.deepEqual(internal, {
    lightdata_id: 1459254,
    numero_tracking: "123456789",
    id_venta_ml: "987654321",
    usuario_ml_id: "123456",
    fecha_venta: "2026-08-01",
    fecha_colecta: "2026-08-02",
    fecha_wyn_flex: "2026-08-02",
    metodo_envio: "flex",
    cod_cliente: "CL-1",
    razon_social: "Razon SA",
    nombre_fantasia: "Fantasia",
    nombre_cuenta: "Cuenta X",
    nombre_destinatario: "Juan Perez",
    tel_destinatario: "1122334455",
    email_destinatario: "juan@mail.com",
    direccion: "Calle Falsa 123",
    cp: "1414",
    localidad: "CABA",
    provincia: "Buenos Aires",
    latitud: "-34.6",
    longitud: "-58.4",
    estado: "Entregado",
    estado_ml: "delivered",
    fecha_estado: "2026-08-03",
    quien_estado: "sistema",
    costo_envio: "1000",
    cadete: "Juan",
    fecha_asignacion: "2026-08-02",
    zonas: "CABA",
    zonas_costos: "500",
    observaciones: "sin novedad",
    url_tracking: "https://track/123",
    origen: "particular",
    total: "1500",
    precio_chofer: "800",
  });
});

test("toInternalModel - campos ausentes en el payload quedan ausentes en el modelo interno", () => {
  // toInternalModel es una copia directa, sin opinión sobre qué es
  // "requerido" — esa regla vive en el service (findMissingRequiredFields).
  // Acá solo se verifica que no inventa valores para lo que no vino.
  const internal = mapper.toInternalModel({ lightdataId: 1, tracking: "T1" });
  assert.equal(internal.numero_tracking, "T1");
  assert.equal("estado" in internal, false);
});

test("toInternalModel - un campo presente con null se copia como null (no se descarta)", () => {
  const internal = mapper.toInternalModel({ lightdataId: 1, driver: null });
  assert.equal("cadete" in internal, true);
  assert.equal(internal.cadete, null);
});

test("REQUIRED_FIELDS - incluye los campos estructurales del listado real de Lightdata", () => {
  for (const field of ["tracking", "status", "mlSaleId", "accountName", "mlStatus", "driverCost"]) {
    assert.ok(mapper.REQUIRED_FIELDS.includes(field), `${field} debería ser requerido`);
  }
});

test("REQUIRED_FIELDS - no incluye los campos opcionales (fuera del listado real)", () => {
  for (const field of mapper.OPTIONAL_FIELDS) {
    assert.ok(!mapper.REQUIRED_FIELDS.includes(field), `${field} no debería ser requerido`);
  }
});

test("findMissingRequiredFields - un item vacío reporta todos los campos requeridos", () => {
  const missing = mapper.findMissingRequiredFields({});
  assert.deepEqual(new Set(missing), new Set(mapper.REQUIRED_FIELDS));
});

test("findMissingRequiredFields - null y '' cuentan como presentes, no faltantes", () => {
  const item = {};
  for (const field of mapper.REQUIRED_FIELDS) item[field] = null;
  item.status = ""; // string vacío también cuenta como presente
  assert.deepEqual(mapper.findMissingRequiredFields(item), []);
});

test("findMissingRequiredFields - reporta solo lo que efectivamente falta", () => {
  const item = {};
  for (const field of mapper.REQUIRED_FIELDS) item[field] = "x";
  delete item.tracking;
  delete item.status;
  assert.deepEqual(mapper.findMissingRequiredFields(item), ["tracking", "status"]);
});

test("findUnknownFields - detecta campos fuera del contrato", () => {
  const unknown = mapper.findUnknownFields({ lightdataId: 1, tracking: "T1", packages: 3 });
  assert.deepEqual(unknown, ["packages"]);
});

test("findUnknownFields - detecta el nombre de columna interna colado por error", () => {
  const unknown = mapper.findUnknownFields({ lightdataId: 1, numero_tracking: "T1" });
  assert.deepEqual(unknown, ["numero_tracking"]);
});

test("findUnknownFields - un payload 100% válido no reporta nada", () => {
  const unknown = mapper.findUnknownFields({ lightdataId: 1, tracking: "T1", status: "Entregado" });
  assert.deepEqual(unknown, []);
});
