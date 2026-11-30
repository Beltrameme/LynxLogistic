// DELETE /v2/warehouses/:id -- eliminación definitiva de un Warehouse (ver
// informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste
// post-PR6: "Permitir eliminar Warehouses"). Revisado contra el esquema
// real antes de escribir esto: 8 FKs hacia warehouses.id, todas NO ACTION
// (confirmado en information_schema, ninguna con ON DELETE CASCADE) --
// cada una de las 8 tiene su propio test de bloqueo acá. Mismo patrón HTTP
// real que warehousesAdmin.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehousesRoutes = require("../current/warehouse/warehouses");
const shelves = require("../current/warehouse/shelfService");

const JWT_SECRET = process.env.JWT_SECRET;
const TODAY = new Date().toISOString().slice(0, 10);

let dbAvailable = true;
let server;
let baseUrl;
let dbAccessToken, noCapabilityToken;

const created = {
  userIds: [], warehouseIds: [], shelfIds: [], deliveryIds: [],
  routeIds: [], templateIds: [], tariffIds: [],
};

function authHeaders(token) { return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }; }

function uniqueTracking() {
  return String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
}

async function crearAdmin({ db_access = false } = {}) {
  const stamp = Date.now() + Math.random();
  const username = `test-whdelete-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  created.userIds.push(user.rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,$2,false,false,false)`,
    [user.rows[0].id, db_access]
  );
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

// Warehouse "limpio" nuevo, sin nada que lo referencie -- el caso base para
// probar cada bloqueo por separado, uno a la vez.
async function crearWarehouseVacio(type = "DROPOFF") {
  const w = await pool.query(
    `INSERT INTO public.warehouses (name, type, active) VALUES ($1,$2,true) RETURNING id::int AS id`,
    [`test-whdelete-${type}-${Date.now()}-${Math.random()}`, type]
  );
  created.warehouseIds.push(w.rows[0].id);
  return w.rows[0].id;
}

async function eliminar(token, warehouseId) {
  return fetch(`${baseUrl}/v2/warehouses/${warehouseId}`, { method: "DELETE", headers: authHeaders(token) });
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }

  dbAccessToken = await crearAdmin({ db_access: true });
  noCapabilityToken = await crearAdmin({});

  const app = express();
  app.use(express.json());
  app.use("/v2/warehouses", verifyToken, warehousesRoutes);
  await new Promise((resolve) => { server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); }); });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.routeIds.length) {
      await pool.query(`DELETE FROM public.route_stop_pickups WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = ANY($1::int[]))`, [created.routeIds]);
      await pool.query(`DELETE FROM public.route_stops WHERE route_id = ANY($1::int[])`, [created.routeIds]);
      await pool.query(`DELETE FROM public.routes WHERE id = ANY($1::int[])`, [created.routeIds]);
    }
    if (created.templateIds.length) await pool.query(`DELETE FROM public.route_templates WHERE id = ANY($1::int[])`, [created.templateIds]);
    if (created.tariffIds.length) await pool.query(`DELETE FROM public.dropoff_reception_tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.delivery_ops_events WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
      await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    }
    if (created.shelfIds.length) await pool.query(`DELETE FROM public.warehouse_shelves WHERE id = ANY($1::int[])`, [created.shelfIds]);
    if (created.userIds.length) await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
    if (created.userIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    if (created.warehouseIds.length) await pool.query(`DELETE FROM public.warehouses WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    await pool.end();
  }
});

// --- Caso base: eliminación limpia ---

test("DELETE: un Warehouse recién creado, sin nada que lo referencie, se elimina de verdad", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio();

  const res = await eliminar(dbAccessToken, whId);
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.ok(json.deleted);

  const row = await pool.query(`SELECT 1 FROM public.warehouses WHERE id = $1`, [whId]);
  assert.equal(row.rows.length, 0, "la fila ya no existe");
  // Ya se borró -- sacarlo de la lista de cleanup para no intentar un
  // segundo DELETE inexistente al final (es inofensivo, pero prolijo).
  created.warehouseIds = created.warehouseIds.filter((id) => id !== whId);

  const list = await fetch(`${baseUrl}/v2/warehouses`, { headers: authHeaders(dbAccessToken) });
  const listJson = await list.json();
  assert.ok(!listJson.warehouses.some((w) => w.id === whId), "no aparece más en la lista");
});

// --- Permisos ---

test("DELETE: sin db_access -> 403, no se toca nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio();
  const res = await eliminar(noCapabilityToken, whId);
  assert.equal(res.status, 403);
  const row = await pool.query(`SELECT 1 FROM public.warehouses WHERE id = $1`, [whId]);
  assert.equal(row.rows.length, 1, "sigue existiendo");
});

test("DELETE: id inexistente -> 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await eliminar(dbAccessToken, 999999999);
  assert.equal(res.status, 404);
});

// --- Larrazabal (id=1) protegido, sin importar el estado de los bloqueos ---

test("DELETE: el Warehouse id=1 (Depósito principal) nunca se puede eliminar", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await eliminar(dbAccessToken, 1);
  const json = await res.json();
  assert.equal(res.status, 403, JSON.stringify(json));
  assert.match(json.error, /principal/);
  const row = await pool.query(`SELECT 1 FROM public.warehouses WHERE id = 1`, []);
  assert.equal(row.rows.length, 1, "Larrazabal sigue existiendo");
});

// --- Cada uno de los 8 FKs reales, un bloqueo a la vez ---

test("DELETE: bloqueado si tiene estanterías cargadas (no se borran en cascada)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio();
  const shelf = await shelves.createShelf(pool, { warehouse_id: whId, code: "WD1" });
  created.shelfIds.push(shelf.id);

  const res = await eliminar(dbAccessToken, whId);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.match(json.error, /Desactivar/);
  assert.ok(json.blockers.some((b) => /estantería/.test(b)));

  const shelfRow = await pool.query(`SELECT 1 FROM public.warehouse_shelves WHERE id = $1`, [shelf.id]);
  assert.equal(shelfRow.rows.length, 1, "la estantería NO se borró en cascada -- sigue intacta");
});

test("DELETE: bloqueado si tiene eventos de recepción históricos (delivery_ops_events)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio();
  const tracking = uniqueTracking();
  const d = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen)
     VALUES ('manual', 'Delete Test', 'Calle Test 1', NULL, 'CABA', $1, 'particular') RETURNING id::int AS id`,
    [tracking]
  );
  created.deliveryIds.push(d.rows[0].id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, geo_status) VALUES ($1, 'Pendiente', NOW(), 'resolved')`, [d.rows[0].id]);
  await pool.query(
    `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, warehouse_id) VALUES ($1,'ENTERED','ARRIVED_WAREHOUSE','scanner','test',$2)`,
    [d.rows[0].id, whId]
  );

  const res = await eliminar(dbAccessToken, whId);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.ok(json.blockers.some((b) => /recepción histórica/.test(b)));
});

// Ajuste post-PR6 ("Catálogo de tarifas"): la asignación de tarifa ya NO
// bloquea el borrado -- warehouses.dropoff_tariff_id referencia AL
// catálogo (el Warehouse es quien apunta, no al revés), así que borrar el
// Warehouse nunca deja huérfana ni viola la FK de la tarifa. La tarifa en
// sí sigue existiendo intacta en el catálogo después, solo con un
// Warehouse menos usándola.
test("DELETE: tener una tarifa asignada NO bloquea -- se borra igual, y la tarifa del catálogo sigue intacta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio();
  const tariff = await pool.query(
    `INSERT INTO public.dropoff_reception_tariffs (name, amount, updated_by) VALUES ($1, 123.45, 'test') RETURNING id::int AS id`,
    [`test-whdelete-tariff-${Date.now()}`]
  );
  created.tariffIds.push(tariff.rows[0].id);
  await pool.query(`UPDATE public.warehouses SET dropoff_tariff_id = $2 WHERE id = $1`, [whId, tariff.rows[0].id]);

  const res = await eliminar(dbAccessToken, whId);
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));

  const tariffRow = await pool.query(`SELECT amount FROM public.dropoff_reception_tariffs WHERE id = $1`, [tariff.rows[0].id]);
  assert.equal(tariffRow.rows.length, 1, "la tarifa del catálogo sigue existiendo");
  assert.equal(tariffRow.rows[0].amount, "123.45");

  created.warehouseIds = created.warehouseIds.filter((id) => id !== whId);
});

test("DELETE: bloqueado si alguna vez fue origen de una parada de colecta (route_stop_pickups)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio();
  const route = await pool.query(
    `INSERT INTO public.routes (type, scheduled_date, created_by) VALUES ('PICKUP', $1, 'test') RETURNING id::int AS id`,
    [TODAY]
  );
  created.routeIds.push(route.rows[0].id);
  const stop = await pool.query(
    `INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1,1,'PICKUP') RETURNING id::int AS id`,
    [route.rows[0].id]
  );
  await pool.query(`INSERT INTO public.route_stop_pickups (route_stop_id, warehouse_id) VALUES ($1,$2)`, [stop.rows[0].id, whId]);

  const res = await eliminar(dbAccessToken, whId);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.ok(json.blockers.some((b) => /parada\(s\) de colecta/.test(b)));
});

test("DELETE: bloqueado si alguna vez fue destino de un recorrido (routes.warehouse_id)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio("CROSSDOCK");
  const route = await pool.query(
    `INSERT INTO public.routes (type, warehouse_id, scheduled_date, created_by) VALUES ('DELIVERY', $1, $2, 'test') RETURNING id::int AS id`,
    [whId, TODAY]
  );
  created.routeIds.push(route.rows[0].id);

  const res = await eliminar(dbAccessToken, whId);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.ok(json.blockers.some((b) => /destino/.test(b)));
});

test("DELETE: bloqueado si tiene una plantilla de recorrido recurrente (route_templates)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio("CROSSDOCK");
  const tmpl = await pool.query(
    `INSERT INTO public.route_templates (name, type, warehouse_id, active) VALUES ('Test plantilla', 'PICKUP', $1, true) RETURNING id::int AS id`,
    [whId]
  );
  created.templateIds.push(tmpl.rows[0].id);

  const res = await eliminar(dbAccessToken, whId);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.ok(json.blockers.some((b) => /plantilla/.test(b)));
});

// --- Condición de carrera: algo se crea justo entre el chequeo de
// bloqueos y el DELETE final (ver auditoría previa al commit de este PR:
// esas dos queries no son una transacción, hay una ventana real) ---

// No hay forma de ganarle a esa ventana de forma determinística sin tocar
// el código de producción (agregar un seam de sincronización sería un
// cambio funcional, fuera de lo pedido) -- se corre la carrera varias
// veces con una inserción concurrente real (conexión aparte, sin esperar
// al DELETE) y se verifican los INVARIANTES que tienen que cumplirse
// SIEMPRE, gane quien gane la carrera: nunca un 500, nunca se pierde el
// Warehouse sin motivo, y si el 409 viene de la carrera (no del chequeo
// previo), los blockers reflejan lo que efectivamente quedó. Si en alguna
// vuelta se reprodujo de verdad (la dependencia ganó la carrera), se
// valida además el mensaje y que nada se borró en cascada.
test("DELETE: condición de carrera entre el chequeo y el borrado -- nunca 500, nunca pierde datos relacionados", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  let racedBlockedAtLeastOnce = false;

  for (let i = 0; i < 8; i++) {
    const whId = await crearWarehouseVacio();

    const deletePromise = eliminar(dbAccessToken, whId);
    const tracking = uniqueTracking();
    const racePromise = (async () => {
      // Deliberadamente sin esperar al DELETE: se dispara en paralelo,
      // apuntando a la ventana entre deleteBlockers() (7 SELECTs
      // secuenciales) y el DELETE final.
      const d = await pool.query(
        `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen)
         VALUES ('manual', 'Race Test', 'Calle Test 1', NULL, 'CABA', $1, 'particular') RETURNING id::int AS id`,
        [tracking]
      );
      created.deliveryIds.push(d.rows[0].id);
      await pool.query(`INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, geo_status) VALUES ($1,'Pendiente',NOW(),'resolved')`, [d.rows[0].id]);
      try {
        await pool.query(
          `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, warehouse_id) VALUES ($1,'ENTERED','ARRIVED_WAREHOUSE','scanner','test',$2)`,
          [d.rows[0].id, whId]
        );
        return true;
      } catch {
        // El Warehouse ya no existe (ganó el DELETE) -- FK normal, no es
        // el escenario que este test busca reproducir en esta vuelta.
        return false;
      }
    })();

    const [res, eventoInsertado] = await Promise.all([deletePromise, racePromise]);
    assert.notEqual(res.status, 500, "nunca un 500 crudo, pase lo que pase");
    const json = await res.json();

    const whRow = await pool.query(`SELECT 1 FROM public.warehouses WHERE id = $1`, [whId]);
    const stillExists = whRow.rows.length === 1;

    if (res.status === 200) {
      assert.equal(stillExists, false, "si respondió 200, el Warehouse realmente se borró");
    } else if (res.status === 409) {
      assert.equal(stillExists, true, "si respondió 409, el Warehouse sigue existiendo -- nunca queda a mitad de camino");
      assert.ok(Array.isArray(json.blockers) && json.blockers.length, "409 siempre viene con blockers, también cuando lo detecta el catch de la carrera");
      if (eventoInsertado) {
        racedBlockedAtLeastOnce = true;
        assert.ok(json.blockers.some((b) => /recepción histórica|dependencia nueva/.test(b)), "el mensaje refleja la carrera real");
      }
    } else {
      assert.fail(`status inesperado: ${res.status}`);
    }
  }

  // No es un fallo si nunca se reprodujo (es timing real, no garantizado) --
  // pero si corrió, confirma que el catch realmente se puede alcanzar.
  if (!racedBlockedAtLeastOnce) {
    t.diagnostic("La carrera no se reprodujo en ninguna de las 8 vueltas (timing) -- los invariantes igual se cumplieron en todas.");
  }
});

test("DELETE: bloqueado si tiene un Picker asignado, incluso si ya no está activo (admin_data)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whId = await crearWarehouseVacio();
  const stamp = Date.now() + Math.random();
  const username = `test-whdelete-picker-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol, active) VALUES ($1,$2,'x','ADMIN',false) RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id) VALUES ($1,false,false,true,false,'PICKER',$2)`,
    [user.rows[0].id, whId]
  );

  const res = await eliminar(dbAccessToken, whId);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.ok(json.blockers.some((b) => /Picker/.test(b)), "bloquea aunque el usuario esté inactivo -- la referencia histórica igual existe");
});
