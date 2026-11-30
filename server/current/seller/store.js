const crypto = require("crypto");
const express = require("express");
const router = express.Router();
const {pool} = require("../../config/database")
const {requireAdminPermit, allowRoles, sellerOwnsStore} = require("../../auth/roles")
const { can, canOr, hasAny, canIfAdmin } = require("../../auth/permissions")
const {stripExternalToken} = require("./storeFields")
const {hashStoreToken} = require("../../auth/storeTokenHash")
const { credsIfMl } = require("./accountCredentials")
const cuentaDelCuerpo = (req) => req.body?.accountID;
const geo = require("../delivery/geoService")
const jwt = require("jsonwebtoken");
const turboConfigService = require("../turbo/turboConfigService");

// Fase 0.5-D ("LYNX — Master Plan: External API 2.0"): auditoría acotada de
// las dos acciones sensibles sobre el External Token de una Store (generar
// y revocar -- consultarlo con GET no se audita, no cambia nada). Tabla
// chica y aditiva, sin FK a store_data (ver sql/migration). Solo se inserta
// si la acción realmente cambió algo (rowCount > 0) -- un DELETE sobre un
// id que no existe no deja ruido en la auditoría.
async function recordTokenAudit(client, { storeId, action, actor }) {
  await client.query(
    `INSERT INTO public.store_external_token_audit (store_id, action, actor) VALUES ($1, $2, $3)`,
    [storeId, action, actor]
  );
}

// Localidad de la tienda (27-nov-2026, informe de Lautaro punto 11):
// obligatoria al crear y al editar. null = no vino (en la edición, queda la
// que había); "" = vino vacía (error).
const LOCALIDAD_MAX = 120;
function leerLocalidad(valor) {
  if (valor === undefined || valor === null) return { valor: null, vino: false };
  const limpio = String(valor).replace(/\s+/g, " ").trim();
  if (!limpio) return { error: "La localidad de la tienda es obligatoria" };
  if (limpio.length > LOCALIDAD_MAX) return { error: `La localidad puede tener hasta ${LOCALIDAD_MAX} caracteres` };
  return { valor: limpio, vino: true };
}

// Cliente al que pertenece la tienda (27-nov-2026, informe de Lautaro punto
// 6): agrupa las tiendas de un mismo cliente (GENESIS y GENESIS2…) en el
// armado de colectas y en la Planilla. Opcional. No vino = no se toca; vacío
// = sin cliente.
const CLIENTE_MAX = 120;
function leerCliente(valor) {
  if (valor === undefined) return { vino: false, valor: null };
  const limpio = valor === null ? "" : String(valor).replace(/\s+/g, " ").trim();
  if (limpio.length > CLIENTE_MAX) return { error: `El cliente puede tener hasta ${CLIENTE_MAX} caracteres` };
  return { vino: true, valor: limpio || null };
}

//create
router.post("/",can("tiendas.gestionar"), async (req, res) => {
  const nombre_fantasia = req.body.nombre_fantasia;
  const tarifaID = req.body.tarifaID
  const categoria = req.body.categoria;
  const direccion = req.body.direccion ?? null;
  const codigo_postal = req.body.codigo_postal ?? null;

  if (!nombre_fantasia || !String(nombre_fantasia).trim()) {
    return res.status(400).json({ ok: false, error: "El nombre de la tienda es obligatorio" });
  }
  const localidad = leerLocalidad(req.body.localidad);
  if (localidad.error || !localidad.vino) {
    return res.status(400).json({ ok: false, error: localidad.error ?? "La localidad de la tienda es obligatoria" });
  }
  const cliente = leerCliente(req.body.cliente);
  if (cliente.error) return res.status(400).json({ ok: false, error: cliente.error });

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.store_data
      (tarifa_id, nombre_fantasia, categoria, direccion, codigo_postal, localidad, cliente) 
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [tarifaID, nombre_fantasia, categoria, direccion, codigo_postal, localidad.valor, cliente.valor]
    );
    const storeID = result.rows[0].id;

    // Fase 1.1 (Service Catalog): el backfill de la migración solo cubrió
    // las Stores que ya existían en ese momento -- toda Store nueva
    // necesita la misma fila o su primera alta por External API fallaría
    // con "servicio no disponible" (bug real encontrado por los propios
    // tests de esta fase, no una suposición).
    await client.query(
      `INSERT INTO public.store_services (store_id, service_id, enabled)
       SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'STANDARD'`,
      [storeID]
    );

    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Store creado Exitosamente", storeID:storeID});
  } catch (error) {
    console.error("❌ Error creando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Ver auditoría "LYNX — Auditoría de rendimiento en producción — Módulo
// Stores y Accounts" + informe "LYNX — Optimización definitiva de Stores":
// este listado no tenía paginación ni búsqueda, así que siempre traía TODAS
// las filas (y, hasta esa auditoría, también external_token). Los
// consumidores existentes (Deliveries, Colectas, Rutas, Turbo, Etiquetas,
// Lightdata, etc.) llaman a este mismo endpoint SIN ningún query param --
// para ellos el contrato queda idéntico (array completo bajo `stores`, solo
// se les deja de mandar external_token, que ninguno usa). Paginar/filtrar es
// opt-in: solo se activa si el caller manda page/pageSize/q/sort/active, que
// hoy únicamente hace la pantalla de administración de Stores.
const STORE_SORT_COLUMNS = {
  name: "nombre_fantasia",
  categoria: "categoria",
  created_at: "created_at",
  updated_at: "updated_at",
  id: "id",
};

router.get("/",can("tiendas.gestionar", "sistema.monitoreo"), async (req, res) => {
  const q = req.query ?? {};
  const isPaginated = ["page", "pageSize", "q", "sort", "active"].some(
    (k) => q[k] !== undefined && q[k] !== ""
  );

  let client;
  try {
    client = await pool.connect();

    if (!isPaginated) {
      const stores = await client.query(`SELECT * FROM public.store_data`);
      client.release();
      return res
        .status(200)
        .json({ ok: true, message: "Trayendo Stores", stores: stores.rows.map(stripExternalToken) });
    }

    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(q.pageSize, 10) || 25));
    const sortCol = STORE_SORT_COLUMNS[q.sort] || "id";
    const dir = String(q.dir).toLowerCase() === "desc" ? "DESC" : "ASC";

    const conditions = [];
    const params = [];

    const search = String(q.q || "").trim();
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      conditions.push(`(nombre_fantasia ILIKE ${p} OR categoria ILIKE ${p} OR direccion ILIKE ${p} OR cliente ILIKE ${p})`);
    }

    if (q.active === "true" || q.active === "false") {
      params.push(q.active === "true");
      conditions.push(`active = $${params.length}`);
    }

    const whereSql = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const countResult = await client.query(
      `SELECT COUNT(*)::int AS total FROM public.store_data ${whereSql}`,
      params
    );
    const total = countResult.rows[0]?.total ?? 0;

    const listParams = [...params, pageSize, (page - 1) * pageSize];
    const stores = await client.query(
      `SELECT * FROM public.store_data ${whereSql}
       ORDER BY ${sortCol} ${dir}, id ASC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    client.release();
    res.status(200).json({
      ok: true,
      message: "Trayendo Stores",
      stores: stores.rows.map(stripExternalToken),
      total,
      page,
      pageSize,
    });
  } catch (error) {
    console.error("❌ Error obteniendo stores:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get stores
// Clientes ya cargados, para sugerirlos en la ficha (punto 6): la lista de
// tiendas va paginada y no alcanza para armar las sugerencias.
router.get("/clientes", can("tiendas.gestionar"), async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT cliente, count(*)::int AS tiendas FROM public.store_data
        WHERE cliente IS NOT NULL GROUP BY cliente ORDER BY lower(cliente)`
    );
    res.json({ ok: true, clientes: rows });
  } catch (error) {
    console.error("❌ Error trayendo clientes:", error);
    res.status(500).json({ ok: false, error: "No se pudieron traer los clientes" });
  }
});

router.get("/:id",allowRoles("ADMIN", "SELLER"), canIfAdmin("tiendas.gestionar"), async (req, res) => {
  const storeId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    // Un SELLER solo ve sus tiendas (antes cualquiera leía las de otro
    // cambiando el :id).
    if (req.user.rol === "SELLER" && !(await sellerOwnsStore(client, req.user.id, storeId))) {
      client.release();
      return res.status(403).json({ ok: false, error: "Ese store no es tuyo" });
    }
    const store = await client.query(
      `SELECT * FROM public.store_data WHERE id = $1`,
      [storeId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Store ID: ${storeId}`, store: stripExternalToken(store.rows[0])});
  } catch (error) {
    console.error("❌ Error obteniendo store:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update store
router.put("/:id",can("tiendas.gestionar"), async (req, res) => {
  const storeId = req.params.id;
  const store = req.body.store;
  // La localidad es obligatoria en la edición, pero si el pedido no la trae
  // (otro cliente, uno viejo) queda la que había: no se borra por omisión.
  const localidad = leerLocalidad(store?.localidad);
  if (localidad.error) return res.status(400).json({ ok: false, error: localidad.error });
  const cliente = leerCliente(store?.cliente);
  if (cliente.error) return res.status(400).json({ ok: false, error: cliente.error });
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    // Si Dirección, Código Postal o la Localidad (si ya tenía una) cambian, la geolocalización confirmada
    // (o propuesta) anterior ya no corresponde a la dirección nueva: se
    // invalida en la misma UPDATE (comparando contra el valor ANTERIOR de
    // la fila con IS DISTINCT FROM, sin SELECT previo ni condición de
    // carrera). Ver informe "LYNX — Fase 1.6 Stores (Implementación final)".
    await client.query(
      `UPDATE public.store_data
      SET tarifa_id = $2,
      nombre_fantasia = $3,
      categoria = $4,
      direccion = $5,
      codigo_postal = $6,
      localidad = COALESCE($7::varchar, localidad),
      cliente = CASE WHEN $8::boolean THEN $9::varchar ELSE cliente END,
      updated_at = NOW(),
      latitude = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE latitude END,
      longitude = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE longitude END,
      postal_code_norm = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE postal_code_norm END,
      geo_confirmed_at = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE geo_confirmed_at END,
      geo_confirmed_by = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE geo_confirmed_by END,
      geo_confirmed_role = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE geo_confirmed_role END,
      geo_proposed_latitude = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE geo_proposed_latitude END,
      geo_proposed_longitude = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE geo_proposed_longitude END,
      geo_proposed_at = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE geo_proposed_at END,
      geo_proposed_by = CASE WHEN direccion IS DISTINCT FROM $5::varchar OR codigo_postal IS DISTINCT FROM $6::numeric OR (localidad IS NOT NULL AND localidad IS DISTINCT FROM COALESCE($7::varchar, localidad)) THEN NULL ELSE geo_proposed_by END
      WHERE id = $1`,
      [storeId, store.tarifaID, store.nombre_fantasia, store.categoria, store.direccion ?? null, store.codigo_postal ?? null, localidad.valor, cliente.vino, cliente.valor]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Store ID: ${storeId}`});
  } catch (error) {
    console.error("❌ Error actualizando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//delete store
router.delete("/:id",can("tiendas.gestionar"), async (req, res) => {
  const storeId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    await client.query(
      `DELETE FROM public.store_data WHERE id = $1`,
      [storeId]
    );

    await client.query("COMMIT");
    client.release();

    res.status(200).json({ ok: true, message: `Eliminando Store: ${storeId}` });
  } catch (error) {
    console.error("❌ Error eliminando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//toggle activate store
router.put("/:id/activate",can("tiendas.gestionar"), async (req, res) => {
  const storeId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.store_data
      SET
      active = NOT active,
      updated_at = NOW()
      WHERE id = $1`,
      [storeId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Store: ${storeId}`});
  } catch (error) {
    console.error("❌ Error activando/desactivando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// La tienda tiene envíos Turbo: solo decide qué tiendas dibuja Turbo · En
// vivo. No toca el despacho (los Turbos los marca Mercado Libre). Igual que
// PUT /v2/drivers/:id/turbo-enabled, guarda el valor que llega, no lo invierte.
router.put("/:id/turbo-enabled",can("tiendas.gestionar", "turbo.despachar"), async (req, res) => {
  const storeId = req.params.id;
  const enabled = req.body.turbo_enabled === true;
  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `UPDATE public.store_data SET turbo_enabled = $2, updated_at = NOW() WHERE id = $1 RETURNING id`,
      [storeId, enabled]
    );
    client.release();
    if (!result.rows.length) {
      return res.status(404).json({ ok: false, error: "Tienda no encontrada" });
    }
    res.status(200).json({ ok: true, turbo_enabled: enabled });
  } catch (error) {
    console.error("❌ Error actualizando turbo_enabled de la tienda:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Fase 8 ("LYNX — Master Plan: External API 2.0", unificación comercial):
// habilita/actualiza/deshabilita el servicio TURBO del Service Catalog
// para esta Store (store_services, lo que de verdad gatea External API --
// nada que ver con el `turbo_enabled` de store_data de arriba, que es el
// flag del mapa "Turbo · En vivo" de Mercado Libre, un dominio distinto).
// `radius_km` es el radio PROPIO de esta Store, siempre por debajo del
// techo global que ya usa el despacho real (turbo_config.radius_km) --
// null = sin restricción propia, usa el techo global tal cual. No hay
// forma de guardar un radio mayor al techo: ni acá ni en tiempo de
// cotización (quoteService.priceForTurbo aplica el mismo min()).
router.put("/:id/turbo-radius", can("turbo.configurar"), async (req, res) => {
  const storeId = Number(req.params.id);
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "Id de tienda inválido" });
  }
  const enabled = req.body?.enabled === true;
  const radiusRaw = req.body?.radius_km;
  const hasRadius = radiusRaw !== undefined && radiusRaw !== null;
  const radiusKm = hasRadius ? Number(radiusRaw) : null;
  if (hasRadius && (!Number.isFinite(radiusKm) || radiusKm <= 0)) {
    return res.status(400).json({ ok: false, error: "radius_km debe ser un número mayor a 0" });
  }

  let client;
  try {
    client = await pool.connect();
    const cfg = await turboConfigService.getConfig(client);
    if (hasRadius && radiusKm > Number(cfg.radius_km)) {
      client.release();
      return res.status(400).json({
        ok: false,
        error: `radius_km no puede superar el techo autorizado por Lynx (${cfg.radius_km}km)`,
      });
    }

    const store = await client.query(`SELECT id FROM public.store_data WHERE id = $1`, [storeId]);
    if (!store.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Tienda inexistente" });
    }

    const result = await client.query(
      `INSERT INTO public.store_services (store_id, service_id, enabled, turbo_radius_km)
         SELECT $1, id, $2, $3 FROM public.delivery_services WHERE code = 'TURBO'
       ON CONFLICT (store_id, service_id) DO UPDATE
         SET enabled = EXCLUDED.enabled, turbo_radius_km = EXCLUDED.turbo_radius_km, updated_at = NOW()
       RETURNING enabled, turbo_radius_km`,
      [storeId, enabled, radiusKm]
    );
    client.release();
    res.status(200).json({
      ok: true,
      store_id: storeId,
      turbo_enabled: result.rows[0].enabled,
      turbo_radius_km: result.rows[0].turbo_radius_km != null ? Number(result.rows[0].turbo_radius_km) : null,
      turbo_global_radius_km: Number(cfg.radius_km),
    });
  } catch (error) {
    console.error("❌ Error configurando radio TURBO de la tienda:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//link store to seller
router.post("/:id/seller",can("usuarios.vendedores"), async (req, res) => {
  const sellerID = req.body.sellerID;
  const storeID = req.params.id;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.seller_has_stores
      (seller_id, store_id) 
      VALUES ($1, $2) RETURNING id`,
      [sellerID,storeID]
    );
    const linkID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Store asociado Exitosamente", linkID:linkID});
  } catch (error) {
    console.error("❌ Error asociando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//unlink store to seller
router.delete("/:id/seller",can("usuarios.vendedores"), async (req, res) => {
  const sellerID = req.body.sellerID;
  const storeID = req.params.id;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.seller_has_stores 
      WHERE seller_id = $1 AND store_id = $2`,
      [sellerID,storeID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Seller desasociado Exitosamente"});
  } catch (error) {
    console.error("❌ Error desasociando seller:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//traer sellers asociados a store
router.get("/:id/seller",allowRoles("ADMIN", "SELLER"), canIfAdmin("tiendas.gestionar", "usuarios.vendedores"), async (req, res) => {
  const storeID = req.params.id;

  let client;
  try {
    client = await pool.connect();
    // Un SELLER solo ve sus tiendas (antes cualquiera leía las de otro
    // cambiando el :id).
    if (req.user.rol === "SELLER" && !(await sellerOwnsStore(client, req.user.id, storeID))) {
      client.release();
      return res.status(403).json({ ok: false, error: "Ese store no es tuyo" });
    }
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT s.*
      FROM seller_data s
      INNER JOIN seller_has_stores shs ON s.id = shs.seller_id
      WHERE shs.store_id = $1 
        AND s.active = TRUE;`,
      [storeID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Trayendo seller asociados a tienda:" + storeID, sellers: result.rows });
  } catch (error) {
    console.error("❌ Error trayendo sellers:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//link store to account
router.post("/:id/account",can("tiendas.gestionar"), credsIfMl(cuentaDelCuerpo), async (req, res) => {
  const accountID = req.body.accountID;
  const storeID = req.params.id;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.store_has_accounts
      (store_id, account_id) 
      VALUES ($1, $2) RETURNING id`,
      [storeID, accountID]
    );
    const linkID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Store asociado Exitosamente", linkID:linkID});
  } catch (error) {
    console.error("❌ Error asociando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//unlink store to account
router.delete("/:id/account",can("tiendas.gestionar"), credsIfMl(cuentaDelCuerpo), async (req, res) => {
  const accountID = req.body.accountID;
  const storeID = req.params.id;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.store_has_accounts 
      WHERE account_id = $1 AND store_id = $2`,
      [accountID,storeID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Store desasociado Exitosamente"});
  } catch (error) {
    console.error("❌ Error desasociando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//traer accounts asociados a store
// Ver auditoría "LYNX — External API / Store-Account" (A3): este endpoint
// aceptaba SELLER sin chequear sellerOwnsStore -- un SELLER autenticado
// podía leer las Accounts de CUALQUIER Store cambiando el :id. El ADMIN
// sigue sin restricción (ve cualquier Store).
router.get("/:id/account",allowRoles("ADMIN", "SELLER"), canIfAdmin("tiendas.gestionar", "envios.cargar"), async (req, res) => {
  const storeID = req.params.id;

  if (req.user.rol === "SELLER") {
    const propio = await sellerOwnsStore(pool, req.user.id, storeID);
    if (!propio) return res.status(403).json({ ok: false, error: "Ese store no es tuyo" });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT a.*
      FROM account_data a
      INNER JOIN store_has_accounts sha ON a.id = sha.account_id
      WHERE sha.store_id = $1
        AND a.active = TRUE
        -- La cuenta «LightData» es interna (la crea la integración para los
        -- envíos que trae): no se ofrece para cargar envíos a mano.
        AND a.provider IS DISTINCT FROM 'lightdata';`,
      [storeID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Trayendo accounts asociados a tienda:" + storeID, accounts: result.rows });
  } catch (error) {
    console.error("❌ Error trayendo accounts:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Crear + vincular en un solo paso una Account de tipo "api" (Desarrollo
// propio) para una Store autorizada -- ver auditoría A3/A7. Deliberadamente
// NO es el camino genérico de ADMIN (POST /v2/accounts + POST /:id/account,
// sin cambios, cualquier provider): un SELLER NUNCA puede elegir el
// provider -- siempre "api", así nunca puede simular falsamente una
// integración MercadoLibre/WooCommerce que no existe. ADMIN también puede
// usar este camino (atajo), pero no lo necesita.
router.post("/:id/account/api", allowRoles("ADMIN", "SELLER"), canIfAdmin("tiendas.credenciales"), async (req, res) => {
  const storeID = req.params.id;
  const displayName = String(req.body?.display_name ?? "").trim();

  if (req.user.rol === "SELLER") {
    const propio = await sellerOwnsStore(pool, req.user.id, storeID);
    if (!propio) return res.status(403).json({ ok: false, error: "Ese store no es tuyo" });
  }

  if (!displayName) {
    return res.status(400).json({ ok: false, error: "Falta display_name para la nueva account" });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const account = await client.query(
      `INSERT INTO public.account_data (provider, display_name) VALUES ('api', $1) RETURNING *`,
      [displayName]
    );
    const accountID = account.rows[0].id;
    await client.query(
      `INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1, $2)`,
      [storeID, accountID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ ok: true, message: "Account API creada y vinculada", account: account.rows[0] });
  } catch (error) {
    console.error("❌ Error creando account api:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get store deliveries
router.get("/:id/deliveries",allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.ver"), async (req, res) => {
  const storeId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    // Un SELLER solo ve sus tiendas (antes cualquiera leía las de otro
    // cambiando el :id).
    if (req.user.rol === "SELLER" && !(await sellerOwnsStore(client, req.user.id, storeId))) {
      client.release();
      return res.status(403).json({ ok: false, error: "Ese store no es tuyo" });
    }
    const deliveries = await client.query(
      `SELECT * FROM public.deliveries WHERE store_id = $1`,
      [storeId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Deliveries de Store ID: ${storeId}`, deliveries: deliveries.rows});
  } catch (error) {
    console.error("❌ Error obteniendo deliveries:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//associate tariff
router.put("/:id/tariff",can("tiendas.gestionar"), async (req, res) => {
  const storeId = req.params.id;
  const tarifaID = req.body.tarifaID
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.store_data
      SET
      tarifa_id = $2,
      updated_at = NOW()
      WHERE id = $1`,
      [storeId, tarifaID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Asociando tarifa a Store: ${storeId}`});
  } catch (error) {
    console.error("❌ Error asociando tarifa a dtore:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// generate external token
router.post("/:id/external-token", can("tiendas.credenciales"), async (req, res) => {
  const storeId = req.params.id;
  const JWT_SECRET = process.env.JWT_SECRET;

  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT id, nombre_fantasia, categoria, tarifa_id, active FROM public.store_data WHERE id = $1`,
      [storeId]
    );

    if (!result.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Store no encontrado" });
    }

    const store = result.rows[0];

    if (!store.active) {
      client.release();
      return res.status(403).json({ ok: false, error: "Store inactivo" });
    }

    const token = jwt.sign(
      {
        type: "store_external",
        store_id: store.id,
        nombre_fantasia: store.nombre_fantasia,
        categoria: store.categoria,
        tarifa_id: store.tarifa_id,
        // jti: dos rotaciones en el mismo segundo daban el MISMO token (iat
        // en segundos), y el «viejo» seguía sirviendo (auditoría 28-nov).
        jti: crypto.randomUUID(),
      },
      JWT_SECRET
    );

    // Fase 7.2 (simplificación definitiva, 11-nov): un token NUEVO
    // (generado o rotado desde acá) se persiste ÚNICAMENTE como hash --
    // nunca texto plano, nunca fallback legacy. `external_token` queda en
    // NULL explícitamente: si esta Store tenía un token legacy de antes
    // de esta decisión, rotar ahora lo saca del medio también (igual que
    // ya no autentica desde que se quitó el fallback en auth/middleware.js).
    // El valor completo se devuelve en ESTA respuesta únicamente -- no
    // vuelve a poder recuperarse (ver GET más abajo).
    await client.query(
      `UPDATE public.store_data SET external_token = NULL, external_token_hash = $2, updated_at = NOW() WHERE id = $1`,
      [storeId, hashStoreToken(token)]
    );
    await recordTokenAudit(client, { storeId, action: "generate", actor: `user:${req.user.id}` });
    client.release();

    return res.status(200).json({ ok: true, message: "Token externo generado y guardado", token });
  } catch (error) {
    console.error("❌ Error generando token externo:", error);
    client?.release?.();
    return res.status(500).json({ ok: false, error: error.message });
  }
});

// Metadatos del token externo por store id (Fase 7.2): el valor completo
// no se puede recuperar acá -- "se muestra únicamente al crearlo o
// rotarlo" -- si un admin lo perdió, la única vía es rotarlo (POST),
// nunca releerlo, mismo criterio que una contraseña. `exists` refleja
// ÚNICAMENTE external_token_hash: desde la simplificación definitiva
// (11-nov), un `external_token` legacy sin hash ya no autentica (ver
// auth/middleware.js, sin fallback), así que reportarlo como "existe"
// sería engañoso -- un admin necesita saber si HOY funciona, no si hay
// un resto viejo sin uso en la columna legacy.
router.get("/:id/external-token", can("tiendas.credenciales"), async (req, res) => {
  const storeId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT external_token_hash FROM public.store_data WHERE id = $1`,
      [storeId]
    );
    client.release();
    if (!result.rows.length) return res.status(404).json({ ok: false, error: "Store no encontrado" });
    if (!result.rows[0].external_token_hash) {
      return res.status(404).json({ ok: false, error: "Este store no tiene token externo generado" });
    }
    return res.status(200).json({ ok: true, exists: true });
  } catch (error) {
    console.error("❌ Error obteniendo metadatos del token externo:", error);
    client?.release?.();
    return res.status(500).json({ ok: false, error: error.message });
  }
});

// Delete external token by store id
router.delete("/:id/external-token", can("tiendas.credenciales"), async (req, res) => {
  const storeId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    // `WHERE id = $1` solo filtra la fila; AND (...) IS NOT NULL es lo que
    // hace que rowCount realmente diga "había un token y se borró" -- sin
    // esa condición, Postgres cuenta la fila como afectada aunque el
    // valor ya fuera NULL (coincidió el WHERE, no cambió nada), y la
    // auditoría quedaría con ruido de revocaciones que no revocaron nada.
    //
    // Fase 7.2: limpia AMBAS columnas. auth/middleware.js ya solo mira el
    // hash (sin fallback legacy), pero igual se limpia `external_token`
    // por prolijidad -- un resto ahí no puede reactivar nada, pero tampoco
    // tiene sentido dejarlo vivo después de revocar.
    const result = await client.query(
      `UPDATE public.store_data SET external_token = NULL, external_token_hash = NULL, updated_at = NOW()
        WHERE id = $1 AND (external_token IS NOT NULL OR external_token_hash IS NOT NULL)`,
      [storeId]
    );
    if (result.rowCount > 0) {
      await recordTokenAudit(client, { storeId, action: "revoke", actor: `user:${req.user.id}` });
    }
    client.release();
    return res.status(200).json({ ok: true, message: "Token externo revocado" });
  } catch (error) {
    console.error("❌ Error revocando token externo:", error);
    client?.release?.();
    return res.status(500).json({ ok: false, error: error.message });
  }
});

/* =====================================================================
   Ubicación de la tienda · PR 3, etapa 3.1

   Las paradas de colecta la necesitan para sugerir la llegada por GPS y para
   medir puntualidad. Definición de Nico (9-sep): manda la ubicación validada
   por administración. Mientras Admin no valide, el Seller escribe; después,
   lo que manda el Seller queda como propuesta y la vigente no se mueve.
   Siempre queda registrado quién confirmó y cuándo.
   ===================================================================== */

function geoFail(res, err) {
  if (err instanceof geo.GeoError) return res.status(err.statusCode).json({ ok: false, error: err.message });
  console.error("❌ /v2/stores ubicación", err);
  return res.status(500).json({ ok: false, error: "Error guardando la ubicación" });
}

async function geoTx(res, fn) {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    client.release();
    client = null;
    return res.status(200).json({ ok: true, ...out });
  } catch (err) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    return geoFail(res, err);
  }
}

// Tiendas con una propuesta del Seller esperando revisión de Admin.
router.get("/location/proposals", can("tiendas.gestionar"), async (_req, res) => {
  let client;
  try {
    client = await pool.connect();
    const { rows } = await client.query(
      `SELECT id::int AS id, nombre_fantasia, direccion, latitude, longitude,
              geo_confirmed_at, geo_confirmed_by, geo_confirmed_role,
              geo_proposed_latitude, geo_proposed_longitude, geo_proposed_at, geo_proposed_by
         FROM public.store_data
        WHERE geo_proposed_latitude IS NOT NULL
        ORDER BY geo_proposed_at`
    );
    client.release();
    res.status(200).json({ ok: true, stores: rows });
  } catch (error) {
    client?.release?.();
    geoFail(res, error);
  }
});

// Confirma la ubicación. Admin sobre cualquier tienda; el Seller sobre las
// suyas, y si Admin ya validó, lo suyo entra como propuesta (applied=false).
router.put("/:id/location", allowRoles("ADMIN", "SELLER"), (req, res) =>
  geoTx(res, async (client) => {
    const storeId = Number(req.params.id);
    if (!Number.isInteger(storeId)) throw new geo.GeoError("id de tienda inválido");

    let role;
    if (req.user.rol === "ADMIN") {
      if (!(await hasAny(req.user, "tiendas.gestionar"))) {
        throw new geo.GeoError("Permiso 'tiendas.gestionar' requerido", 403);
      }
      role = "admin";
    } else {
      if (!(await sellerOwnsStore(client, req.user.id, storeId))) {
        throw new geo.GeoError("La tienda no pertenece a este vendedor", 403);
      }
      role = "seller";
    }

    const b = req.body ?? {};
    return geo.setStoreLocation(client, storeId, {
      latitude: b.latitude, longitude: b.longitude, postal_code: b.postal_code ?? null,
      role, actor: req.user.username,
    });
  })
);

// Admin acepta o descarta la propuesta del Seller: { accept: true | false }.
router.post("/:id/location/review", can("tiendas.gestionar"), (req, res) =>
  geoTx(res, async (client) =>
    geo.reviewStoreLocation(client, Number(req.params.id), {
      accept: req.body?.accept === true, actor: req.user.username,
    })
  )
);

module.exports = router;