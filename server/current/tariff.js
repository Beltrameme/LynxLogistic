const express = require("express");
const router = express.Router();
const { pool } = require("../config/database");
const { requireAdminPermit, allowRoles } = require("../auth/roles");
const { can, canIfAdmin } = require("../auth/permissions");
const zones = require("./zones/zoneService");
const zoneSettings = require("./zones/settingsService");
const tariffPolygons = require("./zones/tariffPolygons");

const VALID_TIERS = ["CABA", "GBA1", "GBA2", "GBA3"];

// Única traducción tier -> columna de precio en todo el backend. La
// comparte /lookup/:code (multi-tarifa, uso admin) con resolvePrice
// (una sola tarifa, API externa) -- ver auditoría "LYNX — Auditoría API
// Externa Lynx V1": no hay dos lugares separados que sepan qué tier
// cobra qué precio, solo dos queries que leen el mismo fragmento.
const TIER_PRICE_SQL = `CASE tpc.tier
    WHEN 'CABA' THEN t.price_caba
    WHEN 'GBA1' THEN t.price_gba1
    WHEN 'GBA2' THEN t.price_gba2
    WHEN 'GBA3' THEN t.price_gba3
  END`;

// CP -> tier -> precio para UNA tarifa puntual. tariff_postal_codes ya es
// la fuente única tanto para CP cargados a mano como para los que vienen
// de una Zone vinculada (zoneService.syncTariff los materializa ahí con
// zone_id seteado) -- este resolver no distingue el origen, y por lo
// tanto no hace falta (ni debe existir) una versión separada para el
// modelo legacy y otra para Zones. `postalCode` debe llegar ya
// normalizado (ver geoService.normalizePostalCode) -- esta función no
// valida formato, solo resuelve.
//
// Polígonos (Sistema → Zonas → Configuración): si el envío trae
// coordenadas y la configuración dice que el alta cobra por polígono, un
// punto que cae en un polígono de una zona vinculada a la tarifa se cobra
// con el tier de ese vínculo. Sin coordenadas no se lee nada más: es
// exactamente lo de antes.
//
// Las coordenadas del alta y de la cotización las manda la propia tienda, y
// no hay con qué verificarlas contra el CP (Lynx no tiene la forma de cada
// CP). Para que no sirvan para elegir tarifa, el polígono:
//   · nunca da cobertura: el CP tiene que estar en la tarifa;
//   · solo puede subir el precio, nunca bajarlo: refina zonas más caras
//     dentro de un CP cubierto (un barrio lejano, el reparto de un Dropoff).
// Así, mandar coordenadas falsas no le conviene a nadie. La liquidación usa
// las coordenadas de LightData, no las de la tienda, y no pasa por acá.
async function resolvePrice(client, tariffId, postalCode, { lat = null, lng = null } = {}) {
  const byCp = await postalCodePrice(client, tariffId, postalCode);
  if (!byCp.covered || lat == null || lng == null) return byCp;
  const hit = await polygonTier(client, tariffId, lat, lng);
  if (hit && hit.price >= byCp.price) return { covered: true, postal_code: postalCode, ...hit, currency: "ARS" };
  return byCp;
}

async function postalCodePrice(client, tariffId, postalCode) {
  const result = await client.query(
    `SELECT tpc.tier, ${TIER_PRICE_SQL} AS price
       FROM public.tariff_postal_codes tpc
       JOIN public.tariffs t ON t.id = tpc.tariff_id
      WHERE tpc.tariff_id = $1 AND tpc.postal_code = $2`,
    [tariffId, postalCode]
  );

  if (!result.rows.length) {
    return { covered: false, postal_code: postalCode };
  }

  const { tier, price } = result.rows[0];
  return { covered: true, postal_code: postalCode, tier, price: Number(price), currency: "ARS" };
}

// { tier, price, matched_by: "polygon", zone } si la configuración cobra
// por polígono y el punto cae en uno de la tarifa con precio cargado; si no, null.
async function polygonTier(client, tariffId, lat, lng) {
  const settings = await zoneSettings.getSettings(client);
  if (!zoneSettings.intakeUsesPolygons(settings)) return null;
  const hit = await tariffPolygons.tierForPoint(client, tariffId, lat, lng);
  if (!hit) return null;
  const { rows } = await client.query(
    `SELECT ${TIER_PRICE_SQL} AS price FROM (SELECT $2::text AS tier) tpc JOIN public.tariffs t ON t.id = $1`,
    [tariffId, hit.tier]
  );
  if (!rows.length || rows[0].price == null) return null;
  return { tier: hit.tier, price: Number(rows[0].price), matched_by: "polygon", zone: { id: hit.zone_id, name: hit.zone_name } };
}

//agrupar codigo postal por tier
// onlyManual: solo lo cargado a mano (sin lo que manda una zona vinculada).
async function getPostalCodes(client, tariffId, { onlyManual = false } = {}) {
  const result = await client.query(
    `SELECT tier, array_agg(postal_code ORDER BY postal_code) AS codes
     FROM public.tariff_postal_codes
     WHERE tariff_id = $1 ${onlyManual ? "AND zone_id IS NULL" : ""}
     GROUP BY tier`,
    [tariffId]
  );
  const map = {};
  for (const row of result.rows) map[row.tier] = row.codes;
  return map;
}

//create
router.post("/", can("precios.gestionar"), async (req, res) => {
  const { name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo } = req.body;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo ?? null]
    );
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ ok: true, message: "Tarifa creada exitosamente", tariffID: result.rows[0].id });
  } catch (error) {
    console.error("❌ Error creando tarifa:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get all 
router.get("/", can("precios.gestionar", "tiendas.gestionar"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const tariffs = await client.query(`SELECT * FROM public.tariffs ORDER BY id`);
    client.release();
    res.status(200).json({ ok: true, tariffs: tariffs.rows });
  } catch (error) {
    console.error("❌ Error obteniendo tarifas:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Tarifas de chofer (id y nombre) para elegir la de un chofer: quien cambia
// sus datos de cobro no siempre administra precios (auditoría 19-nov, PAN-13).
// Va antes de /:id para que «driver» no se tome como un id.
router.get("/driver", can("precios.gestionar", "usuarios.choferes_cobro", "liquidaciones.ajustar"), async (_req, res) => {
  try {
    const { rows } = await pool.query(`SELECT id, name, type FROM public.tariffs WHERE type = 'DRIVER' ORDER BY id`);
    res.status(200).json({ ok: true, tariffs: rows });
  } catch (error) {
    console.error("❌ Error obteniendo tarifas de chofer:", error);
    res.status(500).json({ ok: false, error: "No se pudieron traer las tarifas de chofer" });
  }
});

//get by id with list
// Las tarifas que puede ver un chofer o un vendedor: la suya (driver_data) o
// las de sus tiendas. Antes cualquiera de ellos leía todas (auditoría SEC-06).
async function ownTariffIds(db, user) {
  if (user?.rol === "DRIVER") {
    const { rows } = await db.query(`SELECT tarifa_id FROM public.driver_data WHERE user_id = $1 AND tarifa_id IS NOT NULL`, [user.id]);
    return rows.map((r) => Number(r.tarifa_id));
  }
  if (user?.rol === "SELLER") {
    const { rows } = await db.query(
      `SELECT DISTINCT st.tarifa_id FROM public.store_data st
         JOIN public.seller_has_stores shs ON shs.store_id = st.id
         JOIN public.seller_data sd ON sd.id = shs.seller_id
        WHERE sd.user_id = $1 AND st.tarifa_id IS NOT NULL`, [user.id]);
    return rows.map((r) => Number(r.tarifa_id));
  }
  return null; // ADMIN: lo decide el permiso de la ruta
}

router.get("/:id", allowRoles("ADMIN", "SELLER", "DRIVER"), canIfAdmin("precios.gestionar", "envios.cargar", "liquidaciones.ver"), async (req, res) => {
  const tariffId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const own = await ownTariffIds(client, req.user);
    if (own && !own.includes(Number(tariffId))) {
      client.release();
      return res.status(404).json({ ok: false, error: "Tarifa no encontrada" });
    }
    const tariff = await client.query(
      `SELECT * FROM public.tariffs WHERE id = $1`, [tariffId]
    );
    if (!tariff.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Tarifa no encontrada" });
    }
    const postal_codes = await getPostalCodes(client, tariffId);
    // postal_codes = todo lo que cotiza; manual_postal_codes + zone_links lo separan
    const manual_postal_codes = await getPostalCodes(client, tariffId, { onlyManual: true });
    const zone_links = await zones.tariffZones(client, tariffId);
    client.release();
    res.status(200).json({
      ok: true,
      tariff: { ...tariff.rows[0], postal_codes, manual_postal_codes, zone_links },
    });
  } catch (error) {
    console.error("❌ Error obteniendo tarifa:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

/**
 * GET /lookup/:code
 * Given a zip code, return which tariff(s) cover it, the tier, and the price.
 * Useful for pricing a delivery on the fly from the frontend.
 *
 * Response example:
 * { code: "1234", results: [{ tariff_id, name, type, tier, price }] }
 */
//get codigo postal
router.get("/lookup/:code", allowRoles("ADMIN", "SELLER", "DRIVER"), canIfAdmin("envios.cargar", "precios.gestionar", "liquidaciones.ver", "liquidaciones.ajustar"), async (req, res) => {
  const code = String(req.params.code);
  if (!/^\d{4}$/.test(code)) {
    return res.status(400).json({ ok: false, error: "El código postal debe tener 4 dígitos" });
  }
  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT t.id AS tariff_id, t.name, t.type, tpc.tier, ${TIER_PRICE_SQL} AS price
       FROM public.tariff_postal_codes tpc
       JOIN public.tariffs t ON t.id = tpc.tariff_id
       WHERE tpc.postal_code = $1
       ORDER BY t.id`,
      [code]
    );
    // Chofer y vendedor: solo sus tarifas, no las de los demás clientes.
    const own = await ownTariffIds(client, req.user);
    client.release();
    const results = own ? result.rows.filter((r) => own.includes(Number(r.tariff_id))) : result.rows;
    res.status(200).json({ ok: true, code, results });
  } catch (error) {
    console.error("❌ Error en lookup:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update by id
router.put("/:id", can("precios.gestionar"), async (req, res) => {
  const tariffId = req.params.id;
  const { name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo } = req.body.tariff;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.tariffs
       SET name=$2, type=$3, price_caba=$4, price_gba1=$5, price_gba2=$6, price_gba3=$7, price_turbo=$8
       WHERE id=$1`,
      [tariffId, name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo ?? null]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ ok: true, message: `Tarifa ${tariffId} actualizada` });
  } catch (error) {
    console.error("❌ Error actualizando tarifa:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// PUT /:id/premio-elite — actualiza EXCLUSIVAMENTE premio_elite (ver
// informe "LYNX — Producción: aplicar Premio Elite a toda la semana
// 18-24/09"): PUT /:id de arriba es un full-replace que exige reenviar
// TODOS los campos comerciales (name/type/precios) — mandar solo el bonus
// ahí obligaría a reenviar también precios/zonas, con riesgo real de
// pisarlos por error. Esta ruta nunca toca ninguna otra columna, ni lee
// ni escribe name/type/price_*/postal_codes — solo existe para separar
// "configurar el bono de Premio Elite" (Liquidaciones > Choferes) de
// "editar una tarifa" (precios/zonas), que sigue siendo PUT /:id íntegro.
// Solo aplica a tarifas type='DRIVER' — Premio Elite no existe del lado
// Store.
//
// finance_access, NO db_access (ver informe "LYNX — Fase 1.2A: Hardening
// mínimo"): a diferencia de precios/zonas (catálogo comercial), este campo
// determina cuánto cobra un Driver de bono — es Liquidaciones > Choferes
// por definición propia del comentario de arriba, y todo el resto de ese
// módulo (overrides, ajustes, acciones masivas, aprobar reportes) ya exige
// finance_access. Antes de este cambio, un admin con db_access pero sin
// finance_access podía cambiar cuánto se le paga a un Driver sin tener
// ninguna otra visibilidad ni autoridad financiera.
router.put("/:id/premio-elite", can("liquidaciones.ajustar"), async (req, res) => {
  const tariffId = req.params.id;
  const { premio_elite: premioEliteRaw } = req.body || {};

  let premioElite = null;
  if (premioEliteRaw !== null && premioEliteRaw !== undefined && premioEliteRaw !== "") {
    premioElite = Number(premioEliteRaw);
    if (!Number.isFinite(premioElite) || premioElite < 0) {
      return res.status(400).json({ ok: false, error: "premio_elite debe ser un número mayor o igual a 0, o null" });
    }
  }

  try {
    const existing = await pool.query(`SELECT id, type FROM public.tariffs WHERE id = $1`, [tariffId]);
    if (!existing.rows.length) return res.status(404).json({ ok: false, error: "Tarifa no encontrada" });
    if (existing.rows[0].type !== "DRIVER") {
      return res.status(400).json({ ok: false, error: "Premio Elite solo aplica a tarifas de tipo DRIVER" });
    }

    const result = await pool.query(
      `UPDATE public.tariffs SET premio_elite = $2 WHERE id = $1 RETURNING *`,
      [tariffId, premioElite]
    );
    res.status(200).json({ ok: true, tariff: result.rows[0] });
  } catch (error) {
    console.error("❌ Error actualizando premio_elite:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

//delete by id
router.delete("/:id", can("precios.gestionar"), async (req, res) => {
  const tariffId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(`DELETE FROM public.tariffs WHERE id=$1`, [tariffId]);
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ ok: true, message: `Tarifa ${tariffId} eliminada` });
  } catch (error) {
    console.error("❌ Error eliminando tarifa:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

/**
 * POST /:id/postal-codes
 * Assign zip codes to a tier inside this tariff.
 * If a code is already assigned to a different tier it gets moved.
 *
 * Body: { tier: "GBA1", codes: ["1111","1112","1113"] }
 */
//create codigo postales
router.post("/:id/postal-codes", can("precios.gestionar"), async (req, res) => {
  const tariffId = req.params.id;
  const { tier, codes } = req.body;

  if (!VALID_TIERS.includes(tier)) {
    return res.status(400).json({ ok: false, error: `Tier inválido. Opciones: ${VALID_TIERS.join(", ")}` });
  }
  if (!Array.isArray(codes) || codes.length === 0) {
    return res.status(400).json({ ok: false, error: "Debe enviar un array 'codes'" });
  }
  const invalid = codes.filter(c => !/^\d{4}$/.test(String(c)));
  if (invalid.length) {
    return res.status(400).json({ ok: false, error: `Códigos inválidos (deben ser 4 dígitos numéricos): ${invalid.join(", ")}` });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const owned = await zones.zoneOwnedInTariff(client, tariffId, codes);
    if (owned.length) throw zoneOwnedError(owned);

    await client.query(
      `INSERT INTO public.postal_codes (code)
       SELECT UNNEST($1::char(4)[])
       ON CONFLICT DO NOTHING`,
      [codes]
    );

    await client.query(
      `INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier)
       SELECT $1, UNNEST($2::char(4)[]), $3
       ON CONFLICT (tariff_id, postal_code) DO UPDATE SET tier = EXCLUDED.tier`,
      [tariffId, codes, tier]
    );

    await client.query("COMMIT");

    const postal_codes = await getPostalCodes(client, tariffId);
    client.release();

    res.status(201).json({
      ok: true,
      message: `${codes.length} código(s) asignado(s) a ${tier} en tarifa ${tariffId}`,
      postal_codes,
    });
  } catch (error) {
    if (!error.zoneOwned) console.error("❌ Error asignando códigos postales:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(error.zoneOwned ? 409 : 400).json({ ok: false, error: error.message });
  }
});

/**
 * DELETE /:id/postal-codes
 * Remove zip codes from this tariff (regardless of tier). Los que maneja una
 * zona vinculada se saltean (skipped_from_zone).
 *
 * Body: { codes: ["1111","1112"] }
 */
//delete codigo postal
router.delete("/:id/postal-codes", can("precios.gestionar"), async (req, res) => {
  const tariffId = req.params.id;
  const { codes } = req.body;

  if (!Array.isArray(codes) || codes.length === 0) {
    return res.status(400).json({ ok: false, error: "Debe enviar un array 'codes'" });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    // Lo que maneja una zona vinculada no se borra desde acá (se desvincula
    // la zona): se saltea y se informa.
    const owned = (await zones.zoneOwnedInTariff(client, tariffId, codes)).map((o) => o.postal_code);
    await client.query(
      `DELETE FROM public.tariff_postal_codes
       WHERE tariff_id = $1 AND zone_id IS NULL AND postal_code = ANY($2::char(4)[])`,
      [tariffId, codes]
    );
    await client.query("COMMIT");

    const postal_codes = await getPostalCodes(client, tariffId);
    client.release();

    res.status(200).json({
      ok: true,
      message: `Códigos eliminados de tarifa ${tariffId}`,
      postal_codes,
      skipped_from_zone: owned,
    });
  } catch (error) {
    console.error("❌ Error eliminando códigos postales:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Un CP que manda una zona vinculada no se carga a mano.
function zoneOwnedError(owned) {
  const list = owned.map((o) => `${o.postal_code} (zona «${o.zone}»)`).join(", ");
  const err = new Error(`Estos CP los maneja una zona vinculada a la tarifa: ${list}. Cambiá la zona o desvinculala.`);
  err.zoneOwned = true;
  return err;
}

/**
 * GET /:id/zones  → zonas vinculadas a la tarifa, con su tier
 * PUT /:id/zones  → { links: [{ zone_id, tier }] } reemplaza los vínculos y
 *                   sincroniza los CP: los de cada zona pasan a la tarifa con
 *                   ese tier y los maneja la zona (si estaban a mano, se adoptan).
 */
router.get("/:id/zones", can("precios.gestionar"), async (req, res) => {
  try {
    res.status(200).json({ ok: true, zones: await zones.tariffZones(pool, req.params.id) });
  } catch (error) {
    console.error("❌ Error obteniendo zonas de la tarifa:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

router.put("/:id/zones", can("precios.gestionar"), async (req, res) => {
  const tariffId = Number(req.params.id);
  if (!Number.isInteger(tariffId) || tariffId <= 0) return res.status(400).json({ ok: false, error: "id inválido" });
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await zones.setTariffZones(client, tariffId, req.body?.links, { actor: req.user?.username ?? req.user?.id });
    await client.query("COMMIT");
    result.postal_codes = await getPostalCodes(client, tariffId);
    const owned = await client.query(
      `SELECT postal_code FROM public.tariff_postal_codes WHERE tariff_id = $1 AND zone_id IS NOT NULL ORDER BY postal_code`,
      [tariffId]
    );
    result.zone_postal_codes = owned.rows.map((r) => String(r.postal_code).trim());
    client.release();
    res.status(200).json({ ok: true, ...result });
  } catch (error) {
    const known = error instanceof zones.ZoneError;
    if (!known) console.error("❌ Error vinculando zonas a la tarifa:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    const body = { ok: false, error: error.message };
    if (error.conflicts) body.conflicts = error.conflicts;
    if (error.overlaps) body.overlaps = error.overlaps;
    res.status(known ? error.statusCode : 400).json(body);
  }
});

module.exports = {router,getPostalCodes,resolvePrice};
