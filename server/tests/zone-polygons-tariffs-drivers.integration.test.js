// Polígonos en tarifas y choferes contra un Postgres REAL (fases 3 y 4): la
// configuración, el precio del alta / la cotización con coordenadas, el
// rechazo de polígonos de tiers distintos que se pisan en una tarifa, y el
// chofer sugerido / los borradores de reparto. Cada prueba corre en una
// transacción que se deshace al final.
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
const settings = require("../current/zones/settingsService");
const driverLinks = require("../current/zones/driverLinks");
const shelves = require("../current/warehouse/shelfService");
const routes = require("../current/routes/routeService");
const sugg = require("../current/routes/driverSuggestion");
const { resolvePrice } = require("../current/tariff");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

async function rejectsHere(db, fn, check) {
  await db.query("SAVEPOINT rechazo");
  await assert.rejects(fn, check);
  await db.query("ROLLBACK TO SAVEPOINT rechazo");
}

let seq = 0;
const uniq = () => `${Date.now().toString(36).slice(-4)}${(seq++).toString(36)}`.toUpperCase();
const rect = (lat0, lng0, lat1, lng1) => [[lat0, lng0], [lat0, lng1], [lat1, lng1], [lat1, lng0]];

const OESTE = rect(-41.15, -71.35, -41.10, -71.30);
const ESTE = rect(-41.15, -71.30, -41.10, -71.25);
const EN_OESTE = { lat: -41.12, lng: -71.32 };
const EN_ESTE = { lat: -41.12, lng: -71.27 };
const AFUERA = { lat: -41.50, lng: -71.32 };
const CP = "9971";

async function base(db) {
  await db.query(`INSERT INTO public.postal_codes (code) VALUES ($1) ON CONFLICT DO NOTHING`, [CP]);
  await db.query(`DELETE FROM public.zone_polygons`);
  await db.query(`DELETE FROM public.zone_polygon_settings`);
}

async function tariff(db) {
  const { rows } = await db.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3) VALUES ($1, 'STORE', 1000, 2000, 3000, 4000) RETURNING id::int AS id`,
    [`T ${uniq()}`]
  );
  await db.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1, $2, 'CABA')`, [rows[0].id, CP]);
  return rows[0].id;
}

async function driver(db, name) {
  const u = await db.query(
    `INSERT INTO public.users (username, first_name, email, password, rol) VALUES ($1, $2, $3, 'x', 'DRIVER') RETURNING id`,
    [`drv${uniq()}`.toLowerCase(), name, `drv${uniq()}@prueba.test`.toLowerCase()]
  );
  const d = await db.query(`INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id::int AS id`, [u.rows[0].id]);
  return d.rows[0].id;
}

async function deliveryAt(db, { point = null, shelfId, cp = CP, direccion = `Calle ${uniq()} 1` }) {
  const { rows } = await db.query(
    `INSERT INTO public.deliveries (method, origen, nombre_fantasia, nombre_destinatario, direccion, codigo_postal, postal_code_norm, tipo_envio,
                                    delivery_latitude, delivery_longitude)
     VALUES ('external','tienda','Tienda Prueba','Destinatario', $1, $2, $3, 'otro', $4, $5) RETURNING id::int AS id`,
    [direccion, cp, cp, point?.lat ?? null, point?.lng ?? null]
  );
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, updated_by, fecha_wynflex, ops_status, geo_status, shelf_id, shelved_at)
     VALUES ($1,'test',NOW(),'SHELVED','resolved',$2, NOW())`,
    [rows[0].id, shelfId]
  );
  return rows[0].id;
}

test("configuración: arranca como antes, cambia solo lo que viene y valida", { skip }, () =>
  tx(async (db) => {
    await base(db);
    const initial = await settings.getSettings(db);
    for (const [k, v] of Object.entries(settings.DEFAULTS)) assert.equal(initial[k], v, k);
    const s = await settings.updateSettings(db, { store_tariffs: true, intake_pricing: "polygon" }, { actor: "test" });
    assert.equal(s.store_tariffs, true);
    assert.equal(s.intake_pricing, "polygon");
    assert.equal(s.settlement_pricing, "postal_code");
    assert.equal(s.updated_by, "test");
    const again = await settings.updateSettings(db, { driver_mode: "suggest" });
    assert.equal(again.intake_pricing, "polygon", "lo que no vino queda como estaba");
    await rejectsHere(db, () => settings.updateSettings(db, { driver_mode: "auto" }), (e) => e instanceof settings.SettingsError && /driver_mode inválido/.test(e.message));
    await rejectsHere(db, () => settings.updateSettings(db, { store_tariffs: "si" }), /true o false/);
  })
);

test("alta y cotización: con la configuración apagada decide el CP; prendida, el polígono solo si no abarata ni da cobertura", { skip }, () =>
  tx(async (db) => {
    await base(db);
    const t = await tariff(db);
    const O = (await zones.createZone(db, { name: `Oeste ${uniq()}`, polygons: [OESTE] })).zone;
    const E = (await zones.createZone(db, { name: `Este ${uniq()}`, polygons: [ESTE] })).zone;
    await zones.setTariffZones(db, t, [{ zone_id: O.id, tier: "GBA2" }, { zone_id: E.id, tier: "GBA3" }]);

    const off = await resolvePrice(db, t, CP, EN_OESTE);
    assert.deepEqual(off, { covered: true, postal_code: CP, tier: "CABA", price: 1000, currency: "ARS" });

    await settings.updateSettings(db, { store_tariffs: true, intake_pricing: "polygon" });
    const oeste = await resolvePrice(db, t, CP, EN_OESTE);
    assert.equal(oeste.tier, "GBA2");
    assert.equal(oeste.price, 3000);
    assert.equal(oeste.matched_by, "polygon");
    assert.equal(oeste.zone.id, O.id);
    assert.equal((await resolvePrice(db, t, CP, { lat: String(EN_ESTE.lat), lng: String(EN_ESTE.lng) })).tier, "GBA3");
    assert.equal((await resolvePrice(db, t, CP, AFUERA)).tier, "CABA", "afuera decide el CP");
    assert.equal((await resolvePrice(db, t, CP)).tier, "CABA", "sin coordenadas, como siempre");
    assert.equal((await resolvePrice(db, t, CP, { lat: 0, lng: 0 })).tier, "CABA");
    assert.equal((await resolvePrice(db, t, CP, { lat: "-34,6", lng: "" })).tier, "CABA", "coordenadas basura = sin coordenadas");
    // Las coordenadas las manda la tienda: un polígono nunca da cobertura...
    const sinCp = await resolvePrice(db, t, "9999", EN_OESTE);
    assert.equal(sinCp.covered, false, "el polígono no cubre un CP que la tarifa no tiene");
    assert.equal((await resolvePrice(db, t, "9999")).covered, false);
    // ...ni abarata: con el CP en GBA3 (4000), caer en Oeste (GBA2, 3000) no baja el precio.
    await db.query(`UPDATE public.tariff_postal_codes SET tier = 'GBA3' WHERE tariff_id = $1 AND postal_code = $2`, [t, CP]);
    const caro = await resolvePrice(db, t, CP, EN_OESTE);
    assert.deepEqual([caro.tier, caro.price, caro.matched_by], ["GBA3", 4000, undefined], "coordenadas falsas no le convienen a nadie");
    assert.equal((await resolvePrice(db, t, CP, EN_ESTE)).matched_by, "polygon", "mismo precio: decide el polígono");
    await db.query(`UPDATE public.tariff_postal_codes SET tier = 'CABA' WHERE tariff_id = $1 AND postal_code = $2`, [t, CP]);

    // solo para la liquidación: el alta sigue por CP
    await settings.updateSettings(db, { intake_pricing: "postal_code", settlement_pricing: "polygon" });
    assert.equal((await resolvePrice(db, t, CP, EN_OESTE)).tier, "CABA");
  })
);

test("tarifa: polígonos de tiers distintos no se pisan; del mismo tier, sí", { skip }, () =>
  tx(async (db) => {
    await base(db);
    const t = await tariff(db);
    const O = (await zones.createZone(db, { name: `Oeste ${uniq()}`, polygons: [OESTE] })).zone;
    const E = (await zones.createZone(db, { name: `Este ${uniq()}`, polygons: [ESTE] })).zone;
    await zones.setTariffZones(db, t, [{ zone_id: O.id, tier: "GBA2" }, { zone_id: E.id, tier: "GBA3" }]);
    assert.deepEqual((await zones.tariffZones(db, t)).map((z) => z.polygons_count), [1, 1]);

    const grande = rect(-41.15, -71.33, -41.10, -71.25);
    await rejectsHere(
      db,
      () => zones.updateZone(db, E.id, { polygons: [grande] }),
      (e) => e.statusCode === 409 && e.overlaps?.length === 1 && /cada punto tiene un solo tier/.test(e.message)
    );
    const Pisa = (await zones.createZone(db, { name: `Pisa ${uniq()}`, polygons: [grande] })).zone;
    await rejectsHere(
      db,
      () => zones.setTariffZones(db, t, [{ zone_id: O.id, tier: "GBA2" }, { zone_id: Pisa.id, tier: "GBA1" }]),
      (e) => e.statusCode === 409 && /tiers distintos/.test(e.message)
    );
    // mismo tier: da igual
    await zones.setTariffZones(db, t, [{ zone_id: O.id, tier: "GBA2" }, { zone_id: Pisa.id, tier: "GBA2" }]);
    // otra tarifa con tiers distintos sobre los mismos polígonos: es otra tarifa
    const t2 = await tariff(db);
    await zones.setTariffZones(db, t2, [{ zone_id: E.id, tier: "CABA" }, { zone_id: O.id, tier: "GBA1" }]);
  })
);

test("chofer sugerido: por zona (polígono o CP), por estantería y las combinaciones; apagado no sugiere", { skip }, () =>
  tx(async (db) => {
    await base(db);
    const wid = await shelves.defaultWarehouseId(db);
    const S = await shelves.createShelf(db, { warehouse_id: wid, code: `CH${uniq()}`, name: "Choferes" });
    const ana = await driver(db, "Ana");
    const beto = await driver(db, "Beto");
    const caro = await driver(db, "Caro");
    const O = (await zones.createZone(db, { name: `Oeste ${uniq()}`, polygons: [OESTE], driver_ids: [ana] })).zone;
    const PorCp = (await zones.createZone(db, { name: `PorCP ${uniq()}`, codes: CP, driver_ids: [beto] })).zone;
    assert.deepEqual(O.drivers.map((d) => d.driver_id), [ana]);
    assert.equal((await zones.listZones(db)).find((z) => z.id === O.id).drivers_count, 1);
    await driverLinks.setShelfDrivers(db, S.id, [caro]);
    await rejectsHere(db, () => driverLinks.setZoneDrivers(db, O.id, [ana, ana]), /repetido/);
    await rejectsHere(db, () => driverLinks.setZoneDrivers(db, O.id, [987654321]), (e) => e.statusCode === 404);

    const d1 = await deliveryAt(db, { point: EN_OESTE, shelfId: S.id });   // polígono Oeste → Ana (el CP no cuenta)
    const d2 = await deliveryAt(db, { point: EN_OESTE, shelfId: S.id });
    const d3 = await deliveryAt(db, { point: null, shelfId: S.id });       // sin punto → zona por CP → Beto
    const route = await routes.createRoute(db, {
      type: "DELIVERY", scheduled_date: "2026-10-14", created_by: "test",
      stops: [{ type: "DELIVERY", delivery_ids: [d1, d2] }, { type: "DELIVERY", delivery_ids: [d3] }],
    });

    const off = await sugg.suggestForRoute(db, route.id);
    assert.equal(off.mode, "off");
    assert.deepEqual(off.drivers, []);

    await settings.updateSettings(db, { driver_mode: "suggest" });
    const byZone = await sugg.suggestForRoute(db, route.id);
    assert.equal(byZone.total, 3);
    assert.deepEqual(byZone.drivers.map((d) => [d.driver_id, d.count]), [[ana, 2], [beto, 1]]);
    assert.match(byZone.drivers[0].via[0], /^zona Oeste/);

    await settings.updateSettings(db, { driver_link: "shelf" });
    assert.deepEqual((await sugg.suggestForRoute(db, route.id)).drivers.map((d) => [d.driver_id, d.count]), [[caro, 3]]);

    // zona primero: la zona manda si tiene choferes; si no, la estantería
    await driverLinks.setZoneDrivers(db, PorCp.id, []);
    await settings.updateSettings(db, { driver_link: "zone_first" });
    const zf = await sugg.suggestForRoute(db, route.id);
    assert.deepEqual(zf.drivers.map((d) => [d.driver_id, d.count]), [[ana, 2], [caro, 1]]);
    assert.equal(zf.without_driver, 0);
    await settings.updateSettings(db, { driver_link: "shelf_first" });
    assert.deepEqual((await sugg.suggestForRoute(db, route.id)).drivers.map((d) => d.driver_id), [caro]);

    await settings.updateSettings(db, { driver_link: "zone" });
    assert.equal((await sugg.suggestForRoute(db, route.id)).without_driver, 1);
  })
);

test("borradores: un reparto PLANNED por chofer, sin asignar; solo con el modo prendido; repetir no duplica", { skip }, () =>
  tx(async (db) => {
    await base(db);
    const wid = await shelves.defaultWarehouseId(db);
    // que lo que ya hay en la base no entre a la prueba
    await db.query(`DELETE FROM public.zone_drivers`);
    await db.query(`DELETE FROM public.warehouse_shelf_drivers`);
    const S = await shelves.createShelf(db, { warehouse_id: wid, code: `BR${uniq()}`, name: "Borradores" });
    const ana = await driver(db, "Ana");
    const beto = await driver(db, "Beto");
    await zones.createZone(db, { name: `Oeste ${uniq()}`, polygons: [OESTE], driver_ids: [ana] });
    await zones.createZone(db, { name: `Este ${uniq()}`, polygons: [ESTE], driver_ids: [beto] });

    const calle = `Misma ${uniq()} 10`;
    const a1 = await deliveryAt(db, { point: EN_OESTE, shelfId: S.id, direccion: calle });
    const a2 = await deliveryAt(db, { point: EN_OESTE, shelfId: S.id, direccion: calle });
    const b1 = await deliveryAt(db, { point: EN_ESTE, shelfId: S.id });
    const nadie = await deliveryAt(db, { point: AFUERA, shelfId: S.id, cp: "9998" });

    await settings.updateSettings(db, { driver_mode: "suggest" });
    await rejectsHere(db, () => sugg.buildDrafts(db, { scheduled_date: "2026-10-14" }), (e) => e.statusCode === 409 && /apagados/.test(e.message));

    await settings.updateSettings(db, { driver_mode: "drafts" });
    const r = await sugg.buildDrafts(db, { scheduled_date: "2026-10-14", actor: "test" });
    const mine = r.created.filter((c) => [ana, beto].includes(c.driver_id));
    assert.deepEqual(mine.map((c) => [c.driver_id, c.deliveries]).sort(), [[ana, 2], [beto, 1]].sort());
    assert.ok(r.without_driver >= 1);

    const anaRoute = await routes.getRoute(db, mine.find((c) => c.driver_id === ana).route_id);
    assert.equal(anaRoute.status, "PLANNED");
    assert.equal(anaRoute.driver_id, null, "no se asigna a nadie");
    assert.equal(anaRoute.stops.length, 1, "misma dirección, una sola parada");
    assert.match(anaRoute.notes, /Chofer sugerido: Ana/);
    const inRoutes = new Set((await db.query(
      `SELECT rsd.delivery_id::int AS id FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
        WHERE rs.route_id = ANY($1::int[])`, [r.created.map((c) => c.route_id)]
    )).rows.map((x) => x.id));
    assert.ok(inRoutes.has(a1) && inRoutes.has(a2) && inRoutes.has(b1));
    assert.equal(inRoutes.has(nadie), false, "sin chofer sugerido no entra a ningún borrador");

    const again = await sugg.buildDrafts(db, { scheduled_date: "2026-10-14" });
    assert.equal(again.created.filter((c) => [ana, beto].includes(c.driver_id)).length, 0, "lo que ya está en un borrador no se repite");
  })
);

test("chofer sugerido: con varios depósitos solo cuentan las zonas del depósito del envío", { skip }, () =>
  tx(async (db) => {
    await base(db);
    const w1 = await shelves.defaultWarehouseId(db);
    const w2 = (await db.query(`INSERT INTO public.warehouses (name) VALUES ($1) RETURNING id::int AS id`, [`Dropoff ${uniq()}`])).rows[0].id;
    const S1 = await shelves.createShelf(db, { warehouse_id: w1, code: `W1${uniq()}`, name: "Central" });
    const S2 = await shelves.createShelf(db, { warehouse_id: w2, code: `W2${uniq()}`, name: "Dropoff" });
    const ana = await driver(db, "Ana");
    const beto = await driver(db, "Beto");
    // la misma área en los dos depósitos (permitido: depósitos distintos)
    const Z1 = (await zones.createZone(db, { name: `Central ${uniq()}`, polygons: [OESTE], driver_ids: [ana] })).zone;
    const Z2 = (await zones.createZone(db, { name: `Dropoff ${uniq()}`, polygons: [OESTE], driver_ids: [beto] })).zone;
    await zones.setShelfZones(db, S1.id, [Z1.id]);
    await zones.setShelfZones(db, S2.id, [Z2.id]);
    const d = { id: 1, lat: EN_OESTE.lat, lng: EN_OESTE.lng, postal_code_norm: null };
    const enW1 = (await sugg.zonesOf(db, [{ ...d, warehouse_id: w1 }])).get(1).map((z) => z.zone_id);
    assert.deepEqual(enW1, [Z1.id], "el chofer del otro depósito no es candidato");
    const sinDeposito = (await sugg.zonesOf(db, [d])).get(1).map((z) => z.zone_id).sort();
    assert.deepEqual(sinDeposito, [Z1.id, Z2.id].sort());
    // coordenadas con coma (LightData) se ubican igual
    const conComa = (await sugg.zonesOf(db, [{ ...d, lat: String(EN_OESTE.lat).replace(".", ","), lng: String(EN_OESTE.lng).replace(".", ","), warehouse_id: w2 }])).get(1);
    assert.deepEqual(conComa.map((z) => z.zone_id), [Z2.id]);
  })
);
