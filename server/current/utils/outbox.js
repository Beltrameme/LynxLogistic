// Avisos que se mandan DESPUÉS de confirmar la transacción. Un servicio que
// escribe dentro de un BEGIN no debería mandar el push ahí adentro: si el
// COMMIT falla, el chofer ya recibió el aviso de algo que no existe (y quien
// espera el candado espera también las llamadas a Expo).
//
//   const box = outbox({ notify, notifyAdmins });
//   ... servicio(client, { notify: box.notify, notifyAdmins: box.notifyAdmins }) ...
//   COMMIT; await box.flush();     (ROLLBACK: box.discard())
//
// También acepta la lista `notifications` que devuelven los servicios
// nuevos: [{ userId, message }] o [{ admins: true, message }].

function outbox({ notify = null, notifyAdmins = null } = {}) {
  let jobs = [];
  const box = {
    notify: notify ? async (...args) => { jobs.push(() => notify(...args)); } : null,
    notifyAdmins: notifyAdmins ? async (...args) => { jobs.push(() => notifyAdmins(...args)); } : null,
    add(list) {
      for (const n of Array.isArray(list) ? list : []) {
        if (n?.admins) { if (notifyAdmins) jobs.push(() => notifyAdmins(n.message)); }
        else if (n?.userId && notify) jobs.push(() => notify(n.userId, n.message));
      }
    },
    async flush() {
      const pending = jobs;
      jobs = [];
      for (const job of pending) {
        try { await job(); } catch (err) { console.error("[aviso] falló:", err?.message ?? err); }
      }
    },
    discard() { jobs = []; },
    get size() { return jobs.length; },
  };
  return box;
}

module.exports = { outbox };
