// Aviso al arrancar si el proceso o la sesión de Postgres no están en hora de
// Buenos Aires (O8). La zona del proceso se inyecta; la de la base, con una
// base falsa y, si hay TEST_PG_HOST, con una sesión real en UTC y en Buenos
// Aires.
const test = require("node:test");
const assert = require("node:assert/strict");
const { checkTimezone, sameAsArgentina } = require("../utils/timezoneCheck");

function capture() {
  const warnings = [];
  return { warnings, log: { warn: (...args) => warnings.push(args.join(" ")) } };
}

test("zona del proceso: avisa en UTC, no en Buenos Aires ni en sus alias", async () => {
  for (const zone of ["America/Argentina/Buenos_Aires", "America/Buenos_Aires", "Etc/GMT+3"]) {
    const { warnings, log } = capture();
    const r = await checkTimezone({ zone, log });
    assert.equal(r.process.ok, true, zone);
    assert.deepEqual(warnings, [], zone);
  }
  for (const zone of ["UTC", "America/New_York", "zona/inexistente"]) {
    const { warnings, log } = capture();
    const r = await checkTimezone({ zone, log });
    assert.equal(r.process.ok, false, zone);
    assert.equal(warnings.length, 1, zone);
    assert.match(warnings[0], new RegExp(`corre en ${zone}.*TZ=America/Argentina/Buenos_Aires`));
  }
});

test("sameAsArgentina: una zona con horario de verano distinto no vale aunque hoy coincida", () => {
  assert.equal(sameAsArgentina("America/Sao_Paulo"), true); // sin horario de verano desde 2019
  assert.equal(sameAsArgentina("America/Santiago"), false);
});

test("zona de la base: avisa si la sesión no da la hora de Buenos Aires; un error no corta el arranque", async () => {
  const fakeDb = (row) => ({ query: async () => ({ rows: [row] }) });
  {
    const { warnings, log } = capture();
    const r = await checkTimezone({ db: fakeDb({ zone: "UTC", argentina: false }), zone: "America/Argentina/Buenos_Aires", log });
    assert.deepEqual(r.database, { zone: "UTC", ok: false });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /TimeZone=UTC/);
  }
  {
    const { warnings, log } = capture();
    const r = await checkTimezone({ db: fakeDb({ zone: "America/Argentina/Buenos_Aires", argentina: true }), zone: "America/Argentina/Buenos_Aires", log });
    assert.deepEqual(r.database, { zone: "America/Argentina/Buenos_Aires", ok: true });
    assert.deepEqual(warnings, []);
  }
  {
    const { warnings, log } = capture();
    const r = await checkTimezone({ db: { query: async () => { throw new Error("sin conexión"); } }, zone: "America/Argentina/Buenos_Aires", log });
    assert.equal(r.database, null);
    assert.match(warnings[0], /No se pudo leer la zona de la base/);
  }
});

const HAS_DB = !!process.env.TEST_PG_HOST;
test("zona de la base, con Postgres: la consulta distingue UTC de Buenos Aires", { skip: HAS_DB ? false : "sin TEST_PG_HOST" }, async () => {
  const { Client } = require("pg");
  const client = new Client({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432),
  });
  await client.connect();
  try {
    const zone = "America/Argentina/Buenos_Aires";
    await client.query("SET TimeZone = 'UTC'");
    assert.equal((await checkTimezone({ db: client, zone, log: capture().log })).database.ok, false);
    await client.query("SET TimeZone = 'America/Buenos_Aires'");
    assert.equal((await checkTimezone({ db: client, zone, log: capture().log })).database.ok, true);
  } finally {
    await client.end();
  }
});
