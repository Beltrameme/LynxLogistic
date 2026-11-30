// Tests unitarios puros del mapper del contrato CRUDO de Lightdata
// (GET /externa/envios-colectados). Sin DB, sin HTTP.
const test = require("node:test");
const assert = require("node:assert/strict");
const mapper = require("../legacy/lightdata/lightdataPollerMapper");

function rawItem(overrides = {}) {
  return {
    idEmpresa: 5,
    idEnvio: 1459254,
    shipment_id: "SH-001",
    id_venta: "V-001",
    origen: "MercadoLibre",
    metodo_envio: "flex",
    estado: "En camino",
    fecha_estado: "2026-09-10 14:30:00",
    cliente: "Tienda Lynx",
    destinatario: "Marisol Gonzalez",
    chofer_asignado: "Juan",
    fecha_colectado: "2026-09-10 09:00:00",
    fecha_envio: "2026-09-09 20:00:00",
    fecha_venta: "2026-09-09 18:00:00",
    telefono: "1122334455",
    email: "cliente@mail.com",
    direccion_entrega: {
      cp: "1706",
      ciudad: "Haedo",
      calle: "San Martín",
      localidad: "Haedo",
      numero: "1250",
      latitud: "-34.61",
      longitud: "-58.62",
    },
    comentarios: "Dejar en portería",
    zona_costo: "Zona 2",
    costo_envio: "1500",
    bultos: "3",
    estado_ml: "shipped",
    subestado_ml: "in_hub",
    ...overrides,
  };
}

test("toInternalModel - idEnvio -> lightdata_id", () => {
  const internal = mapper.toInternalModel(rawItem({ idEnvio: 999 }));
  assert.equal(internal.lightdata_id, 999);
});

test("toInternalModel - idEmpresa -> lightdata_empresa_id", () => {
  const internal = mapper.toInternalModel(rawItem({ idEmpresa: 42 }));
  assert.equal(internal.lightdata_empresa_id, "42");
});

test("toInternalModel - shipment_id -> numero_tracking", () => {
  const internal = mapper.toInternalModel(rawItem({ shipment_id: "SH-XYZ" }));
  assert.equal(internal.numero_tracking, "SH-XYZ");
});

test("toInternalModel - id_venta -> id_venta_ml", () => {
  const internal = mapper.toInternalModel(rawItem({ id_venta: "VENTA-9" }));
  assert.equal(internal.id_venta_ml, "VENTA-9");
});

test("toInternalModel - cliente -> nombre_fantasia (representa Store, NO destinatario)", () => {
  const internal = mapper.toInternalModel(rawItem({ cliente: "Mi Tienda SRL" }));
  assert.equal(internal.nombre_fantasia, "Mi Tienda SRL");
});

test("toInternalModel - destinatario -> nombre_destinatario (receptor final, campo nuevo del contrato)", () => {
  const internal = mapper.toInternalModel(rawItem({ destinatario: "Florencia Von Rentzell" }));
  assert.equal(internal.nombre_destinatario, "Florencia Von Rentzell");
});

test("toInternalModel - cliente (Store) y destinatario (receptor) son campos independientes, nunca se confunden", () => {
  const internal = mapper.toInternalModel(rawItem({ cliente: "PPB", destinatario: "Laura Nicolini" }));
  assert.equal(internal.nombre_fantasia, "PPB");
  assert.equal(internal.nombre_destinatario, "Laura Nicolini");
  assert.notEqual(internal.nombre_fantasia, internal.nombre_destinatario);
});

test("toInternalModel - destinatario ausente -> nombre_destinatario NULL, no se infiere desde cliente", () => {
  const internal = mapper.toInternalModel(rawItem({ cliente: "STARWARE", destinatario: undefined }));
  assert.equal(internal.nombre_destinatario, null);
  assert.equal(internal.nombre_fantasia, "STARWARE");
});

test("toInternalModel - fecha_estado se conserva LITERAL, sin reformatear", () => {
  const isoLike = mapper.toInternalModel(rawItem({ fecha_estado: "2026-09-10 14:30:00" }));
  assert.equal(isoLike.fecha_estado, "2026-09-10 14:30:00");

  const dmyLike = mapper.toInternalModel(rawItem({ fecha_estado: "10/09/2026 14:30" }));
  assert.equal(dmyLike.fecha_estado, "10/09/2026 14:30");
});

test("toInternalModel - ciudad y localidad son columnas independientes, nunca sinónimos", () => {
  const internal = mapper.toInternalModel(
    rawItem({ direccion_entrega: { ...rawItem().direccion_entrega, ciudad: "Ciudad A", localidad: "Localidad B" } })
  );
  assert.equal(internal.ciudad, "Ciudad A");
  assert.equal(internal.localidad, "Localidad B");
  assert.notEqual(internal.ciudad, internal.localidad);
});

test("toInternalModel - estado_ml y subestado_ml", () => {
  const internal = mapper.toInternalModel(rawItem({ estado_ml: "delivered", subestado_ml: "left_at_door" }));
  assert.equal(internal.estado_ml, "delivered");
  assert.equal(internal.subestado_ml, "left_at_door");
});

test("toInternalModel - direccion_entrega.calle + numero -> direccion", () => {
  const internal = mapper.toInternalModel(
    rawItem({ direccion_entrega: { ...rawItem().direccion_entrega, calle: "Av. Rivadavia", numero: "4500" } })
  );
  assert.equal(internal.direccion, "Av. Rivadavia 4500");
});

test("joinAddress - sin calle ni numero da null, no string vacío", () => {
  assert.equal(mapper.joinAddress(null, null), null);
  assert.equal(mapper.joinAddress("", ""), null);
  assert.equal(mapper.joinAddress("Calle Sola", null), "Calle Sola");
});

test("toInternalModel - comentarios -> observaciones, zona_costo -> zonas_costos", () => {
  const internal = mapper.toInternalModel(rawItem({ comentarios: "Frágil", zona_costo: "Zona 5" }));
  assert.equal(internal.observaciones, "Frágil");
  assert.equal(internal.zonas_costos, "Zona 5");
});

test("toInternalModel - bultos y fecha_envio", () => {
  const internal = mapper.toInternalModel(rawItem({ bultos: "7", fecha_envio: "2026-09-09 20:00:00" }));
  assert.equal(internal.bultos, "7");
  assert.equal(internal.fecha_envio, "2026-09-09 20:00:00");
});

test("toInternalModel - valores null/ausentes se convierten a NULL, no se inventan", () => {
  const internal = mapper.toInternalModel(rawItem({ chofer_asignado: null, telefono: undefined }));
  assert.equal(internal.cadete, null);
  assert.equal(internal.tel_destinatario, null);
});

test("toInternalModel - turbo y total_cobranza se copian literal (nueva respuesta de LightData)", () => {
  const internal = mapper.toInternalModel(rawItem({ turbo: "Si", total_cobranza: "4500" }));
  assert.equal(internal.turbo, "Si");
  assert.equal(internal.total_cobranza, "4500");
});

test("toInternalModel - turbo='No' se conserva literal, no se booleaniza en el mapper", () => {
  const internal = mapper.toInternalModel(rawItem({ turbo: "No" }));
  assert.equal(internal.turbo, "No");
});

test("toInternalModel - turbo y total_cobranza ausentes -> NULL, no se infieren", () => {
  const internal = mapper.toInternalModel(rawItem({ turbo: undefined, total_cobranza: undefined }));
  assert.equal(internal.turbo, null);
  assert.equal(internal.total_cobranza, null);
});

test("validateRawItem - idEnvio ausente es inválido", () => {
  const check = mapper.validateRawItem(rawItem({ idEnvio: undefined }));
  assert.equal(check.valid, false);
  assert.match(check.reason, /idEnvio/);
});

test("validateRawItem - idEnvio no numérico es inválido", () => {
  const check = mapper.validateRawItem(rawItem({ idEnvio: "no-es-un-numero" }));
  assert.equal(check.valid, false);
});

test("validateRawItem - idEnvio <= 0 es inválido", () => {
  assert.equal(mapper.validateRawItem(rawItem({ idEnvio: 0 })).valid, false);
  assert.equal(mapper.validateRawItem(rawItem({ idEnvio: -5 })).valid, false);
});

test("validateRawItem - idEnvio entero positivo es válido (único requisito duro)", () => {
  const check = mapper.validateRawItem(rawItem({ idEnvio: 123 }));
  assert.equal(check.valid, true);
  assert.equal(check.id, 123);
});

test("validateRawItem - el resto de los campos puede faltar sin invalidar la fila", () => {
  const minimal = { idEnvio: 555 };
  const check = mapper.validateRawItem(minimal);
  assert.equal(check.valid, true);
  const internal = mapper.toInternalModel(minimal);
  assert.equal(internal.lightdata_id, 555);
  assert.equal(internal.estado, null);
  assert.equal(internal.direccion, null);
});

test("mapBatch - separa filas válidas de salteadas y no revienta con una fila rota", () => {
  const raw = [rawItem({ idEnvio: 1 }), { idEnvio: null }, rawItem({ idEnvio: 2 }), { idEnvio: "x" }];
  const { items, skipped } = mapper.mapBatch(raw);
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i) => i.lightdata_id), [1, 2]);
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0].index, 1);
  assert.equal(skipped[1].index, 3);
});

test("mapBatch - batch vacío da items y skipped vacíos, sin tirar", () => {
  const { items, skipped } = mapper.mapBatch([]);
  assert.deepEqual(items, []);
  assert.deepEqual(skipped, []);
});
