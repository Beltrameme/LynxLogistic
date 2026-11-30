// isFlexDelivery — tests puros, sin DB (ver "LYNX — Cierre definitivo
// Elite/Snapshot 06/10", punto 3-4). Definición POSITIVA de qué envío
// participa de Same Day Elite — reemplaza la dependencia de
// ELITE_DISQUALIFY_EXCLUDED_ORIGINS (blacklist de 2 orígenes) como
// aproximación de "no Flex".
const test = require("node:test");
const assert = require("node:assert/strict");
const { isFlexDelivery } = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");

// Orígenes reales confirmados en producción (auditoría forense 05/10,
// semana completa, 30.358 envíos): MercadoLibre, Directo, TN, Shopify, Woo.
test("isFlexDelivery - MercadoLibre es el único origen Flex real", () => {
  assert.equal(isFlexDelivery("MercadoLibre"), true);
});

test("isFlexDelivery - Directo NO es Flex", () => {
  assert.equal(isFlexDelivery("Directo"), false);
});

test("isFlexDelivery - TN (Tienda Nube) NO es Flex", () => {
  assert.equal(isFlexDelivery("TN"), false);
});

test("isFlexDelivery - Shopify NO es Flex (confirmado con caso real: tracking 2582)", () => {
  assert.equal(isFlexDelivery("Shopify"), false);
});

test("isFlexDelivery - Woo (WooCommerce) NO es Flex (confirmado con caso real: tracking 28596)", () => {
  assert.equal(isFlexDelivery("Woo"), false);
});

// NULL/no determinado: SIEMPRE se trata como no-Flex, nunca se asume Flex
// por default (decisión explícita del usuario).
test("isFlexDelivery - origen NULL se trata conservadoramente como NO Flex", () => {
  assert.equal(isFlexDelivery(null), false);
});

test("isFlexDelivery - origen undefined se trata conservadoramente como NO Flex", () => {
  assert.equal(isFlexDelivery(undefined), false);
});

test("isFlexDelivery - string vacío se trata como NO Flex", () => {
  assert.equal(isFlexDelivery(""), false);
});

test("isFlexDelivery - un origen desconocido/futuro (no en la lista auditada) se trata como NO Flex por default", () => {
  assert.equal(isFlexDelivery("CanalNuevoQueApareceMañana"), false);
});

test("isFlexDelivery - es sensible a mayúsculas/minúsculas exactas (el valor real de legacy.envios.origen)", () => {
  assert.equal(isFlexDelivery("mercadolibre"), false, "el valor real siempre llega como 'MercadoLibre' — no se normaliza a propósito, para no enmascarar un origen distinto que coincida por casualidad");
});
