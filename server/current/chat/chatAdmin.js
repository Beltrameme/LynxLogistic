// Configuración del chat interno para el panel. Se monta en /v2/chat/admin
// con verifyToken adelante, ANTES de /v2/chat. Salvo /me y /assignments, todo
// es del Administrador Total (lo valida chatAdminService). Las asignaciones,
// el Administrador Total y quien él habilite (chatAssignments.js).
//
//   GET    /me                        { admin_total, is_team, can_configure, can_assign }
//   GET    /roles                     { roles: { team, broadcast, assign }, team_fallback, team_ids }
//   POST   /roles/:role               { user_ids } → { added }       :role = team | broadcast | assign
//   DELETE /roles/:role/:userId       → { removed }
//   GET    /users?q=                  usuarios internos activos, para sumarlos a un permiso
//   GET    /settings                  PUT /settings { retention_days: { driver?, store?, direct? } }   (días o null)
//   GET    /archive                   GET /archive/conversations/:id/messages
//   GET    /assignments               { people: [{ id, name, stores, zones, drivers }], unassigned: { chats, stores, drivers } }
//   PUT    /assignments/:userId       { store_ids?, zone_ids?, driver_ids? } reemplaza lo de esa persona (driver_ids = driver_data.id)
//   GET    /assignments/options?type=store|zone|driver&q=   para elegir qué asignar

const express = require("express");
const { allowRoles } = require("../../auth/roles");
const svc = require("./chatAdminService");
const assignments = require("./chatAssignments");
const { fail } = require("./chat");

const id = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

function createRouter({ pool }) {
  const router = express.Router();
  router.use(allowRoles("ADMIN"));

  const h = (fn) => async (req, res) => {
    for (const k of ["id", "userId"]) {
      if (req.params[k] != null && !id(req.params[k])) return res.status(400).json({ ok: false, error: "id inválido", code: "BAD_VALUE" });
    }
    try { res.json({ ok: true, ...(await fn(req, id(req.params.id), id(req.params.userId))) }); }
    catch (err) { fail(res, err, "/v2/chat/admin"); }
  };
  const u = (req) => req.user.id;

  router.get("/me", h(async (req) => svc.me(pool, u(req))));

  router.get("/roles", h(async (req) => svc.listRoles(pool, u(req))));
  router.post("/roles/:role", h(async (req) => svc.addRole(pool, u(req), req.params.role, req.body)));
  router.delete("/roles/:role/:userId", h(async (req, _id, mid) => svc.removeRole(pool, u(req), req.params.role, mid)));
  router.get("/users", h(async (req) => ({ users: await svc.searchUsers(pool, u(req), req.query.q) })));

  router.get("/settings", h(async (req) => svc.getSettings(pool, u(req))));
  router.put("/settings", h(async (req) => svc.updateSettings(pool, req.user, req.body)));

  router.get("/archive", h(async (req) => ({ conversations: await svc.archiveConversations(pool, u(req)) })));
  router.get("/archive/conversations/:id/messages", h(async (req, cid) => ({ messages: await svc.archiveMessages(pool, u(req), cid) })));

  router.get("/assignments", h(async (req) => assignments.listAssignments(pool, u(req))));
  router.get("/assignments/options", h(async (req) => assignments.options(pool, u(req), req.query.type, req.query.q)));
  router.put("/assignments/:userId", h(async (req, _id, target) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const out = await assignments.setAssignments(client, u(req), target, req.body);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally { client.release(); }
  }));

  return router;
}

module.exports = { createRouter };
