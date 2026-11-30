// Zonas de CP contra un Postgres REAL (el del ambiente de prueba, con la
// migración aplicada). Cada prueba corre dentro de una transacción que se
// deshace al final: la base queda como estaba.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

const zones = require("../current/zones/zoneService");
const shelves = require("../current/warehouse/shelfService");

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
  } finally {
    try { await client.query("ROLLBACK"); } catch {}
    client.release();
  }
}

// CP de prueba: los 99xx no son de AMBA. Se agregan al catálogo y se
// desmapean de cualquier estantería real (todo dentro de la transacción).
const CPS = ["9901", "9902", "9903", "9904", "9905", "9906"];
let seq = 0;
const uniq = () => `${Date.now().toString(36).slice(-4)}${(seq++).toString(36)}`.toUpperCase();

async function prepare(db) {
  for (const c of CPS) await db.query(`INSERT INTO public.postal_codes (code) VALUES ($1) ON CONFLICT DO NOTHING`, [c]);
  await db.query(`DELETE FROM public.warehouse_shelf_postal_codes WHERE postal_code = ANY($1::char(4)[])`, [CPS]);
  const wid = await shelves.defaultWarehouseId(db);
  const A = await shelves.createShelf(db, { warehouse_id: wid, code: `ZA${uniq()}`, name: "Zona test A" });
  const B = await shelves.createShelf(db, { warehouse_id: wid, code: `ZB${uniq()}`, name: "Zona test B" });
  const T = (await db.query(`INSERT INTO public.tariffs (name, type) VALUES ($1, 'STORE') RETURNING id::int AS id`, [`Tarifa zonas ${uniq()}`])).rows[0].id;
  return { wid, A, B, T };
}

const shelfRows = async (db, shelfId) =>
  (await db.query(`SELECT trim(postal_code) AS cp, zone_id::int AS zone_id FROM public.warehouse_shelf_postal_codes WHERE shelf_id = $1 ORDER BY postal_code`, [shelfId])).rows;
const tariffRows = async (db, tariffId) =>
  (await db.query(`SELECT trim(postal_code) AS cp, tier, zone_id::int AS zone_id FROM public.tariff_postal_codes WHERE tariff_id = $1 ORDER BY postal_code`, [tariffId])).rows;

test("zonas: alta con rangos contra el catálogo, nombre único sin importar mayúsculas, CP desconocidos", { skip }, () =>
  tx(async (db) => {
    await prepare(db);
    const name = `Zona prueba ${uniq()}`;
    const r = await zones.createZone(db, { name, codes: "9901-9903, 9906" });
    assert.deepEqual(r.zone.codes, ["9901", "9902", "9903", "9906"]);
    await assert.rejects(() => zones.createZone(db, { name: name.toUpperCase(), codes: "" }), /ya existe/);
    await assert.rejects(() => zones.createZone(db, { name: "  ", codes: "" }), /necesita un nombre/);
    await assert.rejects(() => zones.createZone(db, { name: `Otra ${uniq()}`, codes: "9909 xx" }), /No se pudieron leer/);
    await assert.rejects(() => zones.createZone(db, { name: `Otra ${uniq()}`, codes: "9998" }), (e) => e.statusCode === 409 && e.unknown?.includes("9998"));
    const ok = await zones.createZone(db, { name: `Otra ${uniq()}`, codes: "9998", add_missing: true });
    assert.deepEqual(ok.zone.codes, ["9998"]);
    const list = await zones.listZones(db);
    assert.equal(list.find((z) => z.id === r.zone.id).codes_count, 4);
  })
);

test("estantería: vincular adopta lo cargado a mano, mueve de otra estantería y agrega; editar la zona sincroniza; desvincular saca", { skip }, () =>
  tx(async (db) => {
    const f = await prepare(db);
    await shelves.replacePostalCodes(db, f.A.id, "9901 9905");
    await shelves.replacePostalCodes(db, f.B.id, "9902");
    const Z = (await zones.createZone(db, { name: `Norte ${uniq()}`, codes: "9901-9903" })).zone;

    const r = await zones.setShelfZones(db, f.A.id, [Z.id]);
    assert.deepEqual(r.adopted, ["9901"]);
    assert.deepEqual(r.moved, [{ postal_code: "9902", from: f.B.code }]);
    assert.deepEqual(r.added, ["9902", "9903"]);
    assert.deepEqual(await shelfRows(db, f.A.id), [
      { cp: "9901", zone_id: Z.id }, { cp: "9902", zone_id: Z.id }, { cp: "9903", zone_id: Z.id }, { cp: "9905", zone_id: null },
    ]);
    assert.deepEqual(await shelfRows(db, f.B.id), []);
    assert.equal((await shelves.shelfForPostalCode(db, f.wid, "9903")).id, f.A.id, "el sorteo ve los CP de la zona");

    // a mano: lo de la zona en esta estantería se ignora; en otra estantería se rechaza
    const m = await shelves.replacePostalCodes(db, f.A.id, "9901 9905 9906");
    assert.deepEqual(m.from_zone, ["9901"]);
    assert.deepEqual(m.codes, ["9905", "9906"]);
    await assert.rejects(() => shelves.replacePostalCodes(db, f.B.id, "9903"), /los maneja una zona/);

    // editar la zona actualiza la estantería
    const u = await zones.updateZone(db, Z.id, { codes: "9901 9904" });
    const s = u.synced.find((x) => x.kind === "shelf" && x.id === f.A.id);
    assert.deepEqual(s.added, ["9904"]);
    assert.deepEqual(s.removed, ["9902", "9903"]);
    assert.deepEqual((await shelfRows(db, f.A.id)).map((x) => x.cp), ["9901", "9904", "9905", "9906"]);

    // una zona en uso no se borra
    await assert.rejects(() => zones.deleteZone(db, Z.id), /está vinculada/);

    // otra zona con 9904 en otra estantería del mismo depósito: choque
    const Y = (await zones.createZone(db, { name: `Vicente ${uniq()}`, codes: "9904" })).zone;
    await assert.rejects(() => zones.setShelfZones(db, f.B.id, [Y.id]), (e) => e.statusCode === 409 && e.conflicts?.[0]?.postal_code === "9904");

    // desvincular saca los CP de la zona y deja los cargados a mano
    const d = await zones.setShelfZones(db, f.A.id, []);
    assert.deepEqual(d.removed, ["9901", "9904"]);
    assert.deepEqual(await shelfRows(db, f.A.id), [{ cp: "9905", zone_id: null }, { cp: "9906", zone_id: null }]);
    assert.deepEqual(await zones.deleteZone(db, Z.id), { deleted: Z.name });
  })
);

test("«Sin clasificar» no acepta zonas", { skip }, () =>
  tx(async (db) => {
    const f = await prepare(db);
    const sin = await shelves.unclassifiedShelf(db, f.wid);
    const Z = (await zones.createZone(db, { name: `Z ${uniq()}`, codes: "9901" })).zone;
    await assert.rejects(() => zones.setShelfZones(db, sin.id, [Z.id]), /no lleva mapa/);
  })
);

test("tarifa: la zona entra con su tier, adopta lo manual (aunque cambie de tier), no mezcla tiers y sigue a la zona", { skip }, () =>
  tx(async (db) => {
    const f = await prepare(db);
    await db.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1, '9901', 'CABA'), ($1, '9906', 'GBA1')`, [f.T]);
    const Z = (await zones.createZone(db, { name: `Oeste ${uniq()}`, codes: "9901-9903" })).zone;

    const r = await zones.setTariffZones(db, f.T, [{ zone_id: Z.id, tier: "gba2" }]);
    assert.deepEqual(r.adopted, ["9901"]);
    assert.deepEqual(r.retiered, [{ postal_code: "9901", from: "CABA", to: "GBA2" }]);
    assert.deepEqual(r.added, ["9902", "9903"]);
    assert.deepEqual(await tariffRows(db, f.T), [
      { cp: "9901", tier: "GBA2", zone_id: Z.id }, { cp: "9902", tier: "GBA2", zone_id: Z.id },
      { cp: "9903", tier: "GBA2", zone_id: Z.id }, { cp: "9906", tier: "GBA1", zone_id: null },
    ]);
    assert.deepEqual((await zones.zoneOwnedInTariff(db, f.T, ["9902", "9906"])).map((o) => o.postal_code), ["9902"], "la carga a mano no puede tocar 9902");

    // otra zona que pone 9903 en otro tier: choque
    const Y = (await zones.createZone(db, { name: `Sur ${uniq()}`, codes: "9903 9904" })).zone;
    await assert.rejects(
      () => zones.setTariffZones(db, f.T, [{ zone_id: Z.id, tier: "GBA2" }, { zone_id: Y.id, tier: "GBA3" }]),
      (e) => e.statusCode === 409 && /dos tiers/.test(e.message)
    );
    // mismo tier: se suman sin problema
    await zones.setTariffZones(db, f.T, [{ zone_id: Z.id, tier: "GBA2" }, { zone_id: Y.id, tier: "GBA2" }]);
    assert.deepEqual((await tariffRows(db, f.T)).map((x) => x.cp), ["9901", "9902", "9903", "9904", "9906"]);

    // editar Z: la tarifa sigue a la zona (9903 queda porque también está en Y)
    await zones.updateZone(db, Z.id, { codes: "9901" });
    assert.deepEqual((await tariffRows(db, f.T)).map((x) => x.cp), ["9901", "9903", "9904", "9906"]);

    await assert.rejects(() => zones.setTariffZones(db, f.T, [{ zone_id: Z.id, tier: "GBA9" }]), /tier inválido/);
    await assert.rejects(() => zones.setTariffZones(db, f.T, [{ zone_id: Z.id, tier: "CABA" }, { zone_id: Z.id, tier: "GBA1" }]), /repetida/);
    const d = await zones.setTariffZones(db, f.T, []);
    assert.deepEqual(d.removed, ["9901", "9903", "9904"]);
    assert.deepEqual(await tariffRows(db, f.T), [{ cp: "9906", tier: "GBA1", zone_id: null }]);
  })
);
