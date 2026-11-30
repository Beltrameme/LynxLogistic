// Reglas puras del adaptador LightData -> Current (integrations/lightdata/rules.js).
const test = require("node:test");
const assert = require("node:assert/strict");

const rules = require("../integrations/lightdata/rules");

/* ---------- etiqueta ---------- */

test("lee la etiqueta de LightData de la empresa propia", () => {
  const q = rules.parseLightdataQr('{"local":"A1","did":1600274,"cliente":812,"empresa":72}', { expectedEmpresa: "72" });
  assert.deepEqual(q, { did: "1600274", cliente: "812", empresa: "72", local: "A1", foreign: false });
});

test("marca como ajena la etiqueta de otra empresa", () => {
  const q = rules.parseLightdataQr('{"did":5,"cliente":1,"empresa":99}', { expectedEmpresa: "72" });
  assert.equal(q.foreign, true);
  assert.equal(q.empresa, "99");
});

test("el QR de Mercado Libre no es de LightData", () => {
  assert.equal(rules.parseLightdataQr('{"id":"45000000001","sender_id":123,"hash_code":"x"}'), null);
});

test("un did inválido o un texto suelto no es etiqueta de LightData", () => {
  assert.equal(rules.parseLightdataQr('{"did":"abc","empresa":72}'), null);
  assert.equal(rules.parseLightdataQr('{"did":0,"empresa":72}'), null);
  assert.equal(rules.parseLightdataQr("45000000001"), null);
  assert.equal(rules.parseLightdataQr("{roto"), null);
  assert.equal(rules.parseLightdataQr(null), null);
});

test("la empresa por defecto es 72 y se puede configurar", () => {
  assert.equal(rules.empresaId({}), "72");
  assert.equal(rules.empresaId({ LIGHTDATA_EMPRESA_ID: " 80 " }), "80");
});

test("solo LIGHTDATA_CURRENT_IMPORT=on lo prende", () => {
  assert.equal(rules.isEnabled({}), false);
  assert.equal(rules.isEnabled({ LIGHTDATA_CURRENT_IMPORT: "true" }), false);
  assert.equal(rules.isEnabled({ LIGHTDATA_CURRENT_IMPORT: "on" }), true);
});

/* ---------- fila de Legacy -> Delivery ---------- */

const filaMl = {
  lightdata_id: "1600274", numero_tracking: "45123456789", id_venta_ml: "2000001",
  origen: "MercadoLibre", turbo: "No", nombre_fantasia: "Tienda Uno",
  nombre_destinatario: "Ana Pérez", tel_destinatario: "1155550000", observaciones: "timbre B",
  direccion: "Corrientes 1234", cp: "1414", localidad: "Palermo", ciudad: "CABA",
  latitud: "-34.59", longitud: "-58.42", bultos: "2", estado: "En camino al destinatario", estado_ml: "shipped",
};

test("un envío ML de LightData es Flex, sin tracking en la columna y con sus dos referencias", () => {
  const out = rules.toDeliveryInput(filaMl, { storeId: 7, accountId: 9 });
  assert.equal(out.delivery.tipo_envio, "flex");
  assert.equal(out.delivery.is_turbo, false);
  assert.equal(out.delivery.tracking, undefined);
  assert.equal(out.delivery.store_id, 7);
  assert.equal(out.delivery.account_id, 9);
  assert.equal(out.delivery.cantidad_bultos, 2);
  assert.equal(out.delivery.delivery_latitude, -34.59);
  assert.equal(out.delivery.provincia, "CABA");
  assert.equal(out.delivery.comentario_destino, "timbre B");
  assert.equal(out.geoSource, "ml");
  assert.deepEqual(out.status, { status: "En camino al destinatario", status_ml: "shipped", updated_by: "LightData" });
  assert.deepEqual(rules.refsOf(filaMl), [
    { provider: "lightdata", externalId: "1600274" },
    { provider: "mercadolibre", externalId: "45123456789" },
  ]);
});

test("Turbo sale de la columna turbo de LightData, como en Liquidaciones", () => {
  assert.equal(rules.toDeliveryInput({ ...filaMl, turbo: "Si" }, { storeId: 1, accountId: 1 }).delivery.is_turbo, true);
});

test("un Directo no es Flex, no tiene referencia ML y sus coordenadas vienen de la tienda", () => {
  const directo = { ...filaMl, origen: "Directo", numero_tracking: null, estado_ml: null };
  const out = rules.toDeliveryInput(directo, { storeId: 1, accountId: 1 });
  assert.equal(out.delivery.tipo_envio, "otro");
  assert.equal(out.geoSource, "store");
  assert.deepEqual(rules.refsOf(directo), [{ provider: "lightdata", externalId: "1600274" }]);
});

test("coordenadas en cero, vacías o con coma", () => {
  assert.equal(rules.coord("0"), null);
  assert.equal(rules.coord(""), null);
  assert.equal(rules.coord("-34,6"), -34.6);
  assert.equal(rules.coord("abc"), null);
});

test("un tracking corto o de texto no se toma como número de Mercado Libre", () => {
  assert.equal(rules.mlTrackingOf({ numero_tracking: "COBRAR" }), null);
  assert.equal(rules.mlTrackingOf({ numero_tracking: "2138" }), null);
  assert.equal(rules.mlTrackingOf({ numero_tracking: " 45123456789 " }), "45123456789");
});

/* ---------- estado ---------- */

test("con código de ML, manda ML: solo delivered y cancelled cierran", () => {
  assert.equal(rules.statusDecision({ estado: "Entregado", estado_ml: "shipped" }).close, null);
  assert.equal(rules.statusDecision({ estado: "En camino", estado_ml: "delivered" }).close, "delivered");
  assert.equal(rules.statusDecision({ estado: "x", estado_ml: "cancelled" }).close, "cancelled");
  assert.equal(rules.statusDecision({ estado: "x", estado_ml: "not_delivered" }).close, null);
  assert.equal(rules.statusDecision({ estado: "x", estado_ml: "Shipped" }).status_ml, "shipped");
});

test("sin código de ML, se usa el estado de LightData", () => {
  assert.equal(rules.statusDecision({ estado: "Entregado 2DA visita" }).close, "delivered");
  assert.equal(rules.statusDecision({ estado: "Cancelado" }).close, "cancelled");
  assert.equal(rules.statusDecision({ estado: "No entregado" }).close, null);
  assert.equal(rules.statusDecision({ estado: "Nadie" }).close, null);
  assert.equal(rules.statusDecision({ estado: "reprogramado por meli" }).close, null);
});

/* ---------- sincronizador (etapa 2) ---------- */

const now = new Date("2026-10-14T15:00:00Z");
const base = { row: { ...filaMl }, storeId: 7, storeHasOAuth: false, existingDeliveryId: null, firstSeenAt: now, now };

test("sync: lo que ya está en Current se vincula, aunque esté terminal o sin tienda", () => {
  assert.equal(rules.decideSync({ ...base, existingDeliveryId: 5 }), "LINKED");
  assert.equal(rules.decideSync({ ...base, existingDeliveryId: 5, storeId: null, row: { ...filaMl, estado_ml: "delivered" } }), "LINKED");
});

test("sync: terminal en LightData se trae igual, por el mismo camino (Nico, 18-oct)", () => {
  assert.equal(rules.decideSync({ ...base, row: { ...filaMl, estado_ml: "cancelled" } }), "IMPORTED");
  assert.equal(rules.decideSync({ ...base, row: { ...filaMl, origen: "Directo", estado_ml: null, estado: "Entregado" } }), "IMPORTED");
  assert.equal(rules.decideSync({ ...base, storeId: null, row: { ...filaMl, origen: "Directo", estado_ml: null, estado: "Entregado" } }), "STORE_UNMAPPED");
  const viejo = new Date(now.getTime() - 2 * 60 * 60 * 1000);
  assert.equal(rules.decideSync({ ...base, storeHasOAuth: true, firstSeenAt: viejo, row: { ...filaMl, estado_ml: "delivered" } }), "OAUTH_PENDING",
    "un ML de tienda con OAuth sigue yendo al rescate aunque esté cerrado");
  assert.ok(!rules.SYNC_FINAL.includes("SKIPPED_TERMINAL"), "lo que quedó descartado se reevalúa");
});

test("sync: sin tienda mapeada queda pendiente", () => {
  assert.equal(rules.decideSync({ ...base, storeId: null }), "STORE_UNMAPPED");
});

test("sync: ML de tienda con OAuth espera 1 h y después es excepción", () => {
  const conOauth = { ...base, storeHasOAuth: true };
  assert.equal(rules.decideSync({ ...conOauth, firstSeenAt: new Date(now.getTime() - 59 * 60000) }), "WAITING_OAUTH");
  assert.equal(rules.decideSync({ ...conOauth, firstSeenAt: new Date(now.getTime() - 61 * 60000) }), "OAUTH_PENDING");
  // un Directo de esa misma tienda no depende de OAuth
  assert.equal(rules.decideSync({ ...conOauth, row: { ...filaMl, origen: "Directo", estado_ml: null } }), "IMPORTED");
});

test("sync: ML de tienda sin OAuth se trae", () => {
  assert.equal(rules.decideSync(base), "IMPORTED");
});

test("sync: modo y espera configurables", () => {
  assert.equal(rules.syncMode({}), "off");
  assert.equal(rules.syncMode({ LIGHTDATA_CURRENT_SYNC: "Shadow" }), "shadow");
  assert.equal(rules.syncMode({ LIGHTDATA_CURRENT_SYNC: "on" }), "on");
  assert.equal(rules.syncMode({ LIGHTDATA_CURRENT_SYNC: "true" }), "off");
  assert.equal(rules.oauthWaitMs({}), 3600000);
  assert.equal(rules.oauthWaitMs({ LIGHTDATA_CURRENT_OAUTH_WAIT_MS: "60000" }), 60000);
  assert.equal(rules.oauthWaitMs({ LIGHTDATA_CURRENT_OAUTH_WAIT_MS: "x" }), 3600000);
});

test("sync: rescate de OAUTH_PENDING configurable, y OAUTH_PENDING ya no es final", () => {
  assert.equal(rules.oauthFallbackMode({}), "on");
  assert.equal(rules.oauthFallbackMode({ LIGHTDATA_CURRENT_OAUTH_FALLBACK: "Recover" }), "recover");
  assert.equal(rules.oauthFallbackMode({ LIGHTDATA_CURRENT_OAUTH_FALLBACK: "off" }), "off");
  assert.equal(rules.oauthFallbackMode({ LIGHTDATA_CURRENT_OAUTH_FALLBACK: "x" }), "on");
  assert.deepEqual(rules.oauthRecoveryPlan("on"), { recover: true, fallback: true });
  assert.deepEqual(rules.oauthRecoveryPlan("recover"), { recover: true, fallback: false });
  assert.deepEqual(rules.oauthRecoveryPlan("off"), { recover: false, fallback: false });
  assert.ok(!rules.SYNC_FINAL.includes("OAUTH_PENDING"), "se sigue reintentando");
  assert.ok(rules.SYNC_FINAL.includes("OAUTH_RECOVERED") && rules.SYNC_FINAL.includes("OAUTH_FALLBACK"));
});

test("sync: días hacia atrás configurables", () => {
  assert.equal(rules.lookbackDays({}), 3);
  assert.equal(rules.lookbackDays({ LIGHTDATA_CURRENT_LOOKBACK_DAYS: "7" }), 7);
  assert.equal(rules.lookbackDays({ LIGHTDATA_CURRENT_LOOKBACK_DAYS: "0" }), 3);
  assert.equal(rules.lookbackDays({ LIGHTDATA_CURRENT_LOOKBACK_DAYS: "x" }), 3);
});