// Tests de la Torre de control sin base real: el mapeo de la fuente
// (legacy.envios -> envío normalizado), la lectura con una db falsa, la
// lógica pura del tablero y el controller con la fuente inyectada.
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  toTowerShipment,
  readShipmentsForDay,
  readDriverDirectory,
  SOURCE,
  MAX_ROWS,
  ACTIVE_STATUS_PATTERN,
  DEPOT_USER_PATTERN,
  FINISHED_STATUS_PATTERN,
  WAITING_STATUS_PATTERN,
} = require("../legacy/controlTower/controlTower.source");
const { buildDashboard, classifyStatus, previousWorkday } = require("../legacy/controlTower/controlTower.logic");
const { classifyZone } = require("../legacy/controlTower/controlTower.zones");
const { createGetDashboard, validateQuery } = require("../legacy/controlTower/controlTower.controller");

const DAY = "2026-10-09";

function legacyRow(overrides = {}) {
  return {
    lightdata_id: 1,
    lightdata_empresa_id: "7",
    numero_tracking: "T1",
    cadete: "Juan Perez",
    estado: "En camino",
    estado_ml: null,
    fecha_colecta: "09/10/2026 08:15",
    fecha_estado: "09/10/2026 10:30",
    fecha_asignacion: null,
    fecha_wyn_flex: null,
    origen: "ML",
    turbo: null,
    nombre_fantasia: "Tienda",
    razon_social: null,
    direccion: "Calle 123",
    localidad: "Palermo",
    provincia: "CABA",
    cp: "1425",
    zonas: null,
    zona: null,
    latitud: "-34.58",
    longitud: "-58.42",
    last_synced_at: new Date("2026-10-09T13:00:00Z"),
    ...overrides,
  };
}

// Pool falso: connect() devuelve un cliente que responde con la misma función.
function fakePool(query) {
  return { query, connect: async () => ({ query, release() {} }) };
}

function shipment(overrides = {}) {
  return { ...toTowerShipment(legacyRow()), ...overrides };
}

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test("source: toTowerShipment usa fecha_colecta como fecha operativa y no lee fecha_asignacion", () => {
  const s = toTowerShipment(legacyRow({ fecha_asignacion: "01/01/2020 09:00", fecha_wyn_flex: "02/01/2020" }));
  assert.equal(s.operationalDate, "09/10/2026 08:15");
  assert.equal(s.key, "ld:7:1");
  assert.equal(s.driverName, "Juan Perez");
  assert.ok(!Object.values(s).includes("01/01/2020 09:00"));
  assert.equal(SOURCE.operationalDateField, "fecha_colecta");
});

test("source: sin lightdata_id identifica por tracking; sin ninguno, key null", () => {
  assert.equal(toTowerShipment(legacyRow({ lightdata_id: null })).key, "tracking:T1");
  assert.equal(toTowerShipment(legacyRow({ lightdata_id: null, numero_tracking: null })).key, null);
});

test("source: readShipmentsForDay busca por colecta, movimiento y carga activa; solo lectura", async () => {
  const calls = [];
  const db = fakePool(async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [legacyRow()] };
  });
  const result = await readShipmentsForDay(DAY, { includeCarryover: true, db });
  assert.equal(result.length, 1);
  assert.equal(result[0].tracking, "T1");
  const { sql, params } = calls.find((c) => /FROM legacy.envios/.test(c.sql));
  // [día-1, día+1], límite, carga activa sí/no, desde (ventana del poller + 1 de margen), estados activos.
  assert.deepEqual(params.slice(0, 5), ["2026-10-08", "2026-10-10", MAX_ROWS + 1, true, "2026-09-24"]);
  assert.equal(params[5], ACTIVE_STATUS_PATTERN);
  // Depósito (Larrazábal / Bermúdez): sus usuarios, los estados que lo cierran y "En espera".
  assert.deepEqual(params.slice(6), [DEPOT_USER_PATTERN, FINISHED_STATUS_PATTERN, WAITING_STATUS_PATTERN]);
  assert.match(sql, /lower\(btrim\(cadete\)\) ~ \$7/);
  assert.equal(SOURCE.carryoverDaysBack, 14);
  assert.match(sql, /^\s*SELECT/);
  const where = sql.slice(sql.indexOf("WHERE"));
  assert.match(where, /fecha_colecta/);
  assert.match(where, /fecha_estado/);
  assert.match(where, /btrim\(cadete\)/);
  // Acepta espacios iniciales, igual que el trim() del parser en JS (3 claves de fecha x 4 patrones).
  assert.equal((sql.match(/'\^\\s\*\(/g) || []).length, 12);
  assert.doesNotMatch(sql, /fecha_asignacion|fecha_wyn_flex/);
  assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE)\b/i);
  await readShipmentsForDay(DAY, { db });
  const shipmentQueries = calls.filter((c) => /FROM legacy.envios/.test(c.sql));
  assert.equal(shipmentQueries.length, 2);
  assert.equal(shipmentQueries[1].params[3], false);
});

test("source: el prefiltro de estados activos incluye los estados reales de la operación", () => {
  const re = new RegExp(ACTIVE_STATUS_PATTERN, "i");
  for (const s of [
    "En camino",
    "En camino al destinatario",
    "En camino reprogramado",
    "Retirado",
    "En planta de procesamiento",
    "En planta de procesamiento 2",
    "reprogramado por meli",
    "Reprogramado por el comprador",
    "REPROGRAMADO_POR_MELI",
    "REPROGRAMADO_POR_EL_COMPRADOR",
    "EN_CAMINO",
    "EN_TRANSITO",
    "EN_PLANTA",
  ])
    assert.ok(re.test(s), s);
  for (const s of ["Entregado", "Nadie", "Cancelado"]) assert.ok(!re.test(s), s);
});

test("source: supera el límite de filas -> 422 en vez de un panel parcial", async () => {
  const db = fakePool(async () => ({ rows: new Array(MAX_ROWS + 1).fill(legacyRow()) }));
  await assert.rejects(readShipmentsForDay(DAY, { db }), (err) => err.status === 422);
});

const ids = (data) => data.drivers.flatMap((d) => d.shipments.map((s) => s.id)).sort();

test("logic: entran los colectados hoy y los que se movieron hoy aunque se hayan colectado antes", () => {
  const data = buildDashboard(
    [
      shipment({ key: "colectado-hoy", stateDate: "09/10/2026 08:15", status: "Retirado" }),
      // Colectado antes, escaneado en Flex hoy (o pasado a "En camino" a las 17 h).
      shipment({
        key: "salio-hoy",
        operationalDate: "07/10/2026 15:00",
        stateDate: "09/10/2026 17:00",
        status: "En camino al destinatario",
      }),
      shipment({
        key: "entregado-hoy",
        operationalDate: "06/10/2026 12:00",
        stateDate: "09/10/2026 13:10",
        status: "Entregado",
      }),
      shipment({
        key: "de-ayer",
        operationalDate: "08/10/2026 12:00",
        stateDate: "08/10/2026 19:00",
        status: "Entregado",
      }),
      shipment({ key: "colectado-manana", operationalDate: "10/10/2026 00:10", stateDate: "10/10/2026 00:10" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.deepEqual(ids(data), ["colectado-hoy", "entregado-hoy", "salio-hoy"]);
  assert.equal(data.summary.total, 3);
  assert.equal(data.summary.previousDays, 2);
  assert.equal(data.summary.carryover, 0);
  const salio = data.drivers[0].shipments.find((s) => s.id === "salio-hoy");
  assert.equal(salio.fromPreviousDays, true);
  assert.equal(salio.carryover, false);
  assert.equal(salio.operationalDate, "2026-10-07 15:00");
  assert.equal(data.source.operationalDateField, "fecha_colecta");
});

test("logic: reasignado de un día para otro (reprogramado ayer, hoy otro chofer) entra con el chofer actual", () => {
  const data = buildDashboard(
    [
      shipment({
        key: "r",
        operationalDate: "07/10/2026 10:00",
        stateDate: "09/10/2026 09:30",
        status: "En camino reprogramado",
        driverUsername: "carlosg",
        driverName: "Carlos Gómez",
      }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.equal(data.drivers.length, 1);
  assert.equal(data.drivers[0].name, "Carlos Gómez");
  assert.equal(data.summary.rescheduled, 1);
  assert.equal(data.summary.incident, 0);
});

test("logic: hoy, la carga activa con chofer de días anteriores entra marcada como arrastre", () => {
  const data = buildDashboard(
    [
      shipment({
        key: "en-camino-desde-ayer",
        operationalDate: "08/10/2026 10:00",
        stateDate: "08/10/2026 17:00",
        status: "En camino",
      }),
      shipment({
        key: "sin-chofer",
        operationalDate: "08/10/2026 10:00",
        stateDate: "08/10/2026 17:00",
        status: "En camino",
        driverUsername: "",
        driverName: "",
      }),
      shipment({ key: "cerrado", operationalDate: "08/10/2026 10:00", stateDate: "08/10/2026 17:00", status: "Nadie" }),
      shipment({
        key: "fuera-de-ventana",
        operationalDate: "20/09/2026 10:00",
        stateDate: "20/09/2026 17:00",
        status: "En camino",
      }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.deepEqual(ids(data), ["en-camino-desde-ayer"]);
  assert.equal(data.includesCarryover, true);
  assert.equal(data.summary.carryover, 1);
  assert.equal(data.summary.previousDays, 1);
  assert.equal(data.drivers[0].shipments[0].carryover, true);
});

test("logic: para un día pasado no se agrega arrastre (el estado actual no dice qué había ese día)", () => {
  const data = buildDashboard(
    [
      shipment({
        key: "en-camino",
        operationalDate: "07/10/2026 10:00",
        stateDate: "07/10/2026 17:00",
        status: "En camino",
      }),
    ],
    { date: "2026-10-08", today: DAY, source: SOURCE },
  );
  assert.equal(data.summary.total, 0);
  assert.equal(data.includesCarryover, false);
});

test("logic: sin ninguna fecha legible no se ubica en un día; sin colecta pero con movimiento hoy, entra", () => {
  const data = buildDashboard(
    [
      shipment({ key: "a", operationalDate: "sin fecha", stateDate: "" }),
      shipment({ key: "b", operationalDate: "", stateDate: "09/10/2026 10:00" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.deepEqual(ids(data), ["b"]);
  assert.equal(data.quality.unreadableDates, 1);
  assert.equal(data.quality.missingCollectionDate, 1);
  assert.equal(data.drivers[0].shipments[0].operationalDate, null);
  assert.equal(data.drivers[0].shipments[0].fromPreviousDays, false);
});

test("logic: duplicados por key se cuentan una vez", () => {
  const data = buildDashboard([shipment({ key: "x" }), shipment({ key: "x" })], { date: DAY, today: DAY });
  assert.equal(data.summary.total, 1);
  assert.equal(data.quality.duplicateRows, 1);
});

test("logic: conteos por chofer, sin asignar, Flex y zona", () => {
  const data = buildDashboard(
    [
      shipment({ key: "1", status: "En camino", origin: "ML" }),
      shipment({ key: "2", status: "Entregado", origin: "ML", stateDate: "09/10/2026 11:45" }),
      shipment({ key: "3", status: "En camino", origin: "Directo", driverUsername: "", driverName: "" }),
      shipment({
        key: "4",
        status: "Nadie",
        origin: "TNube",
        locality: "",
        province: "",
        postalCode: "",
        zoneHint: "",
      }),
    ],
    { date: DAY, today: DAY },
  );
  assert.equal(data.summary.total, 4);
  assert.equal(data.summary.flexInTransit, 1);
  assert.equal(data.summary.nonFlexInTransit, 1);
  assert.equal(data.summary.unassigned, 1);
  assert.equal(data.summary.incident, 1);
  // El "4" no tiene localidad ni CP, pero Juan reparte en CABA: toma esa zona.
  assert.equal(data.quality.unknownZone, 0);
  assert.equal(data.quality.zoneFromDriver, 1);
  const juan = data.drivers.find((d) => d.name === "Juan Perez");
  assert.equal(juan.counts.total, 3);
  assert.equal(juan.lastDelivery, "2026-10-09 11:45");
  assert.equal(data.zones.find((z) => z.zone === "CABA").counts.total, 4);
});

test("logic: 'NO ENTREGADO' es incidencia, no entrega; ML completa un estado vacío", () => {
  assert.equal(classifyStatus({ status: "No entregado", mlStatus: "" }), "incident");
  assert.equal(classifyStatus({ status: "Entregado", mlStatus: "" }), "delivered");
  assert.equal(classifyStatus({ status: "", mlStatus: "delivered" }), "delivered");
});

test("logic: estados reales de Lightdata según la operación", () => {
  const cases = {
    Retirado: "pending",
    "En planta de procesamiento": "pending",
    "En planta de procesamiento 2": "pending",
    "En camino al destinatario": "inTransit",
    "En camino reprogramado": "rescheduled",
    "En camino": "inTransit",
    "reprogramado por meli": "delayed",
    "Reprogramado por el comprador": "rescheduled",
    Reprogramado: "incident",
    Nadie: "incident",
    "Nadie 2DA visita": "incident",
    "Entregado 2DA visita": "delivered",
    Cancelado: "cancelled",
    "Rechazado por el comprador": "incident",
    "Devuelto al cliente": "other",
  };
  for (const [status, expected] of Object.entries(cases))
    assert.equal(classifyStatus({ status, mlStatus: "" }), expected, status);
});

test("logic: demorado por Meli y reprogramado por comprador tienen contador propio y no cambian el estado del chofer", () => {
  const data = buildDashboard(
    [
      shipment({ key: "1", status: "Entregado", stateDate: "09/10/2026 12:00" }),
      shipment({ key: "2", status: "reprogramado por meli", stateDate: "09/10/2026 23:05" }),
      shipment({ key: "3", status: "Reprogramado por el comprador", stateDate: "09/10/2026 15:00" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const [driver] = data.drivers;
  assert.equal(driver.state, "finished");
  assert.equal(driver.counts.delayed, 1);
  assert.equal(driver.counts.rescheduled, 1);
  assert.equal(driver.counts.incident, 0);
  assert.equal(data.summary.delayed, 1);
  const labels = Object.fromEntries(driver.shipments.map((s) => [s.id, s.statusLabel]));
  assert.equal(labels["2"], "En camino (por Meli)");
  assert.equal(labels["3"], "Reprogramado por comprador");
});

test("logic: «En camino reprogramado» sin el dato de ML no cuenta en camino ni dispara la alerta", () => {
  const data = buildDashboard(
    [
      shipment({ key: "r", status: "En camino reprogramado", stateDate: "09/10/2026 20:06", mlSubstatus: "" }),
      shipment({ key: "n", status: "En camino" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.equal(data.summary.inTransit, 1);
  assert.equal(data.summary.rescheduled, 1);
  const r = data.drivers[0].shipments.find((s) => s.id === "r");
  assert.equal(r.status, "rescheduled");
  assert.equal(r.statusLabel, "Reprogramado por comprador");
});

test("logic: «En camino reprogramado» por el comprador no suma en reparto y pasa de un día al otro", () => {
  const data = buildDashboard(
    [
      shipment({
        key: "b",
        operationalDate: "08/10/2026 10:00",
        stateDate: "08/10/2026 21:13",
        status: "En camino reprogramado",
        mlSubstatus: "buyer_rescheduled",
      }),
      shipment({ key: "n", status: "En camino" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.equal(data.summary.inTransit, 1);
  assert.equal(data.summary.flexInTransit + data.summary.nonFlexInTransit, 1);
  assert.equal(data.summary.rescheduled, 1);
  const b = data.drivers[0].shipments.find((s) => s.id === "b");
  assert.equal(b.status, "rescheduled");
  assert.equal(b.carryover, true);
});

test("logic: estados con guion bajo se clasifican igual que con espacios", () => {
  assert.equal(classifyStatus({ status: "", mlStatus: "out_for_delivery" }), "inTransit");
  assert.equal(classifyStatus({ status: "OUT_FOR_DELIVERY", mlStatus: "" }), "inTransit");
  assert.equal(classifyStatus({ status: "ENTREGADO_CONFIRMADO", mlStatus: "" }), "delivered");
  assert.equal(classifyStatus({ status: "NO_ENTREGADO", mlStatus: "" }), "incident");
});

test("controller: valida fecha y tipo; rechaza fechas futuras", () => {
  assert.ok(validateQuery({ date: "2026-10-10" }, DAY).error);
  assert.ok(validateQuery({ date: "09/10/2026" }, DAY).error);
  assert.ok(validateQuery({ shippingType: "otro" }, DAY).error);
  assert.deepEqual(validateQuery({}, DAY), { date: DAY, today: DAY, shippingType: "all" });
});

test("controller: lee de la fuente inyectada y devuelve el tablero", async () => {
  const asked = [];
  const getDashboard = createGetDashboard({
    readShipmentsForDay: async (date, opts) => {
      asked.push([date, opts.includeCarryover]);
      return [shipment()];
    },
    nowParts: () => ({ dateKey: DAY }),
    env: {},
  });
  const res = fakeRes();
  await getDashboard({ query: {} }, res);
  await getDashboard({ query: { date: "2026-10-08" } }, fakeRes());
  // La carga de días anteriores solo se pide para hoy.
  assert.deepEqual(asked, [
    [DAY, true],
    ["2026-10-08", false],
  ]);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.body.summary.total, 1);
  assert.equal(res.body.source.operationalDateLabel, "Fecha de colecta");
  assert.equal(res.body.source.countLabel, "Envíos");
  assert.match(res.body.source.scopeDescription, /no es la fecha de asignación/);
  // Por defecto el poller está prendido cada 5 min, como lo arranca index.js.
  assert.deepEqual(res.body.sync, { enabled: true, intervalMinutes: 5 });
});

test("controller: informa la cadencia configurada de la sincronización y si está apagada", async () => {
  const getDashboard = createGetDashboard({
    readShipmentsForDay: async () => [],
    nowParts: () => ({ dateKey: DAY }),
    env: { LIGHTDATA_POLLER_ENABLED: "false", LIGHTDATA_POLLER_INTERVAL_MS: "600000" },
  });
  const res = fakeRes();
  await getDashboard({ query: {} }, res);
  assert.deepEqual(res.body.sync, { enabled: false, intervalMinutes: 10 });
});

test("controller: comparte la lectura del mismo día durante 30 s y no guarda los errores", async () => {
  let now = 0;
  let reads = 0;
  let fail = true;
  const getDashboard = createGetDashboard({
    readShipmentsForDay: async () => {
      reads++;
      if (fail) throw new Error("caída");
      return [shipment()];
    },
    nowParts: () => ({ dateKey: DAY }),
    env: {},
    clock: () => now,
  });
  const original = console.error;
  console.error = () => {};
  try {
    await getDashboard({ query: {} }, fakeRes());
  } finally {
    console.error = original;
  }
  fail = false;
  await Promise.all([getDashboard({ query: {} }, fakeRes()), getDashboard({ query: {} }, fakeRes())]);
  assert.equal(reads, 2);
  now = 29999;
  await getDashboard({ query: {} }, fakeRes());
  assert.equal(reads, 2);
  now = 30000;
  await getDashboard({ query: {} }, fakeRes());
  assert.equal(reads, 3);
});

test("controller: error de la fuente sin status -> 500 con mensaje genérico", async () => {
  const getDashboard = createGetDashboard({
    readShipmentsForDay: async () => {
      throw new Error("connection refused");
    },
    nowParts: () => ({ dateKey: DAY }),
  });
  const res = fakeRes();
  const original = console.error;
  console.error = () => {};
  try {
    await getDashboard({ query: {} }, res);
  } finally {
    console.error = original;
  }
  assert.equal(res.statusCode, 500);
  assert.doesNotMatch(res.body.error, /connection refused/);
});

// --- Nombres de choferes: Lightdata solo informa el usuario; el nombre sale de los choferes de Lynx.

function directoryDb({ drivers = [], aliases = [], aliasError = null, driversError = null, shipments = [] } = {}) {
  return fakePool(async (sql) => {
    if (/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
    if (/FROM legacy\.envios/.test(sql)) return { rows: shipments };
    if (/driver_legacy_alias/.test(sql)) {
      if (aliasError) throw aliasError;
      return { rows: aliases };
    }
    if (/driver_data/.test(sql)) {
      if (driversError) throw driversError;
      return { rows: drivers };
    }
    throw new Error("consulta inesperada");
  });
}

test("source: el directorio cruza usuario de Lightdata -> nombre y apellido, incluidos alias, sin distinguir mayúsculas", async () => {
  const directory = await readDriverDirectory(
    directoryDb({
      drivers: [
        { driver_id: 7, username: " EstebanN ", first_name: "Esteban", last_name: "Navarro" },
        { driver_id: 9, username: "pendiente", first_name: "NECESITA_IDENTIDAD", last_name: "NECESITA_IDENTIDAD" },
      ],
      aliases: [{ driver_id: 7, username: "esteban2", first_name: "Esteban", last_name: "Navarro" }],
    }),
  );
  assert.deepEqual(directory.get("estebann"), { driverId: 7, name: "Esteban Navarro" });
  assert.deepEqual(directory.get("esteban2"), { driverId: 7, name: "Esteban Navarro" });
  assert.deepEqual(directory.get("pendiente"), { driverId: 9, name: "" });
});

test("source: sin la tabla de alias (base sin migrar) el directorio igual funciona", async () => {
  const missing = Object.assign(new Error("relation does not exist"), { code: "42P01" });
  const directory = await readDriverDirectory(
    directoryDb({
      drivers: [{ driver_id: 7, username: "estebann", first_name: "Esteban", last_name: "Navarro" }],
      aliasError: missing,
    }),
  );
  assert.equal(directory.get("estebann").name, "Esteban Navarro");
});

test("source: el envío muestra nombre y apellido; sin vínculo o sin nombre cargado, el usuario", () => {
  const directory = new Map([
    ["estebann", { driverId: 7, name: "Esteban Navarro" }],
    ["pendiente", { driverId: 9, name: "" }],
  ]);
  const linked = toTowerShipment(legacyRow({ cadete: "estebann" }), directory);
  assert.equal(linked.driverName, "Esteban Navarro");
  assert.equal(linked.driverUsername, "estebann");
  assert.equal(linked.driverKey, "driver:7");
  const unlinked = toTowerShipment(legacyRow({ cadete: "laplata" }), directory);
  assert.equal(unlinked.driverName, "laplata");
  assert.equal(unlinked.driverKey, null);
  assert.equal(toTowerShipment(legacyRow({ cadete: "pendiente" }), directory).driverName, "pendiente");
});

test("source: si falla la lectura de nombres, la Torre sigue con los usuarios", async () => {
  const original = console.warn;
  console.warn = () => {};
  try {
    const result = await readShipmentsForDay(DAY, {
      db: directoryDb({ shipments: [legacyRow({ cadete: "estebann" })], driversError: new Error("timeout") }),
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].driverName, "estebann");
  } finally {
    console.warn = original;
  }
});

test("logic: un chofer con dos usuarios vinculados es una sola fila, con nombre y apellido", () => {
  const directory = new Map([
    ["estebann", { driverId: 7, name: "Esteban Navarro" }],
    ["esteban2", { driverId: 7, name: "Esteban Navarro" }],
  ]);
  const data = buildDashboard(
    [
      toTowerShipment(legacyRow({ lightdata_id: 1, cadete: "estebann" }), directory),
      toTowerShipment(legacyRow({ lightdata_id: 2, cadete: "esteban2" }), directory),
      toTowerShipment(legacyRow({ lightdata_id: 3, cadete: "laplata" }), directory),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const esteban = data.drivers.find((d) => d.id === "driver:7");
  assert.equal(esteban.name, "Esteban Navarro");
  assert.equal(esteban.counts.total, 2);
  assert.deepEqual(esteban.usernames.sort(), ["esteban2", "estebann"]);
  assert.equal(data.drivers.find((d) => d.name === "laplata").counts.total, 1);
  assert.equal(data.summary.drivers, 2);
});

// --- Zonas por código postal: la localidad no reconocida no deja el envío "por revisar" si el CP es seguro.

test("zonas: con localidad no reconocida decide el CP revisado o derivado; un CP repartido sigue por revisar", () => {
  const zone = (locality, postalCode) => classifyZone({ locality, postalCode, zoneHint: "", province: "" });
  assert.equal(zone("GRAL PACHECO", "1617"), "NORTE"); // CP revisado a mano
  assert.equal(zone("Lote 117", "1621"), "NORTE"); // barrio privado, CP derivado
  assert.equal(zone("", "1621"), "NORTE");
  assert.equal(zone("Abasto", "1903"), "SUR");
  assert.equal(zone("Jose Ingenieros, 3 de febrero", "1703"), "OESTE");
  // Partido de San Martín: Oeste en nuestra logística, por localidad o por CP.
  assert.equal(zone("San Martín provincia de Buenos aires", "1650"), "OESTE");
  assert.equal(zone("San Martin", ""), "OESTE");
  assert.equal(zone("Villa Ballester", ""), "OESTE");
  assert.equal(zone("", "1650"), "OESTE");
  assert.equal(zone("Partido sin nombre", "5000"), "Sin clasificar"); // CP fuera de las tablas
  assert.equal(zone("Mar del Plata", "7600"), "Sin clasificar"); // fuera de las tablas
  assert.equal(zone("Palermo", "1650"), "CABA"); // la localidad reconocida manda sobre el CP
});

// --- En depósito (Larrazábal): asignados a sus usuarios o "En espera", sin cerrar.

const depotShipment = (cadete, overrides = {}) => ({ ...toTowerShipment(legacyRow({ cadete })), ...overrides });

test("source: marca el depósito de Larrazábal por usuario, sin distinguir mayúsculas; Araoz no", () => {
  assert.equal(toTowerShipment(legacyRow({ cadete: " LarrazabalDeposito " })).depotAssigned, true);
  assert.equal(toTowerShipment(legacyRow({ cadete: "cierrachoferlarrazabal" })).depotAssigned, true);
  assert.equal(toTowerShipment(legacyRow({ cadete: "enviosenespera" })).depotAssigned, true);
  assert.equal(toTowerShipment(legacyRow({ cadete: "cierrachoferbermudez" })).depotAssigned, true);
  assert.equal(toTowerShipment(legacyRow({ cadete: "BermudezDeposito" })).depotAssigned, true);
  assert.equal(toTowerShipment(legacyRow({ cadete: "depositobermudez" })).depotAssigned, true);
  assert.equal(toTowerShipment(legacyRow({ cadete: "cierrachoferyerbal" })).depotAssigned, true);
  assert.equal(toTowerShipment(legacyRow({ cadete: "YerbalDeposito" })).depotAssigned, true);
  assert.equal(toTowerShipment(legacyRow({ cadete: "juanbermudez" })).depotAssigned, false);
  assert.equal(toTowerShipment(legacyRow({ cadete: "Araozdeposito" })).depotAssigned, false);
  assert.equal(toTowerShipment(legacyRow()).depotAssigned, false);
  const finished = new RegExp(FINISHED_STATUS_PATTERN, "i");
  for (const s of ["Entregado", "Entregado 2DA visita", "Cancelado", "Devuelto al cliente"])
    assert.ok(finished.test(s), s);
  for (const s of [
    "Nadie",
    "reprogramado por meli",
    "Rechazado por el comprador",
    "No entregado",
    "Retirado",
    "En espera",
  ])
    assert.ok(!finished.test(s), s);
});

test("logic: lo que está en el depósito va al panel, con arrastre de días anteriores, y no a las zonas de choferes", () => {
  const data = buildDashboard(
    [
      depotShipment("larrazabaldeposito", {
        key: "nadie-ayer",
        operationalDate: "07/10/2026 10:00",
        stateDate: "08/10/2026 20:00",
        status: "Nadie",
      }),
      depotShipment("cierrachoferlarrazabal", {
        key: "meli-hoy",
        stateDate: "09/10/2026 23:05",
        status: "reprogramado por meli",
      }),
      shipment({
        key: "en-espera-con-chofer",
        operationalDate: "08/10/2026 10:00",
        stateDate: "08/10/2026 18:00",
        status: "En espera",
      }),
      depotShipment("larrazabaldeposito", { key: "cancelado-hoy", stateDate: "09/10/2026 12:00", status: "Cancelado" }),
      depotShipment("larrazabaldeposito", {
        key: "fuera-de-ventana",
        operationalDate: "20/09/2026 10:00",
        stateDate: "20/09/2026 17:00",
        status: "Nadie",
      }),
      depotShipment("Araozdeposito", { key: "araoz", status: "Nadie" }),
      shipment({ key: "chofer", status: "En camino" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.deepEqual(
    data.depot.shipments.map((s) => s.id),
    ["nadie-ayer", "en-espera-con-chofer", "meli-hoy"],
  ); // la colecta más antigua primero
  assert.equal(data.depot.shipments[0].assignedTo, "larrazabaldeposito");
  assert.equal(data.depot.shipments[0].carryover, true);
  assert.equal(data.depot.counts.total, 3);
  assert.equal(data.summary.inDepot, 3);
  assert.equal(data.quality.depotClosed, 1);
  // El resumen cuenta todo lo del día; las zonas, solo lo que está con choferes u operación interna.
  assert.equal(data.summary.total, 6);
  assert.equal(data.summary.cancelled, 1);
  assert.deepEqual(ids(data), ["araoz", "chofer"]);
  assert.equal(
    data.zones.reduce((n, z) => n + z.counts.total, 0),
    2,
  );
  assert.equal(data.drivers.find((d) => d.id === "__internal__").counts.total, 1); // Araoz sigue como operación interna
  assert.ok(!data.drivers.some((d) => d.id === "__depot__"));
});

test("logic: para un día pasado el depósito no arrastra días anteriores", () => {
  const data = buildDashboard(
    [
      depotShipment("larrazabaldeposito", {
        key: "nadie-antes",
        operationalDate: "06/10/2026 10:00",
        stateDate: "06/10/2026 20:00",
        status: "Nadie",
      }),
    ],
    { date: "2026-10-08", today: DAY, source: SOURCE },
  );
  assert.equal(data.depot.counts.total, 0);
});

test("logic: un envío por revisar lleva su CP para listarlo", () => {
  const data = buildDashboard([shipment({ key: "x", locality: "", postalCode: "5000", province: "", zoneHint: "" })], {
    date: DAY,
    today: DAY,
    source: SOURCE,
  });
  const [s] = data.drivers[0].shipments;
  assert.equal(s.zone, "Sin clasificar");
  assert.equal(s.postalCode, "5000");
  assert.equal(data.quality.unknownZone, 1);
});

// --- Zona por chofer: lo que ni la localidad ni el CP ubican va a la zona en la que reparte su chofer.

const { zoneFromDriver, distanceKm } = require("../legacy/controlTower/controlTower.geo");

test("geo: distancia en km entre dos puntos (Obelisco -> Plaza San Martín de San Martín, ~16 km)", () => {
  const km = distanceKm({ latitude: -34.6037, longitude: -58.3816 }, { latitude: -34.5747, longitude: -58.5373 });
  assert.ok(km > 13 && km < 17, String(km));
});

test("geo: zona por chofer — una zona, la más cercana o la mayoritaria; sin otros envíos, ninguna", () => {
  const at = (zone, latitude = null, longitude = null) => ({ zone, latitude, longitude });
  assert.equal(zoneFromDriver(at(null), [at("OESTE"), at("OESTE")]), "OESTE");
  // Opera en dos zonas: decide su envío más cercano.
  const sanMartin = at(null, -34.575, -58.537);
  assert.equal(
    zoneFromDriver(sanMartin, [at("OESTE", -34.58, -58.54), at("NORTE", -34.47, -58.51), at("NORTE", -34.46, -58.52)]),
    "OESTE",
  );
  // Sin coordenadas para comparar: la zona con más envíos suyos.
  assert.equal(zoneFromDriver(at(null), [at("OESTE"), at("NORTE"), at("NORTE")]), "NORTE");
  assert.equal(zoneFromDriver(at(null), []), null);
});

test("logic: un envío sin zona de un chofer real toma la zona del chofer; sin chofer sigue por revisar", () => {
  const sinZona = { locality: "Barrio privado", postalCode: "5000", province: "", zoneHint: "" };
  const data = buildDashboard(
    [
      shipment({
        key: "fabri-1",
        driverUsername: "fabricio",
        driverName: "Fabricio Rodriguez",
        locality: "Caseros",
        postalCode: "1678",
      }),
      shipment({ key: "fabri-sin-zona", driverUsername: "fabricio", driverName: "Fabricio Rodriguez", ...sinZona }),
      shipment({ key: "sin-chofer", driverUsername: "", driverName: "", ...sinZona }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const fabricio = data.drivers.find((d) => d.name === "Fabricio Rodriguez");
  const deducido = fabricio.shipments.find((s) => s.id === "fabri-sin-zona");
  assert.equal(deducido.zone, "OESTE");
  assert.equal(deducido.zoneFromDriver, true);
  assert.equal(fabricio.shipments.find((s) => s.id === "fabri-1").zoneFromDriver, false);
  assert.deepEqual(fabricio.zones, ["OESTE"]);
  assert.equal(data.zones.find((z) => z.zone === "OESTE").counts.total, 2);
  assert.equal(data.drivers.find((d) => d.id === "__unassigned__").shipments[0].zone, "Sin clasificar");
  assert.equal(data.quality.zoneFromDriver, 1);
  assert.equal(data.quality.unknownZone, 1);
});

// --- Alertas geográficas: envíos lejos del núcleo del reparto de su chofer.

function repartoCaba(username, extra = []) {
  const caba = [
    ["-34.600", "-58.430"],
    ["-34.605", "-58.425"],
    ["-34.595", "-58.440"],
    ["-34.610", "-58.435"],
    ["-34.602", "-58.420"],
  ];
  return [
    ...caba.map(([latitud, longitud], i) =>
      toTowerShipment(legacyRow({ lightdata_id: 1000 + i, cadete: username, latitud, longitud, origen: "ML" })),
    ),
    ...extra.map((overrides, i) =>
      toTowerShipment(legacyRow({ lightdata_id: 2000 + i, cadete: username, origen: "ML", ...overrides })),
    ),
  ];
}

test("geo: un envío aislado a más de 30 km del núcleo es alerta principal; sin coordenadas va aparte", () => {
  const data = buildDashboard(
    repartoCaba("juanp", [
      { latitud: "-34.920", longitud: "-57.950" }, // La Plata, ~55 km
      { latitud: "", longitud: "" },
    ]),
    { date: DAY, today: DAY, source: SOURCE },
  );
  const { items, summary } = data.geoAlerts;
  assert.equal(summary.main, 1);
  assert.equal(summary.noLocation, 1);
  const [main] = items;
  assert.equal(main.severity, "main");
  assert.equal(main.driverName, "juanp");
  assert.equal(main.groupSize, 1);
  assert.ok(main.distanceKm > 50 && main.distanceKm < 60, String(main.distanceKm));
  assert.match(main.reason, /lejos de sus otros envíos.$/);
  assert.equal(items[1].severity, "noLocation");
});

test("geo: una logística tiene límite de 40 km; dos envíos lejanos juntos forman un grupo secundario", () => {
  const moreno = [
    { latitud: "-34.650", longitud: "-58.790" },
    { latitud: "-34.655", longitud: "-58.795" },
  ]; // ~33 km
  const reparto = buildDashboard(repartoCaba("juanp", moreno), { date: DAY, today: DAY, source: SOURCE }).geoAlerts;
  assert.deepEqual(
    reparto.items.map((i) => [i.severity, i.groupSize]),
    [
      ["main", 2],
      ["main", 2],
    ],
  );
  assert.equal(
    buildDashboard(repartoCaba("marianelavillarreal", moreno), { date: DAY, today: DAY, source: SOURCE }).geoAlerts
      .items[0].logistics,
    true,
  );
  const logistica = buildDashboard(repartoCaba("auraflex", moreno), {
    date: DAY,
    today: DAY,
    source: SOURCE,
  }).geoAlerts;
  assert.equal(logistica.items[0].logistics, true);
  assert.equal(logistica.items[0].thresholdKm, 40);
  assert.deepEqual(
    logistica.items.map((i) => i.severity),
    ["light", "light"],
  );
  assert.equal(logistica.summary.main, 0);
});

test("geo: con menos de 4 envíos ubicados no hay núcleo, y lo cercano no alerta", () => {
  const pocos = buildDashboard(
    [
      toTowerShipment(legacyRow({ lightdata_id: 1, cadete: "x", latitud: "-34.6", longitud: "-58.43" })),
      toTowerShipment(legacyRow({ lightdata_id: 2, cadete: "x", latitud: "-34.92", longitud: "-57.95" })),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  ).geoAlerts;
  assert.equal(pocos.items.length, 0);
  assert.equal(
    buildDashboard(repartoCaba("juanp"), { date: DAY, today: DAY, source: SOURCE }).geoAlerts.items.length,
    0,
  );
});

// --- Cobros, cambios y retiros.

test("source: cobro con el criterio de Liquidaciones; cambio y retiro por el tracking", () => {
  assert.equal(toTowerShipment(legacyRow({ total_cobranza: "96500" })).collection, 96500);
  assert.equal(toTowerShipment(legacyRow({ total_cobranza: "" })).collection, null);
  assert.equal(toTowerShipment(legacyRow({ total_cobranza: "abc" })).collection, null);
  assert.equal(toTowerShipment(legacyRow({ numero_tracking: "cambio #123456" })).management, "exchange");
  assert.equal(toTowerShipment(legacyRow({ numero_tracking: "RETIRO 55" })).management, "pickup");
  assert.equal(toTowerShipment(legacyRow()).management, null);
});

test("logic: cambios y cobros cerrados el último día de reparto van aparte y no suman en el día", () => {
  const ayer = { operationalDate: "08/10/2026 09:00", stateDate: "08/10/2026 18:00", status: "Entregado" };
  const data = buildDashboard(
    [
      shipment({ key: "cambio-ayer", management: "exchange", ...ayer }),
      shipment({ key: "cobro-ayer", collection: 9000, ...ayer, status: "Nadie" }),
      shipment({ key: "comun-ayer", ...ayer }),
      shipment({ key: "cambio-viejo", management: "exchange", ...ayer, stateDate: "07/10/2026 18:00" }),
      // Sigue en camino (colectado fuera de la ventana de arrastre): no se cerró, no es "de ayer".
      shipment({
        key: "cambio-activo",
        management: "exchange",
        ...ayer,
        operationalDate: "01/09/2026 09:00",
        status: "En camino",
      }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.deepEqual(
    data.previousManagements.map((s) => [s.id, s.assignedTo]),
    [
      ["cambio-ayer", "Juan Perez"],
      ["cobro-ayer", "Juan Perez"],
    ],
  );
  assert.equal(data.summary.total, 0);
  assert.equal(data.quality.shipmentsRead, 0);
});

test("logic: quién recibe y su teléfono viajan cuando Lightdata los tiene", () => {
  const data = buildDashboard(
    [
      shipment({ key: "c1", collection: 5000, recipient: "Ana", recipientPhone: "11 5555" }),
      shipment({ key: "n1", recipient: "Carla" }),
      shipment({ key: "v1" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const byId = new Map(data.drivers[0].shipments.map((s) => [s.id, s]));
  assert.equal(byId.get("c1").recipientPhone, "11 5555");
  assert.equal(byId.get("n1").recipient, "Carla");
  assert.equal("recipientPhone" in byId.get("n1"), false);
  assert.equal("recipient" in byId.get("v1"), false);
});

test("logic: cobros por chofer (sin cancelados), cobrado = entregados; cambios y retiros contados", () => {
  const data = buildDashboard(
    [
      shipment({ key: "c1", collection: 96500, status: "Entregado", stateDate: "09/10/2026 12:00" }),
      shipment({ key: "c2", collection: 1500.5, status: "En camino" }),
      shipment({ key: "c3", collection: 20000, status: "Cancelado" }),
      shipment({ key: "x1", management: "exchange", status: "En camino" }),
      shipment({ key: "r1", management: "pickup", status: "Entregado", stateDate: "09/10/2026 13:00" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const [juan] = data.drivers;
  assert.equal(juan.counts.collections, 2);
  assert.equal(juan.counts.collectionCents, 9800050);
  assert.equal(juan.counts.collectedCents, 9650000);
  assert.equal(juan.counts.exchanges, 1);
  assert.equal(juan.counts.pickups, 1);
  assert.equal(data.summary.collections, 2);
  assert.equal(juan.shipments.find((s) => s.id === "c1").collection, 96500);
  assert.equal(juan.shipments.find((s) => s.id === "x1").management, "exchange");
});

test("geo: un envío de otra zona geolocalizado en pleno CABA (Obelisco) es ubicación dudosa, no alerta", () => {
  const lomas = [
    ["-34.760", "-58.400"],
    ["-34.765", "-58.405"],
    ["-34.755", "-58.395"],
    ["-34.762", "-58.410"],
    ["-34.758", "-58.398"],
  ];
  const reparto = lomas.map(([latitud, longitud], i) =>
    toTowerShipment(
      legacyRow({
        lightdata_id: 3000 + i,
        cadete: "marcelom",
        localidad: "Lomas de Zamora",
        cp: "1832",
        latitud,
        longitud,
      }),
    ),
  );
  // Unamuno 241 (Lomas, SUR) que el geocodificador mandó al microcentro.
  const fallido = toTowerShipment(
    legacyRow({
      lightdata_id: 3999,
      cadete: "marcelom",
      localidad: "Lomas de Zamora",
      cp: "1832",
      latitud: "-34.6084",
      longitud: "-58.3721",
    }),
  );
  // Otro envío del SUR mal geolocalizado cerca: no tiene que "respaldar" al primero.
  const otroFallido = toTowerShipment(
    legacyRow({
      lightdata_id: 3998,
      cadete: "otra",
      localidad: "Lanus",
      cp: "1824",
      latitud: "-34.6209",
      longitud: "-58.3757",
    }),
  );
  const microcentro = [
    ["-34.6037", "-58.3816"],
    ["-34.6050", "-58.3790"],
    ["-34.6100", "-58.3740"],
    ["-34.6070", "-58.3770"],
    ["-34.6120", "-58.3800"],
    ["-34.6000", "-58.3750"],
  ].map(([latitud, longitud], i) =>
    toTowerShipment(
      legacyRow({ lightdata_id: 4000 + i, cadete: "otro", localidad: "San Nicolas", cp: "1035", latitud, longitud }),
    ),
  );
  const { items, summary } = buildDashboard([...reparto, fallido, otroFallido, ...microcentro], {
    date: DAY,
    today: DAY,
    source: SOURCE,
  }).geoAlerts;
  const alerta = items.find((i) => i.shipment.id === "ld:7:3999");
  assert.equal(alerta.severity, "doubtfulLocation");
  assert.match(alerta.reason, /geolocalización fallida/);
  assert.equal(summary.main, 0);
  assert.equal(summary.light, 0);
  assert.equal(summary.doubtfulLocation, 1);
  assert.ok(alerta.center && alerta.center.latitude < -34.7);
});

test("geo: lejos del núcleo pero dentro de otro concentrado del chofer no alerta; varios paquetes en un mismo domicilio sí", () => {
  // Concentrado en Moreno: 3 puntos distintos a pocos km.
  const morenoConcentrado = [
    ["-34.650", "-58.790"],
    ["-34.660", "-58.780"],
    ["-34.640", "-58.800"],
  ].map(([latitud, longitud]) => ({ latitud, longitud }));
  const concentrado = buildDashboard(repartoCaba("juanp", morenoConcentrado), {
    date: DAY,
    today: DAY,
    source: SOURCE,
  }).geoAlerts;
  assert.equal(concentrado.items.filter((i) => i.severity === "main" || i.severity === "light").length, 0);
  // Dos paquetes en el mismo domicilio lejano: es un solo punto, alerta.
  const mismoDomicilio = [
    { latitud: "-34.958", longitud: "-58.263" },
    { latitud: "-34.958", longitud: "-58.263" },
  ];
  const domicilio = buildDashboard(repartoCaba("juanp", mismoDomicilio), {
    date: DAY,
    today: DAY,
    source: SOURCE,
  }).geoAlerts;
  assert.deepEqual(
    domicilio.items.map((i) => [i.severity, i.groupSize]),
    [
      ["main", 2],
      ["main", 2],
    ],
  );
  assert.match(domicilio.items[0].reason, /2 envíos en ese punto o muy cerca/);
});

test("logic: el resumen por fecha de colecta cuenta solo lo colectado en el día", () => {
  const data = buildDashboard(
    [
      shipment({ key: "colectado-hoy", stateDate: "09/10/2026 08:15", status: "Retirado" }),
      shipment({
        key: "colectado-hoy-sin-chofer",
        stateDate: "09/10/2026 08:15",
        status: "Retirado",
        driverUsername: "",
        driverName: "",
      }),
      shipment({
        key: "salio-hoy",
        operationalDate: "07/10/2026 15:00",
        stateDate: "09/10/2026 17:00",
        status: "En camino",
      }),
      shipment({
        key: "arrastre",
        operationalDate: "08/10/2026 10:00",
        stateDate: "08/10/2026 17:00",
        status: "En camino",
      }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.equal(data.summary.total, 4);
  assert.equal(data.collectedSummary.total, 2);
  assert.equal(data.collectedSummary.previousDays, 0);
  assert.equal(data.collectedSummary.pending, 2);
  assert.equal(data.collectedSummary.unassigned, 1);
  assert.equal(data.collectedSummary.drivers, 1);
  assert.equal(data.collectedSummary.activeDrivers, 0);
});

test("logic: hoy, lo reprogramado por meli de ayer con chofer entra como arrastre (se reintenta hoy)", () => {
  const data = buildDashboard(
    [
      shipment({
        key: "meli-anoche",
        operationalDate: "08/10/2026 10:00",
        stateDate: "08/10/2026 23:05",
        status: "reprogramado por meli",
      }),
      shipment({
        key: "meli-sin-chofer",
        operationalDate: "08/10/2026 10:00",
        stateDate: "08/10/2026 23:05",
        status: "reprogramado por meli",
        driverUsername: "",
        driverName: "",
      }),
      shipment({
        key: "nadie-ayer",
        operationalDate: "08/10/2026 10:00",
        stateDate: "08/10/2026 18:00",
        status: "Nadie",
      }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.deepEqual(ids(data), ["meli-anoche"]);
  const [juan] = data.drivers;
  // Se arrastra: no cuenta en lo de hoy y el chofer queda pendiente de salida.
  assert.equal(juan.counts.total, 0);
  assert.equal(juan.carried.delayed, 1);
  assert.equal(juan.state, "pending");
});

test("logic: los de días anteriores se separan en Flex y particulares", () => {
  const data = buildDashboard(
    [
      shipment({
        key: "f-viejo",
        operationalDate: "07/10/2026 15:00",
        stateDate: "09/10/2026 17:00",
        status: "En camino",
        origin: "ML",
      }),
      shipment({
        key: "p-viejo",
        operationalDate: "07/10/2026 15:00",
        stateDate: "09/10/2026 17:00",
        status: "En camino",
        origin: "Directo",
      }),
      shipment({ key: "f-hoy", status: "En camino", origin: "ML" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.equal(data.summary.previousDays, 2);
  assert.equal(data.summary.flexPreviousDays, 1);
  assert.equal(data.summary.nonFlexPreviousDays, 1);
});

test("logic: hoy solo se arrastra lo en camino del último día de reparto; lo más viejo queda sin cerrar", () => {
  const data = buildDashboard(
    [
      shipment({
        key: "ayer",
        operationalDate: "07/10/2026 10:00",
        stateDate: "08/10/2026 18:00",
        status: "En camino",
      }),
      shipment({
        key: "viejo",
        operationalDate: "05/10/2026 10:00",
        stateDate: "05/10/2026 20:00",
        status: "En camino",
      }),
      shipment({
        key: "meli",
        operationalDate: "05/10/2026 10:00",
        stateDate: "05/10/2026 23:30",
        status: "reprogramado por meli",
      }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  assert.deepEqual(data.drivers[0].shipments.map((s) => s.id).sort(), ["ayer", "meli"]);
  assert.equal(data.summary.inTransit, 1);
  assert.deepEqual(
    data.unclosed.map((s) => s.id),
    ["viejo"],
  );
  assert.equal(data.unclosed[0].assignedTo, "Juan Perez");
  // Con el id del chofer, para que su detalle también lo muestre.
  assert.equal(data.unclosed[0].driverId, data.drivers[0].id);
  // Los días que abarca, para decirlo en pantalla.
  assert.equal(data.unclosedRange.to, "2026-10-07");
  assert.ok(data.unclosedRange.from <= "2026-10-05");
});

test("logic: el último día de reparto de un lunes es el sábado", () => {
  assert.equal(previousWorkday("2026-10-12"), "2026-10-10");
  assert.equal(previousWorkday("2026-10-13"), "2026-10-12");
});

test("logic: filas sin id ni tracking reciben ids distintos aunque queden sin cerrar", () => {
  const data = buildDashboard(
    [
      shipment({ key: null, operationalDate: "05/10/2026 10:00", stateDate: "05/10/2026 20:00", status: "En camino" }),
      shipment({ key: null, operationalDate: "05/10/2026 11:00", stateDate: "05/10/2026 20:30", status: "En camino" }),
      shipment({ key: null, status: "En camino" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const ids = [...data.unclosed, ...data.drivers.flatMap((d) => d.shipments)].map((s) => s.id);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3);
});

test("logic: una fecha de estado sin hora no se convierte en medianoche", () => {
  const data = buildDashboard([shipment({ key: "d", stateDate: "2026-10-09", status: "Entregado" })], {
    date: DAY,
    today: DAY,
    source: SOURCE,
  });
  assert.equal(data.drivers[0].shipments[0].stateDate, "2026-10-09");
});

test("zonas: una localidad mal escrita toma la zona de la conocida más parecida; el CP manda si decide", () => {
  const zone = (locality, postalCode) => classifyZone({ locality, postalCode, zoneHint: "", province: "" });
  assert.equal(zone("Villa linch", ""), "OESTE"); // Villa Lynch
  assert.equal(zone("Villa linch", "1650"), "OESTE");
  assert.equal(zone("Banfiel", ""), "SUR"); // Banfield
  assert.equal(zone("Arana", "1909"), "SUR"); // La Plata por CP
  assert.equal(zone("Xyzwq", ""), "Sin clasificar"); // nada parecido
});

test("controller: una lectura en curso se comparte aunque pasen los 30 s; un error borra solo su entrada", async () => {
  let now = 0;
  let reads = 0;
  const pending = [];
  const getDashboard = createGetDashboard({
    readShipmentsForDay: () => {
      reads++;
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    nowParts: () => ({ dateKey: DAY }),
    env: {},
    clock: () => now,
  });
  const first = getDashboard({ query: {} }, fakeRes());
  now = 45000;
  const second = getDashboard({ query: {} }, fakeRes());
  assert.equal(reads, 1); // sigue en curso: no se lanza otra lectura
  pending[0].resolve([shipment()]);
  await Promise.all([first, second]);
  now = 80000;
  const third = getDashboard({ query: {} }, fakeRes()); // venció: nueva lectura
  assert.equal(reads, 2);
  const original = console.error;
  console.error = () => {};
  pending[1].reject(new Error("caída"));
  try {
    await third;
  } finally {
    console.error = original;
  }
  const fourth = getDashboard({ query: {} }, fakeRes());
  assert.equal(reads, 3); // el error no quedó guardado: se vuelve a leer
  pending[2].resolve([shipment()]);
  await fourth;
});

test("logic: choferes sin cuenta en Lynx con usuarios parecidos no se mezclan", () => {
  const data = buildDashboard(
    [
      shipment({ key: "a", driverUsername: "juan.perez", driverName: "juan.perez", driverKey: null }),
      shipment({ key: "b", driverUsername: "juan_perez", driverName: "juan_perez", driverKey: null }),
      shipment({ key: "c", driverUsername: "Juan.Perez ", driverName: "Juan.Perez", driverKey: null }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const byId = Object.fromEntries(data.drivers.map((d) => [d.id, d.shipments.length]));
  assert.deepEqual(byId, { "juan.perez": 2, juan_perez: 1 });
});

test("logic: el estado del chofer sigue una sola regla (ausencia no es incidencia; rechazo sí)", () => {
  const as = (driverUsername, overrides) => shipment({ driverUsername, driverName: driverUsername, ...overrides });
  const data = buildDashboard(
    [
      as("ausente", { key: "a", status: "Nadie", stateDate: "09/10/2026 12:00" }),
      as("rechazo", { key: "r", status: "Rechazado por el comprador", stateDate: "09/10/2026 12:00" }),
      as("raro", { key: "x", status: "Estado nuevo", stateDate: "09/10/2026 12:00" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const state = Object.fromEntries(data.drivers.map((d) => [d.id, d.state]));
  assert.deepEqual(state, { ausente: "finished", rechazo: "incident", raro: "review" });
});

test("logic: chofer y zona separan lo de hoy (counts) de lo arrastrado (carried)", () => {
  const data = buildDashboard(
    [
      shipment({ key: "hoy", status: "Entregado", operationalDate: "09/10/2026 09:00", stateDate: "09/10/2026 12:00" }),
      shipment({ key: "ayer", status: "En camino", operationalDate: "08/10/2026 09:00", stateDate: "08/10/2026 12:00" }),
    ],
    { date: DAY, today: DAY, source: SOURCE },
  );
  const [driver] = data.drivers;
  assert.equal(driver.shipments.length, 2);
  assert.equal(driver.counts.total, 1);
  assert.equal(driver.counts.delivered, 1);
  assert.equal(driver.carried.total, 1);
  assert.equal(driver.carried.inTransit, 1);
  assert.equal(driver.progress, 100);
  assert.equal(driver.state, "finished");
  const zone = data.zones.find((z) => z.drivers.some((d) => d.id === driver.id));
  assert.equal(zone.counts.total, 1);
  assert.equal(zone.carried.inTransit, 1);
  assert.deepEqual(zone.drivers[0].carried, driver.carried);
  // El resumen de la operación sigue sumando todo.
  assert.equal(data.summary.total, 2);
  assert.equal(data.summary.activeDrivers, 1);
});

test("geo: una zona deducida por el chofer no es evidencia de geolocalización fallida", () => {
  const reparto = [
    ["-34.760", "-58.400"],
    ["-34.765", "-58.405"],
    ["-34.755", "-58.395"],
    ["-34.762", "-58.410"],
    ["-34.758", "-58.398"],
  ].map(([latitud, longitud], i) =>
    toTowerShipment(
      legacyRow({ lightdata_id: 5000 + i, cadete: "marcelom", localidad: "Lomas de Zamora", cp: "1832", latitud, longitud }),
    ),
  );
  // Sin localidad ni CP: su zona (SUR) sale del chofer, no de la dirección.
  const sinDireccion = toTowerShipment(
    legacyRow({ lightdata_id: 5999, cadete: "marcelom", localidad: "", cp: "", provincia: "", latitud: "-34.6084", longitud: "-58.3721" }),
  );
  const microcentro = [
    ["-34.6037", "-58.3816"],
    ["-34.6050", "-58.3790"],
    ["-34.6100", "-58.3740"],
    ["-34.6070", "-58.3770"],
  ].map(([latitud, longitud], i) =>
    toTowerShipment(
      legacyRow({ lightdata_id: 6000 + i, cadete: "otro", localidad: "San Nicolas", cp: "1035", latitud, longitud }),
    ),
  );
  const data = buildDashboard([...reparto, sinDireccion, ...microcentro], { date: DAY, today: DAY, source: SOURCE });
  const alerta = data.geoAlerts.items.find((i) => i.shipment.id === "ld:7:5999");
  assert.equal(alerta.shipment.zoneFromDriver, true);
  assert.equal(alerta.severity, "light");
});

test("geo: con miles de envíos responde en tiempo lineal", () => {
  const rows = [];
  for (let d = 0; d < 60; d++)
    for (let i = 0; i < 200; i++) {
      const lat = -34.4 - (d % 10) * 0.05 - (i % 20) * 0.002;
      const lon = -58.3 - Math.floor(d / 10) * 0.05 - Math.floor(i / 20) * 0.002;
      rows.push(
        toTowerShipment(
          legacyRow({ lightdata_id: 100000 + d * 1000 + i, cadete: `chofer${d}`, latitud: String(lat), longitud: String(lon) }),
        ),
      );
    }
  // Un envío lejano por chofer: candidatos a alerta en todos.
  for (let d = 0; d < 60; d++)
    rows.push(
      toTowerShipment(legacyRow({ lightdata_id: 900000 + d, cadete: `chofer${d}`, latitud: "-35.2", longitud: "-58.9" })),
    );
  const started = process.hrtime.bigint();
  buildDashboard(rows, { date: DAY, today: DAY, source: SOURCE });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 1500, `${Math.round(ms)} ms`);
});

test("source: una cuenta de depósito es depósito aunque esté vinculada a un chofer", () => {
  const directory = new Map([["larrazabaldeposito", { driverId: 9, name: "Depósito Larrazábal" }]]);
  assert.equal(toTowerShipment(legacyRow({ cadete: "larrazabaldeposito" }), directory).depotAssigned, true);
});

test("source: el prefiltro acepta los mismos separadores que normalizeText", () => {
  const re = new RegExp(ACTIVE_STATUS_PATTERN, "i");
  for (const s of [
    "En-camino",
    "En  camino",
    "Reprogramado por Mercado-Libre",
    "REPROGRAMADO__POR__EL__COMPRADOR",
    "En tránsito",
  ])
    assert.ok(re.test(s), s);
  assert.ok(new RegExp(WAITING_STATUS_PATTERN, "i").test("En-espera"));
});

test("source: la ventana de arrastre sigue a LIGHTDATA_POLLER_DAYS_BACK, como el poller", () => {
  const { pollerDaysBack } = require("../legacy/controlTower/controlTower.source");
  assert.equal(pollerDaysBack({ LIGHTDATA_POLLER_DAYS_BACK: "7" }), 7);
  assert.equal(pollerDaysBack({}), 14);
  assert.equal(pollerDaysBack({ LIGHTDATA_POLLER_DAYS_BACK: "abc" }), 14);
});

test("source: la lectura va en una transacción de solo lectura con tope de tiempo y libera la conexión", async () => {
  const sqls = [];
  let released = 0;
  const query = async (sql) => {
    sqls.push(sql.trim().split("\n")[0]);
    return { rows: [] };
  };
  const db = { query, connect: async () => ({ query, release: () => released++ }) };
  await readShipmentsForDay(DAY, { db });
  assert.equal(sqls[0], "BEGIN READ ONLY");
  assert.match(sqls[1], /^SET LOCAL statement_timeout = \d+$/);
  assert.equal(sqls[3], "COMMIT");
  assert.equal(released, 1);
});

test("source: una lectura cancelada por tiempo responde 503 y no deja la conexión tomada", async () => {
  let released = 0;
  const sqls = [];
  const query = async (sql) => {
    sqls.push(sql.trim());
    if (/FROM legacy\.envios/.test(sql)) throw Object.assign(new Error("canceling statement"), { code: "57014" });
    return { rows: [] };
  };
  const db = { query, connect: async () => ({ query, release: () => released++ }) };
  await assert.rejects(readShipmentsForDay(DAY, { db }), (err) => err.status === 503);
  assert.ok(sqls.includes("ROLLBACK"));
  assert.equal(released, 1);
});

// --- Días pasados: estado al cierre del día según el historial del poller.

function historyDb({ available = true, shipments = [], history = [] } = {}) {
  const sqls = [];
  const db = fakePool(async (sql) => {
    sqls.push(sql);
    if (/to_regclass/.test(sql)) return { rows: [{ available }] };
    if (/FROM legacy\.envios_estado_historial/.test(sql) && !/FROM legacy\.envios\n/.test(sql)) return { rows: history };
    if (/FROM legacy\.envios/.test(sql)) return { rows: shipments };
    return { rows: [] };
  });
  return { db, sqls };
}

test("source: un día pasado toma el estado al cierre de ese día y suma lo que se movió ese día", async () => {
  const { db, sqls } = historyDb({
    shipments: [
      // Hoy figura entregado el 10/10; el 09/10 a la noche seguía en camino.
      legacyRow({ lightdata_id: 1, estado: "Entregado", fecha_estado: "10/10/2026 11:00", subestado_ml: "x" }),
      legacyRow({ lightdata_id: 2, estado: "Entregado", fecha_estado: "09/10/2026 15:00" }),
    ],
    history: [
      { lightdata_id: 1, estado: "En camino", estado_ml: null, fecha_estado: "09/10/2026 09:00" },
      { lightdata_id: 1, estado: "Nadie", estado_ml: null, fecha_estado: "09/10/2026 18:30" },
      { lightdata_id: 1, estado: "Entregado", estado_ml: null, fecha_estado: "10/10/2026 11:00" },
    ],
  });
  const result = await readShipmentsForDay(DAY, { includeHistory: true, db });
  const main = sqls.find((sql) => /FROM legacy\.envios\n/.test(sql));
  assert.match(main, /lightdata_id IN \(\s*SELECT lightdata_id FROM legacy\.envios_estado_historial/);
  const [first, second] = result;
  assert.equal(first.status, "Nadie");
  assert.equal(first.stateDate, "09/10/2026 18:30");
  assert.equal(first.mlSubstatus, "");
  assert.equal(first.stateFromHistory, true);
  // Sin historial: queda el estado actual.
  assert.equal(second.status, "Entregado");
  assert.equal(second.stateFromHistory, false);
  const data = buildDashboard(result, { date: DAY, today: "2026-10-10", source: SOURCE });
  assert.equal(data.quality.stateFromHistory, 1);
  assert.equal(data.quality.shipmentsRead, 2);
  assert.equal(data.summary.incident, 1);
});

test("source: sin la tabla de historial, un día pasado usa el estado actual sin fallar", async () => {
  const { db, sqls } = historyDb({ available: false, shipments: [legacyRow({ lightdata_id: 1 })] });
  const [only] = await readShipmentsForDay(DAY, { includeHistory: true, db });
  assert.equal(only.stateFromHistory, false);
  assert.ok(!sqls.some((sql) => /envios_estado_historial/.test(sql) && !/to_regclass/.test(sql)));
});

test("source: hoy no consulta el historial", async () => {
  const { db, sqls } = historyDb({ shipments: [legacyRow()] });
  await readShipmentsForDay(DAY, { includeCarryover: true, db });
  assert.ok(!sqls.some((sql) => /envios_estado_historial/.test(sql)));
});

test("controller: un día pasado pide el historial y hoy pide el arrastre", async () => {
  const calls = [];
  const getDashboard = createGetDashboard({
    readShipmentsForDay: async (date, options) => {
      calls.push({ date, ...options });
      return [];
    },
    nowParts: () => ({ dateKey: "2026-10-10" }),
    env: {},
  });
  await getDashboard({ query: { date: "2026-10-10" } }, fakeRes());
  await getDashboard({ query: { date: "2026-10-09" } }, fakeRes());
  assert.deepEqual(calls, [
    { date: "2026-10-10", includeCarryover: true, includeHistory: false },
    { date: "2026-10-09", includeCarryover: false, includeHistory: true },
  ]);
});
