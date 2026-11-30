// Ficha del chofer (server/current/driver/driverProfile.js): C2 (el alta de la
// app borraba tarifa/CBU) y S4 (un chofer tocaba la ficha de otro). Postgres
// falso que anota cada consulta — mismo patrón que test/driverLink.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const dp = require("../current/driver/driverProfile");

// Choferes: user 10 -> ficha 1, user 20 -> ficha 2. Ficha 1 con datos de cobro.
function fakeDb() {
  const calls = [];
  const fichas = { 1: { tarifa_id: "3", alias: "chofer.uno", cbu: "0000003100000000000001", comision: "10.00" } };
  return {
    calls,
    updates: () => calls.filter((c) => /^UPDATE public\.driver_data/.test(c.sql)),
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM public\.driver_data WHERE user_id/.test(sql)) {
        const id = { 10: 1, 20: 2 }[params[0]];
        return { rows: id ? [{ id }] : [] };
      }
      if (/FROM public\.driver_data WHERE id = \$1 FOR UPDATE/.test(sql)) {
        return { rows: fichas[params[0]] ? [fichas[params[0]]] : [] };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}
const DRIVER_1 = { id: 10, rol: "DRIVER" };
const DRIVER_2 = { id: 20, rol: "DRIVER" };
const ADMIN = { id: 1, rol: "ADMIN" };
const noPermit = { hasPaymentPermit: async () => false };
const withPermit = { hasPaymentPermit: async () => true };

// Lo que manda hoy el alta de la app (SaveDriverOnboardingBackend.tsx).
const ALTA_APK_VIEJO = { tarifaId: null, vehiculo: "Moto · Honda · Wave", patente: "A123BCD", DNI: 30111222, CUIL: 20301112223, alias: null, CBU: null, comision: null };

test("C2: el alta del APK viejo guarda los datos personales y NO toca los de cobro", async () => {
  const db = fakeDb();
  await dp.updateDriverProfile(db, DRIVER_1, "1", ALTA_APK_VIEJO, noPermit);
  const [u] = db.updates();
  assert.ok(u, "hizo el UPDATE");
  assert.match(u.sql, /SET vehiculo = \$2, patente = \$3, dni = \$4, cuil = \$5, updated_at = NOW\(\) WHERE id = \$1/);
  assert.doesNotMatch(u.sql, /tarifa_id|alias|cbu|comision/);
  assert.deepEqual(u.params, [1, "Moto · Honda · Wave", "A123BCD", 30111222, 20301112223]);
});

test("C2: un dato personal vacío del chofer no borra lo que había", async () => {
  const db = fakeDb();
  await dp.updateDriverProfile(db, DRIVER_1, 1, { vehiculo: "Auto", DNI: null, CUIL: "" }, noPermit);
  assert.deepEqual(db.updates()[0].params, [1, "Auto"]);
});

test("S4: un chofer no puede tocar ni leer la ficha de otro", async () => {
  const db = fakeDb();
  await assert.rejects(dp.updateDriverProfile(db, DRIVER_2, 1, { CBU: "9999999999999999999999" }, noPermit), { status: 403 });
  await assert.rejects(dp.assertCanAccessDriver(db, DRIVER_2, "1"), { status: 403 });
  assert.equal(db.updates().length, 0);
});

test("S4: aunque mande su propio id, el chofer no cambia su CBU, comisión ni tarifa", async () => {
  const db = fakeDb();
  await dp.updateDriverProfile(db, DRIVER_1, 1, { CBU: "9999999999999999999999", comision: 50, tarifaId: 9 }, noPermit);
  assert.equal(db.updates().length, 0);
});

test("ids raros dan 400", async () => {
  for (const bad of ["abc", "1 OR 1=1", "0", "-3", "1.5"]) {
    await assert.rejects(dp.assertCanAccessDriver(fakeDb(), ADMIN, bad), { status: 400 }, bad);
  }
});

test("panel: el admin guarda la ficha completa sin cambiar la plata y no se le pide permiso", async () => {
  const db = fakeDb();
  let asked = false;
  await dp.updateDriverProfile(db, ADMIN, 1, {
    tarifaId: 3, vehiculo: "Auto", patente: "AB123CD", DNI: "30111222", CUIL: "20301112223",
    alias: "chofer.uno", CBU: "0000003100000000000001", comision: 10, // comision "10.00" en la base
  }, { hasPaymentPermit: async () => { asked = true; return false; } });
  assert.equal(asked, false);
  assert.equal(db.updates().length, 1);
});

test("panel: cambiar el CBU sin user_access ni finance_access da 403 y no guarda nada", async () => {
  const db = fakeDb();
  await assert.rejects(
    dp.updateDriverProfile(db, ADMIN, 1, { patente: "AB123CD", CBU: "9999999999999999999999" }, noPermit),
    (e) => e.status === 403 && /cbu/.test(e.message)
  );
  assert.equal(db.updates().length, 0);
});

test("panel: con el permiso, el admin cambia el CBU y solo lo que mandó", async () => {
  const db = fakeDb();
  await dp.updateDriverProfile(db, ADMIN, 1, { CBU: " 9999999999999999999999 " }, withPermit);
  const [u] = db.updates();
  assert.match(u.sql, /SET cbu = \$2, updated_at/);
  assert.deepEqual(u.params, [1, "9999999999999999999999"]);
});

test("ruta nueva del alta: resuelve la ficha por el token y solo guarda datos personales", async () => {
  const db = fakeDb();
  const id = await dp.updateOwnProfile(db, 20, { ...ALTA_APK_VIEJO, CBU: "9999999999999999999999" });
  assert.equal(id, 2);
  assert.doesNotMatch(db.updates()[0].sql, /cbu|alias|comision|tarifa_id/);
  await assert.rejects(dp.updateOwnProfile(fakeDb(), 99, ALTA_APK_VIEJO), { status: 404 });
});

test("vehículo y patente son texto: sin < > ni control, con largo razonable; no se guarda nada", async () => {
  const db = fakeDb();
  const es400 = (re) => (e) => e.status === 400 && re.test(e.message);
  await assert.rejects(() => dp.updateOwnProfile(db, 10, { vehiculo: 'Moto <img src=x onerror="alert(1)">' }), es400(/vehiculo: tiene caracteres no permitidos/));
  await assert.rejects(() => dp.updateOwnProfile(db, 10, { patente: "AB123CD<b>" }), es400(/patente/));
  await assert.rejects(() => dp.updateOwnProfile(db, 10, { vehiculo: "Moto\u0000" }), es400(/vehiculo/));
  await assert.rejects(() => dp.updateOwnProfile(db, 10, { vehiculo: "x".repeat(61) }), es400(/hasta 60/));
  await assert.rejects(() => dp.updateDriverProfile(db, ADMIN, "1", { patente: "AB 123 CD 4567" }, noPermit), es400(/hasta 12/));
  assert.equal(db.updates().length, 0, "no se guardó nada");
  await dp.updateOwnProfile(db, 10, { vehiculo: "Moto · Honda · Wave", patente: "A123BCD" });
  assert.equal(db.updates().length, 1, "lo de la app pasa");
});

test("un número inválido en un campo numérico da 400", async () => {
  await assert.rejects(dp.updateDriverProfile(fakeDb(), ADMIN, 1, { DNI: "treinta" }, withPermit), { status: 400 });
});
