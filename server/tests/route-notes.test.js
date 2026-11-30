// Observación del chofer en una parada (route_stops.driver_notes) y lo que se
// agrega a la lectura de las paradas (driver_notes, status_ml). Sin base: un
// Postgres simulado que guarda el estado de una parada.
//
//   node --test tests/route-notes.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const svc = require("../current/routes/routeService");

// Recorrido 158 del chofer 7 con la parada 604 (nota del sistema ya escrita) y un envío.
function fakeDb({ route = {}, stop = {}, deliveries = null } = {}) {
  const r = { id: 158, type: "DELIVERY", status: "IN_PROGRESS", driver_id: 7, ...route };
  const s = {
    id: 604, route_id: 158, sequence: 1, type: "DELIVERY", status: "PENDING", arrived_at: null, started_at: null, completed_at: null,
    notes: "escaneado por el chofer", driver_notes: null, driver_notes_at: null, driver_notes_by: null, ...stop,
  };
  const updates = [];
  const log = [];
  const db = {
    stop: s, updates, log,
    async query(sql, params = []) {
      log.push(sql.replace(/\s+/g, " ").trim());
      if (/^SELECT route_id FROM public\.route_stops WHERE id = \$1/.test(sql)) return { rows: params[0] === s.id ? [{ route_id: s.route_id }] : [] };
      if (/FROM public\.routes WHERE id = \$1 FOR UPDATE/.test(sql)) return { rows: [] };
      if (/FROM public\.route_stops rs JOIN public\.routes r ON r\.id = rs\.route_id\s+WHERE rs\.id = \$1 FOR UPDATE OF rs/.test(sql)) {
        if (params[0] !== s.id) return { rows: [] };
        return { rows: [{ ...s, route_type: r.type, route_status: r.status, driver_id: r.driver_id }] };
      }
      if (/^\s*UPDATE public\.route_stops SET driver_notes/.test(sql)) {
        updates.push({ sql, params });
        if (/notes = /.test(sql.replace(/driver_notes(_at|_by)? = /g, ""))) throw new Error("tocó notes del sistema");
        if (s.driver_notes === params[1]) return { rowCount: 0, rows: [] };
        Object.assign(s, { driver_notes: params[1], driver_notes_at: new Date(), driver_notes_by: params[2] });
        return { rowCount: 1, rows: [] };
      }
      if (/FROM public\.route_stops rs\s+LEFT JOIN public\.route_stop_pickups/.test(sql)) {
        const cols = ["driver_notes", "driver_notes_at", "driver_notes_by"].filter((c) => new RegExp(`rs\\.${c}\\b`).test(sql));
        const row = { id: s.id, route_id: s.route_id, sequence: s.sequence, type: s.type, status: s.status, notes: s.notes };
        for (const c of cols) row[c] = s[c];
        return { rows: [row] };
      }
      if (/FROM public\.route_stop_deliveries rsd/.test(sql)) {
        // Una fila por envío: status_ml sale de delivery_status de ESE envío.
        const rows = (deliveries ?? [{ delivery_id: 1, ops_status: "OUT_FOR_DELIVERY", status_ml: "not_delivered" }]).map((d) => {
          const row = { route_stop_id: s.id, delivery_id: d.delivery_id, ops_status: d.ops_status };
          if (/ds\.status_ml/.test(sql)) row.status_ml = d.status_ml;
          return row;
        });
        return { rows };
      }
      return { rows: [] };
    },
  };
  return db;
}

const save = (db, notes, opts = {}) => svc.saveDriverNotes(db, opts.routeId ?? 158, opts.stopId ?? 604, notes, { actor: "chofer.a", driverId: opts.driverId ?? 7 });

test("guarda la observación del chofer y responde la parada con ella (sin tocar la nota del sistema)", async () => {
  const db = fakeDb();
  const stop = await save(db, "  Portón verde, tocar timbre 2  ");
  assert.equal(stop.driver_notes, "Portón verde, tocar timbre 2");
  assert.equal(stop.driver_notes_by, "chofer.a");
  assert.ok(stop.driver_notes_at instanceof Date);
  assert.equal(stop.notes, "escaneado por el chofer", "notes del sistema intacta");
  assert.equal(db.stop.notes, "escaneado por el chofer");
});

test("editar reemplaza; vacío o null la borra (NULL)", async () => {
  const db = fakeDb();
  await save(db, "primera");
  assert.equal((await save(db, "segunda")).driver_notes, "segunda");
  assert.equal((await save(db, "   ")).driver_notes, null);
  await save(db, "otra vez");
  assert.equal((await save(db, null)).driver_notes, null);
});

test("idempotente: el mismo texto no vuelve a escribir (ni quién ni cuándo)", async () => {
  const db = fakeDb();
  await save(db, "Portón verde");
  const at = db.stop.driver_notes_at;
  const again = await save(db, "Portón verde");
  assert.equal(again.driver_notes, "Portón verde");
  assert.equal(db.stop.driver_notes_at, at);
  assert.match(db.updates[1].sql, /driver_notes IS DISTINCT FROM \$2/);
});

test("autorización: otro chofer → 403; parada de otro recorrido o inexistente → 404", async () => {
  await assert.rejects(save(fakeDb(), "x", { driverId: 99 }), (e) => e.statusCode === 403);
  await assert.rejects(save(fakeDb(), "x", { routeId: 159 }), (e) => e.statusCode === 404);
  await assert.rejects(save(fakeDb(), "x", { stopId: 999 }), (e) => e.statusCode === 404);
});

test("solo con el recorrido en curso: ASSIGNED, LOADED, COMPLETED, CANCELLED → 409 sin escribir", async () => {
  for (const status of ["ASSIGNED", "LOADED", "COMPLETED", "CANCELLED"]) {
    const db = fakeDb({ route: { status } });
    await assert.rejects(save(db, "x"), (e) => e.statusCode === 409 && e.code === "ROUTE_NOT_IN_PROGRESS", status);
    assert.equal(db.updates.length, 0, status);
  }
});

test("valida: hasta 1000 caracteres (contando emojis como uno) y solo texto", async () => {
  const ok = "a".repeat(999) + "🚪";
  assert.equal((await save(fakeDb(), ok)).driver_notes, ok);
  await assert.rejects(save(fakeDb(), "a".repeat(1001)), (e) => e.statusCode === 400 && e.code === "NOTES_TOO_LONG");
  await assert.rejects(save(fakeDb(), 123), (e) => e.statusCode === 400);
  await assert.rejects(save(fakeDb(), { texto: "x" }), (e) => e.statusCode === 400);
});

test("lectura de paradas: trae driver_notes y status_ml de cada envío, también con el recorrido cerrado", async () => {
  const db = fakeDb({ route: { status: "COMPLETED" }, stop: { status: "DONE", driver_notes: "Dejado en portería", driver_notes_by: "chofer.a" } });
  const stop = await svc.getStop(db, 604);
  assert.equal(stop.driver_notes, "Dejado en portería");
  assert.equal(stop.notes, "escaneado por el chofer");
  assert.equal(stop.deliveries[0].status_ml, "not_delivered");
});

test("status_ml es de cada envío: una parada con tres envíos en estados distintos", async () => {
  const db = fakeDb({ deliveries: [
    { delivery_id: 1, ops_status: "DELIVERED", status_ml: "delivered" },
    { delivery_id: 2, ops_status: "OUT_FOR_DELIVERY", status_ml: "shipped" },
    { delivery_id: 3, ops_status: "OUT_FOR_DELIVERY", status_ml: null },
  ] });
  const stop = await svc.getStop(db, 604);
  assert.deepEqual(stop.deliveries.map((d) => [d.delivery_id, d.status_ml]), [[1, "delivered"], [2, "shipped"], [3, null]]);
  assert.equal("status_ml" in stop, false, "la parada no tiene un status_ml propio");
});

test("contrato de la parada para Mobile: driver_notes, driver_notes_at y driver_notes_by en el guardado y en la lectura", async () => {
  const db = fakeDb();
  const saved = await save(db, "Portón verde");
  const read = await svc.getStop(db, 604);
  for (const s of [saved, read]) {
    for (const k of ["id", "route_id", "status", "notes", "driver_notes", "driver_notes_at", "driver_notes_by", "deliveries"]) assert.ok(k in s, k);
  }
  assert.deepEqual([read.driver_notes, read.driver_notes_by], ["Portón verde", "chofer.a"]);
});

test("concurrencia: traba recorrido y parada (FOR UPDATE) antes de escribir; dos guardados seguidos quedan en orden, gana el último", async () => {
  const db = fakeDb();
  await save(db, "uno");
  const lockRoute = db.log.findIndex((q) => /FROM public\.routes WHERE id = \$1 FOR UPDATE/.test(q));
  const lockStop = db.log.findIndex((q) => /FOR UPDATE OF rs/.test(q));
  const write = db.log.findIndex((q) => /^UPDATE public\.route_stops SET driver_notes/.test(q));
  assert.ok(lockRoute >= 0 && lockRoute < lockStop && lockStop < write, JSON.stringify({ lockRoute, lockStop, write }));
  await save(db, "dos");
  assert.equal((await svc.getStop(db, 604)).driver_notes, "dos");
});

test("contrato: PUT /:id/stops/:stopId/notes solo para DRIVER, con el chofer del token", () => {
  const src = fs.readFileSync(path.join(__dirname, "../current/routes/routes.js"), "utf8");
  const line = src.split(/\r?\n/).find((l) => l.includes(`"/:id/stops/:stopId/notes"`));
  assert.ok(line, "ruta registrada");
  assert.match(line, /router\.put\(.*allowRoles\("DRIVER"\)/);
  assert.match(src, /saveDriverNotes\(client, routeId, stopId, req\.body\?\.notes \?\? null, \{ actor: req\.user\.username, driverId \}\)/);
});

test("esquema: columnas en `sql` (route_stops) y delta idempotente en `migration`", () => {
  const sql = fs.readFileSync(path.join(__dirname, "../sql"), "utf8");
  const table = sql.slice(sql.indexOf("CREATE TABLE IF NOT EXISTS public.route_stops ("), sql.indexOf(");", sql.indexOf("CREATE TABLE IF NOT EXISTS public.route_stops (")));
  for (const c of ["driver_notes    TEXT", "driver_notes_at TIMESTAMPTZ", "driver_notes_by TEXT"]) assert.ok(table.includes(c), c);
  const mig = fs.readFileSync(path.join(__dirname, "../migration"), "utf8");
  for (const c of ["driver_notes    TEXT", "driver_notes_at TIMESTAMPTZ", "driver_notes_by TEXT"]) {
    assert.ok(mig.includes(`ALTER TABLE public.route_stops ADD COLUMN IF NOT EXISTS ${c};`), c);
  }
});
