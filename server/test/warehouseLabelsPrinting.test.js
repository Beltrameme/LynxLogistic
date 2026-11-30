// Impresión de etiquetas Lynx desde el depósito (GET/POST /v2/warehouse/
// deliveries/:id/label[.svg]) -- mismo patrón HTTP real que
// deliveryLabelsPrinting.test.js (Admin) y storeExternalApi.test.js
// (External API). Alcance puntual: confirmar que Warehouse respeta
// cantidad_bultos (fix "LYNX — cambio mínimo External API/etiquetas,
// warehouse + multi-bulto") usando EXACTAMENTE la misma labelFor()/
// LabelData que las otras dos puertas -- no hay generador ni lógica de
// bultos propia acá.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehouseRoutes = require("../current/warehouse/warehouse");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;
let warehouseToken;

const created = { deliveryIds: [], userIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

async function crearDelivery({ cantidadBultos = 1, nombreDestinatario = "Destinatario Test" }) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen, cantidad_bultos)
     VALUES ('manual', $1, 'Calle Test 123', '1001', 'CABA', NULL, 'particular', $2) RETURNING id`,
    [nombreDestinatario, cantidadBultos]
  );
  const id = rows[0].id;
  created.deliveryIds.push(id);
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex) VALUES ($1, 'Pendiente', NOW())`,
    [id]
  );
  return id;
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const stamp = Date.now() + Math.random();
  const username = `test-warehouse-labels-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,false,false,true,false)`,
    [userId]
  );
  warehouseToken = jwt.sign({ id: userId, username, rol: "ADMIN", active: true }, JWT_SECRET);

  const app = express();
  app.use(express.json());
  app.use("/v2/warehouse", verifyToken, warehouseRoutes);

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    }
    if (created.userIds.length) {
      await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    }
    await pool.end();
  }
});

test("POST /v2/warehouse/deliveries/:id/label: 1 bulto -> 1 SVG, sin badge de bulto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({ cantidadBultos: 1 });

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/label`, {
    method: "POST",
    headers: authHeaders(warehouseToken),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.label.cantidad_bultos, 1);
  assert.equal(json.label.svgs.length, 1);
  assert.doesNotMatch(json.label.svgs[0], /BULTO/);
});

test("Etapa C: la reimpresión del depósito no deja el envío «en preparación»", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({ cantidadBultos: 1 });
  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/label`, { method: "POST", headers: authHeaders(warehouseToken) });
  assert.equal(res.status, 200);
  const { rows } = await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [id]);
  assert.equal(rows[0]?.label_printed_at ?? null, null);
});

test("POST /v2/warehouse/deliveries/:id/label: cantidad_bultos=3 -> 3 SVG, mismo lynx_code en los 3", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({ cantidadBultos: 3, nombreDestinatario: "Multi Bulto Warehouse" });

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/label`, {
    method: "POST",
    headers: authHeaders(warehouseToken),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  const label = json.label;
  assert.equal(label.cantidad_bultos, 3);
  assert.equal(label.svgs.length, 3);
  assert.match(label.svgs[0], /BULTO 1\/3/);
  assert.match(label.svgs[1], /BULTO 2\/3/);
  assert.match(label.svgs[2], /BULTO 3\/3/);
  assert.ok(label.svgs.every((s) => s.includes(label.code)), "las 3 etiquetas comparten el mismo lynx_code");
});

test("GET /v2/warehouse/deliveries/:id/label.svg: sin ?bulto= sirve el bulto 1 (compatibilidad)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({ cantidadBultos: 3, nombreDestinatario: "Multi Bulto Warehouse 2" });

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/label.svg`, { headers: authHeaders(warehouseToken) });
  const svg = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.match(svg, /BULTO 1\/3/);
});

test("GET /v2/warehouse/deliveries/:id/label.svg?bulto=N: sirve el bulto pedido, consistente con Admin/External", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({ cantidadBultos: 3, nombreDestinatario: "Multi Bulto Warehouse 3" });

  for (const bulto of [1, 2, 3]) {
    const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/label.svg?bulto=${bulto}`, {
      headers: authHeaders(warehouseToken),
    });
    const svg = await res.text();
    assert.equal(res.status, 200);
    assert.match(svg, new RegExp(`BULTO ${bulto}/3`));
  }
});

test("GET /v2/warehouse/deliveries/:id/label.svg?bulto= fuera de rango: se recorta al último bulto válido", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({ cantidadBultos: 2, nombreDestinatario: "Multi Bulto Warehouse 4" });

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/label.svg?bulto=99`, { headers: authHeaders(warehouseToken) });
  const svg = await res.text();
  assert.equal(res.status, 200);
  assert.match(svg, /BULTO 2\/2/);
});

test("seguridad: sin token es rechazado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({});
  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/label.svg`);
  assert.equal(res.status, 401);
});
