// Conciliación de nativos con su gemelo de LightData (nativeTwin.js): reglas
// puras. Los casos salen de los envíos reales de Perfectto (27-nov-2026):
// teléfono con el 9 adelante, CP con un dígito distinto, teléfono «0».

const test = require("node:test");
const assert = require("node:assert/strict");
const tw = require("../integrations/lightdata/nativeTwin");

const H = 3600 * 1000;
const T0 = new Date("2026-11-26T12:00:00Z");
const at = (h) => new Date(T0.getTime() + h * H);
const nat = (id, o = {}) => ({ id, store_id: 17, tel: "1162456393", cp: "1405", codigo_postal: "1405", nombre: "Cristian Impache", alta: T0, ...o });
const twin = (id, o = {}) => ({ id, store_id: 17, lightdata_id: String(1690000 + id), tel: "1162456393", cp: "1405", codigo_postal: "1405", nombre: "Cristian Impache", alta: at(3), ...o });

test("claves: teléfono por los últimos 8 dígitos, CP de 4, nombre sin tildes ni mayúsculas", () => {
  assert.equal(tw.phoneKey("91121570721"), tw.phoneKey("1121570721"));
  assert.equal(tw.phoneKey("+54 9 11 4916-9132"), tw.phoneKey("1149169132"));
  assert.equal(tw.phoneKey("0"), null);
  assert.equal(tw.phoneKey(null), null);
  assert.equal(tw.cpKey(null, "B1636"), "1636");
  assert.equal(tw.nameKey("  Fabián  Alejandro MUÑOZ "), tw.nameKey("fabian alejandro muñoz"));
});

test("teléfono + CP: un único candidato se vincula", () => {
  const r = tw.matchTwins([nat(1)], [twin(10), twin(11, { tel: "1199998888", nombre: "Otra" })]);
  assert.deepEqual(r.matches, [{ deliveryId: 1, twinId: 10, lightdataId: "1690010", rule: "telefono+cp" }]);
  assert.deepEqual(r.ambiguous, []);
});

test("nombre + teléfono o CP cuando el otro dato difiere (CP 1805/1806, teléfono «0»)", () => {
  const r = tw.matchTwins(
    [nat(1, { cp: "1805", codigo_postal: "1805", nombre: "Sandra Nanci Carabajal", tel: "1125607412" }),
     nat(2, { cp: "1804", nombre: "Franco Scolari", tel: "91161899606" })],
    [twin(10, { cp: "1806", codigo_postal: "1806", nombre: "sandra nanci carabajal", tel: "1125607412" }),
     twin(11, { cp: "1804", nombre: "franco scolari", tel: "0" })]
  );
  assert.deepEqual(r.matches.map((m) => [m.deliveryId, m.twinId, m.rule]), [[1, 10, "nombre+telefono|cp"], [2, 11, "nombre+telefono|cp"]]);
});

test("dos candidatos: no se vincula, queda ambiguo", () => {
  const r = tw.matchTwins([nat(1)], [twin(10), twin(11)]);
  assert.deepEqual(r.matches, []);
  assert.deepEqual(r.ambiguous, [{ deliveryId: 1, candidates: [10, 11] }]);
});

test("dos nativos para el mismo gemelo (mismo destinatario, dos pedidos): ninguno se vincula", () => {
  const r = tw.matchTwins([nat(1), nat(2)], [twin(10)]);
  assert.deepEqual(r.matches, []);
  assert.deepEqual(r.ambiguous.map((a) => a.deliveryId), [1, 2]);
});

test("un pedido cerrado del mismo cliente compite por el gemelo: el abierto queda ambiguo", () => {
  const cerrado = nat(9, { alta: at(-2) });
  const r = tw.matchTwins([nat(1)], [twin(10)], { competitors: [cerrado] });
  assert.deepEqual(r.matches, []);
  assert.deepEqual(r.ambiguous, [{ deliveryId: 1, candidates: [10] }]);
  const otro = tw.matchTwins([nat(1)], [twin(10)], { competitors: [nat(9, { tel: "1199998888", nombre: "Otra Persona", cp: "1000", codigo_postal: "1000" })] });
  assert.equal(otro.matches.length, 1, "un cerrado de otro destinatario no molesta");
});

test("solo la misma tienda y dentro de la ventana (−1 día / +10 días)", () => {
  const r = tw.matchTwins([nat(1)], [twin(10, { store_id: 99 }), twin(11, { alta: at(-30) }), twin(12, { alta: at(24 * 11) })]);
  assert.deepEqual(r.matches, []);
  assert.deepEqual(r.unmatched, [1]);
});

test("estado de LightData → estado operativo", () => {
  const T = tw.targetFromLegacy;
  assert.equal(T({ estado: "Entregado", estado_ml: null }), "DELIVERED");
  assert.equal(T({ estado: "Entregado 2DA visita" }), "DELIVERED");
  assert.equal(T({ estado: "Cancelado" }), "CANCELLED");
  assert.equal(T({ estado: "En camino", fecha_colecta: "2026-11-26T17:34:27.000Z" }), "OUT_FOR_DELIVERY");
  assert.equal(T({ estado: "Nadie" }), "OUT_FOR_DELIVERY", "la visita fallida sigue en camino (sin recorrido no hay intento)");
  assert.equal(T({ estado: "No entregado", estado_ml: "not_delivered" }), "OUT_FOR_DELIVERY");
  assert.equal(T({ estado: "reprogramado por comprador" }), "OUT_FOR_DELIVERY");
  assert.equal(T({ estado: "Retirado" }), "COLLECTED");
  assert.equal(T({ estado: "A planta" }), "COLLECTED");
  assert.equal(T({ estado: "Pendiente", fecha_colecta: "2026-11-26T17:00:00Z" }), "COLLECTED");
  assert.equal(T({ estado: "Pendiente", fecha_colecta: null }), null);
  assert.equal(T(null), null);
});

test("camino: paso a paso por el grafo, nunca hacia atrás, y no toca lo que se opera en Lynx", () => {
  assert.deepEqual(tw.pathTo("ENTERED", "DELIVERED"), ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.deepEqual(tw.pathTo("ENTERED", "OUT_FOR_DELIVERY"), ["COLLECTED", "OUT_FOR_DELIVERY"]);
  assert.deepEqual(tw.pathTo("COLLECTED", "DELIVERED"), ["OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.deepEqual(tw.pathTo("OUT_FOR_DELIVERY", "COLLECTED"), []);
  assert.deepEqual(tw.pathTo("NOT_DELIVERED", "DELIVERED"), ["OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.deepEqual(tw.pathTo("ENTERED", "CANCELLED"), ["CANCELLED"]);
  assert.deepEqual(tw.pathTo("DELIVERED", "CANCELLED"), []);
  assert.equal(tw.pathTo("SHELVED", "DELIVERED"), null);
  assert.equal(tw.pathTo("ASSIGNED_TO_ROUTE", "DELIVERED"), null);
});

test("plan: con recorrido o estantería no se toca", () => {
  const base = { ops_status: "ENTERED", legacy_id: 1, estado: "Entregado" };
  assert.deepEqual(tw.mirrorPlan(base).steps, ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.deepEqual(tw.mirrorPlan({ ...base, has_route: true }).steps, []);
  assert.deepEqual(tw.mirrorPlan({ ...base, shelf_id: 5 }).steps, []);
  assert.match(tw.mirrorPlan({ ...base, legacy_id: null }).reason, /sin fila/);
});

test("LIGHTDATA_NATIVE_TWINS=off la apaga; por defecto prendida", () => {
  assert.equal(tw.isEnabled({}), true);
  assert.equal(tw.isEnabled({ LIGHTDATA_NATIVE_TWINS: "OFF" }), false);
  assert.equal(tw.isEnabled({ LIGHTDATA_NATIVE_TWINS: "on" }), true);
});
