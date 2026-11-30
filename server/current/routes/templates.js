// Rondas fijas de colecta. Se monta en /v2/route-templates (ADMIN con db_access).
//
//   GET    /                    rondas activas (+stops y salidas); ?all=1 incluye inactivas
//   POST   /                    { name, notes?, warehouse_id?, stores: [store_id…], departures: [{ departure_time, weekdays, window_seq?, default_driver_id? }] }
//   GET    /:id
//   PUT    /:id                 mismos campos; stores y departures reemplazan la lista entera; actualiza los recorridos futuros (ver syncFutureRoutes)
//   DELETE /:id                 da de baja (no borra: los recorridos ya hechos la referencian) y elimina sus recorridos futuros sin actividad
//   POST   /:id/sync            { force? } deja los recorridos futuros iguales a la plantilla (force, por defecto, pisa también los editados a mano)
//   POST   /generate            { date? } genera los recorridos de esa fecha (mañana por defecto) y avisa a los choferes
//   POST   /generate-horizon    materializa la semana operativa vigente y la siguiente para todas las rondas activas; nunca avisa
//   POST   /request-confirmation-bulk   { date? } (mañana operativa AR por defecto) pide confirmación masiva (habituales + eventuales) y avisa a los choferes con driver asignado
//
// Las confirmaciones de los choferes viven en /v2/routes (PUT /:id/confirmation).
// Pedir confirmación de un solo recorrido: POST /v2/routes/:id/request-confirmation.

const express = require("express");
const { can } = require("../../auth/permissions");

// Las colectas habituales se arman en Colectas y en Colectas fijas: leerlas
// alcanza con ver; cambiarlas o generar los recorridos, con cualquiera de los
// dos permisos de administración. Quien tiene db_access conserva los tres.
const readGuard = can("colectas.ver", "colectas.fijas");
const writeGuard = can("colectas.gestionar", "colectas.fijas");
const tpl = require("./templateService");
const { RouteError } = require("./routeService");

function createRouter({ pool, notify }) {
  const router = express.Router();

  async function withTx(res, fn, okStatus = 200) {
    let client;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      client.release(); client = null;
      return res.status(okStatus).json({ ok: true, ...result });
    } catch (err) {
      try { await client?.query("ROLLBACK"); } catch {}
      client?.release?.();
      return fail(res, err);
    }
  }
  function fail(res, err) {
    const known = err instanceof RouteError;
    if (!known) console.error("❌ /v2/route-templates", err);
    return res.status(known ? err.statusCode : 500).json({ ok: false, error: err.message });
  }
  const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

  // Regla fundamental (ver informe "LYNX — Colectas: diseño ajustado"):
  // crear o editar una colecta deja previstos sus recorridos de la semana
  // operativa vigente y la siguiente. Corre en SU PROPIA transacción,
  // después de que create/update ya hizo commit -- generateForDate usa
  // SAVEPOINT por dentro y necesita una transacción propia abierta por él
  // mismo (createTemplate/updateTemplate no la abren: siguen pudiendo
  // llamarse con el pool directo, como ya lo hace una prueba existente).
  // Nunca notifica -- eso es estrictamente aparte (tpl.notifyDrivers).
  async function generateHorizonBestEffort(actor) {
    let client;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      await tpl.generateHorizon(client, { actor });
      await client.query("COMMIT");
    } catch (err) {
      try { await client?.query("ROLLBACK"); } catch {}
      console.error("❌ /v2/route-templates generate-horizon (post-save):", err?.message ?? err);
    } finally {
      client?.release?.();
    }
  }

  router.get("/", readGuard, async (req, res) => {
    try { res.json({ ok: true, templates: await tpl.listTemplates(pool, { includeInactive: req.query.all === "1" }) }); } catch (err) { fail(res, err); }
  });

  router.post("/", writeGuard, async (req, res) => {
    const b = req.body ?? {};
    const result = await withTx(res, async (client) => ({
      template: await tpl.createTemplate(client, { name: b.name, group_name: b.group_name ?? null, notes: b.notes ?? null, warehouse_id: b.warehouse_id ?? null, stores: b.stores, departures: b.departures, created_by: req.user.username }),
    }), 201);
    if (res.statusCode === 201) await generateHorizonBestEffort(req.user.username);
    return result;
  });

  // Generar antes que /:id para que "generate" no se lea como id.
  router.post("/generate", writeGuard, async (req, res) => {
    const date = req.body?.date ?? tpl.addDays(tpl.todayLocal(), 1);
    let client;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const generated = await tpl.generateForDate(client, date, { actor: req.user.username });
      await client.query("COMMIT");
      client.release(); client = null;
      const notified = notify ? await tpl.notifyDrivers(pool, date, { notify }) : { sent: 0, pending: 0 };
      res.json({ ok: true, date, created: generated.created, skipped: generated.skipped, notified: notified.sent });
    } catch (err) {
      try { await client?.query("ROLLBACK"); } catch {}
      client?.release?.();
      fail(res, err);
    }
  });

  // Igual que /generate: antes que /:id para que no se lea como id. A
  // diferencia de /generate, nunca avisa a los choferes (ver
  // templateService.generateHorizon) -- generar recorridos futuros no debe
  // disparar ni duplicar notificaciones.
  router.post("/generate-horizon", writeGuard, async (req, res) => {
    let client;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const result = await tpl.generateHorizon(client, { actor: req.user.username });
      await client.query("COMMIT");
      client.release(); client = null;
      res.json({ ok: true, dates: result.dates, created: result.created, skipped: result.skipped });
    } catch (err) {
      try { await client?.query("ROLLBACK"); } catch {}
      client?.release?.();
      fail(res, err);
    }
  });

  // Igual que /generate y /generate-horizon: antes que /:id. Identifica las
  // colectas de `date` (mañana operativa por defecto, Argentina), pide
  // confirmación de las que tienen chofer (quedan PENDING) y avisa -- las
  // sin chofer quedan listadas aparte, sin tocar ni notificar. El reseteo
  // va en una transacción propia; avisar corre aparte, después del commit,
  // reusando notifyDrivers (mismo mecanismo que ya usa todo el módulo, sin
  // agregar una segunda vía de envío).
  router.post("/request-confirmation-bulk", can("colectas.gestionar"), async (req, res) => {
    const date = req.body?.date || tpl.argentinaTomorrowKey();
    let client;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      // Las que se pidieron hace instantes y siguen sin respuesta se saltean
      // (vuelven en `skipped`): no se le manda dos veces el mismo aviso.
      const result = await tpl.requestConfirmationBulk(client, date, { actor: req.user.username, minIntervalSeconds: Number(process.env.ROUTE_CONFIRMATION_REQUEST_MIN_SECONDS ?? 60) });
      await client.query("COMMIT");
      client.release(); client = null;
      let notified = { sent: 0 };
      if (notify && result.requested.length) notified = await tpl.notifyDrivers(pool, date, { notify });
      res.json({ ok: true, ...result, notified: notified.sent });
    } catch (err) {
      try { await client?.query("ROLLBACK"); } catch {}
      client?.release?.();
      fail(res, err);
    }
  });

  router.get("/:id", readGuard, async (req, res) => {
    const tid = id(req.params.id); if (!tid) return res.status(400).json({ ok: false, error: "id inválido" });
    try { res.json({ ok: true, template: await tpl.getTemplate(pool, tid) }); } catch (err) { fail(res, err); }
  });

  // Guardar, dar de baja y «Resincronizar» dejan los recorridos futuros que
  // todavía no salieron iguales a la plantilla, en la MISMA transacción
  // (tpl.syncFutureRoutes). `sync` vuelve en la respuesta para que la
  // WebApp muestre qué se actualizó, qué se eliminó y qué no se pudo tocar.
  // Después del commit: se vuelve a avisar a quien ya tenía el aviso de un
  // recorrido que cambió (best effort, como el resto de los avisos).
  function syncSummary(r) {
    return { updated: r.updated, removed: r.removed, skipped: r.skipped, renotified: r.renotify.length };
  }
  // `removals`: [{ userId, message }] de tpl.removalNotifications (un aviso
  // por chofer que perdió recorridos).
  async function renotify(ids, removals = []) {
    if (!notify) return;
    for (const rid of ids) {
      try { await tpl.notifyRoute(pool, rid, { notify }); }
      catch (err) { console.error(`❌ /v2/route-templates aviso del recorrido ${rid}:`, err?.message ?? err); }
    }
    for (const n of removals) {
      try { await notify(n.userId, n.message); }
      catch (err) { console.error(`❌ /v2/route-templates aviso de baja al usuario ${n.userId}:`, err?.message ?? err); }
    }
  }

  router.put("/:id", writeGuard, async (req, res) => {
    const tid = id(req.params.id); if (!tid) return res.status(400).json({ ok: false, error: "id inválido" });
    const b = req.body ?? {};
    let ids = [], removals = [];
    const result = await withTx(res, async (client) => {
      const template = await tpl.updateTemplate(client, tid, { name: b.name, group_name: b.group_name, notes: b.notes, active: b.active, warehouse_id: b.warehouse_id, stores: b.stores, departures: b.departures, actor: req.user.username });
      const sync = await tpl.syncFutureRoutes(client, tid, { actor: req.user.username });
      ids = sync.renotify;
      removals = await tpl.removalNotifications(client, template.name, sync.removed);
      return { template, sync: syncSummary(sync) };
    });
    if (res.statusCode === 200) {
      await generateHorizonBestEffort(req.user.username);
      await renotify(ids, removals);
    }
    return result;
  });

  // Dar de baja: la colecta queda inactiva (no se borra: los recorridos ya
  // hechos la referencian) y sus recorridos futuros sin actividad se eliminan.
  router.delete("/:id", writeGuard, async (req, res) => {
    const tid = id(req.params.id); if (!tid) return res.status(400).json({ ok: false, error: "id inválido" });
    let removals = [];
    const result = await withTx(res, async (client) => {
      const template = await tpl.updateTemplate(client, tid, { active: false });
      const sync = await tpl.syncFutureRoutes(client, tid, { actor: req.user.username });
      removals = await tpl.removalNotifications(client, template.name, sync.removed);
      return { template, sync: syncSummary(sync) };
    });
    if (res.statusCode === 200) await renotify([], removals);
    return result;
  });

  // «Resincronizar»: lo mismo que al guardar, pero también pisa los
  // recorridos editados a mano para un día ({ force: false } los respeta).
  router.post("/:id/sync", writeGuard, async (req, res) => {
    const tid = id(req.params.id); if (!tid) return res.status(400).json({ ok: false, error: "id inválido" });
    const force = req.body?.force !== false;
    let ids = [], removals = [];
    const result = await withTx(res, async (client) => {
      const sync = await tpl.syncFutureRoutes(client, tid, { actor: req.user.username, force });
      ids = sync.renotify;
      removals = await tpl.removalNotifications(client, (await tpl.getTemplate(client, tid)).name, sync.removed);
      return { sync: syncSummary(sync) };
    });
    if (res.statusCode === 200) {
      await generateHorizonBestEffort(req.user.username);
      await renotify(ids, removals);
    }
    return result;
  });

  return router;
}

module.exports = createRouter;