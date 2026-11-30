// finance_access sobre PUT /clientes/:storeId/envios/:lightdataId/override —
// HTTP real contra un Express mínimo montando el router real (mismo patrón
// que liquidacionesRoutesExport.test.js). Se saltea entero sin DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { withRoleUser } = require("./helpers/roleUser");
const { verifyToken } = require("../auth/middleware");
const LegacyLiquidaciones = require("../legacy/liquidaciones/liquidaciones.routes");
const { resolvePeriod, argentinaNowParts } = require("../legacy/performance/performance.periods");

let dbAvailable = true;
let server;
let base;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const app = express();
  app.use(express.json());
  app.use("/v1/liquidaciones", verifyToken, LegacyLiquidaciones);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
  await pool.end();
});

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}

async function withFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const legacyName = `TEST OVERRIDE HTTP ${stamp}`;
  const envioId = 890000000 + (stamp % 100000);
  let storeId;
  try {
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, $2) RETURNING id`, [legacyName, tariffRow.rows[0].id]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [legacyName, storeId]);
    const period = resolvePeriod("current_week");
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, legacyName, "1000", `${period.from}T12:00:00.000Z`, "TEST-OVERRIDE-HTTP", "MercadoLibre"]
    );
    await fn({ storeId, envioId });
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
  }
}

function sign_(role, id) {
  return sign({ id, rol: role });
}

// Admin AISLADO propio (no el user_id=1 compartido): togglear finance_access
// del admin real de desarrollo es racy cuando node:test corre archivos en
// paralelo — otro archivo puede restaurarlo antes de que este request salga
// (causa real de los "1 fail" intermitentes vistos en corridas anteriores).
async function withUnauthorizedAdmin(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `test-no-finance-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, FALSE, FALSE, FALSE, FALSE)`, [userId]);
  try {
    await fn(userId);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
}

test("PUT override - ADMIN sin finance_access -> 403", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    await withUnauthorizedAdmin(t, async (userId) => {
      const token = sign_("ADMIN", userId);
      const res = await fetch(`${base}/v1/liquidaciones/clientes/${storeId}/envios/${envioId}/override`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ manual_price: 100, force_turbo: false }),
      });
      assert.equal(res.status, 403);
    });
  });
});

test("PUT override - DRIVER -> 403", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    await withRoleUser("DRIVER", async (id) => {
      const res = await fetch(`${base}/v1/liquidaciones/clientes/${storeId}/envios/${envioId}/override`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${sign_("DRIVER", id)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ manual_price: 100, force_turbo: false }),
      });
      assert.equal(res.status, 403);
    });
  });
});

test("PUT override - SELLER -> 403", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    await withRoleUser("SELLER", async (id) => {
      const res = await fetch(`${base}/v1/liquidaciones/clientes/${storeId}/envios/${envioId}/override`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${sign_("SELLER", id)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ manual_price: 100, force_turbo: false }),
      });
      assert.equal(res.status, 403);
    });
  });
});

test("PUT override - ADMIN CON finance_access -> 200, refleja el override en la respuesta inmediatamente", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    const token = sign_("ADMIN", 1);
    const res = await fetch(`${base}/v1/liquidaciones/clientes/${storeId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manual_price: 4200, force_turbo: false, observation: "Corrección Saglietti" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const row = body.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
    assert.equal(row.manual_price, 4200);
    assert.equal(row.final_price, 4200);
    // El resumen del cliente también debe reflejar el nuevo total de inmediato.
    assert.equal(body.summary.total, 4200);
  });
});

test("PUT override - double_price=true se refleja en la respuesta inmediatamente (×2)", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    const token = sign_("ADMIN", 1);
    const res = await fetch(`${base}/v1/liquidaciones/clientes/${storeId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ force_turbo: true, double_price: true }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    const row = body.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
    assert.equal(row.is_turbo, true);
    assert.equal(row.is_double, true);
  });
});

test("PUT override - manual_price inválido (negativo) -> 400", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    const token = sign_("ADMIN", 1);
    const res = await fetch(`${base}/v1/liquidaciones/clientes/${storeId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manual_price: -50, force_turbo: false }),
    });
    assert.equal(res.status, 400);
  });
});

test("PUT override - storeId ajeno al envío real -> 400 STORE_MISMATCH, vía HTTP", async (t) => {
  await withFixture(t, async ({ storeId, envioId }) => {
    const token = sign_("ADMIN", 1);
    const res = await fetch(`${base}/v1/liquidaciones/clientes/${storeId + 1}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manual_price: 100, force_turbo: false }),
    });
    assert.equal(res.status, 400);
  });
});

// --- Corrección Operativa del Delivery: propagación Clientes <-> Choferes --
// (ver informe "LYNX — Corrección Operativa del Delivery + Auditoría Premio
// Elite", Parte 1): antes, un CP corregido desde Clientes vivía en una fila
// propia (store_id) de legacy_delivery_financial_overrides, invisible para
// Choferes (driver_id) del MISMO envío. Ahora delivery_operational_correction
// es una única fila por lightdata_id — una corrección hecha desde CUALQUIER
// lado tiene que ser visible del otro, de inmediato, sin ningún paso manual.
test("Corrección Operativa - CP y dirección corregidos desde Clientes son visibles de inmediato desde Choferes (mismo envío)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const legacyName = `TEST PROPAGACION ${stamp}`;
  const driverUsername = `testpropag${stamp}`;
  const envioId = 891000000 + (stamp % 100000);
  let storeId, driverId, userId;
  try {
    const storeTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const driverTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, $2) RETURNING id`, [legacyName, storeTariff.rows[0].id]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [legacyName, storeId]);
    const bcrypt = require("bcryptjs");
    const hash = await bcrypt.hash("x", 4);
    const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`u_${driverUsername}`, `${driverUsername}@test.local`, hash]);
    userId = u.rows[0].id;
    const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id) VALUES ($1,$2,$3) RETURNING id`, [userId, driverUsername, driverTariff.rows[0].id]);
    driverId = d.rows[0].id;

    // La segunda mitad de este test hace una escritura DIRECTA del lado
    // Driver (setDriverDeliveryOverride), que sí chequea el cierre
    // operativo diario (DAY_CLOSED) — a diferencia del resto de los tests
    // de este archivo (Store, que nunca lo chequea), acá hace falta un día
    // todavía abierto. period.from (el primer día de la semana) ya está
    // cerrado salvo que la suite corra un viernes — ver auditoría Fase 1.4.
    // HOY siempre está dentro del período correcto por definición.
    const todayKey = argentinaNowParts().dateKey;
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, direccion, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [envioId, legacyName, driverUsername, null, "Dirección original LightData", `${todayKey}T12:00:00.000Z`, "TEST-PROPAGACION", "MercadoLibre"]
    );

    // Corrección hecha desde Clientes (Store): CP + dirección.
    const token = sign_("ADMIN", 1);
    const res = await fetch(`${base}/v1/liquidaciones/clientes/${storeId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ postal_code_override: "1001", direccion_override: "Dirección corregida desde Clientes" }),
    });
    assert.equal(res.status, 200);

    // Debe verse EXACTAMENTE igual desde Choferes, sin ningún paso extra.
    const driverService = require("../legacy/driverLiquidaciones/driverLiquidaciones.service");
    const driverDetail = await driverService.getDriverDetail(driverId);
    const driverRow = driverDetail.deliveries.find((d2) => String(d2.lightdata_id) === String(envioId));
    assert.ok(driverRow, "el envío corregido tiene que aparecer en el detalle del Driver");
    assert.equal(driverRow.cp, "1001", "el CP corregido desde Clientes se ve en Choferes");
    assert.equal(driverRow.direccion, "Dirección corregida desde Clientes", "la dirección corregida desde Clientes se ve en Choferes");
    assert.equal(driverRow.has_postal_code_override, true);
    assert.equal(driverRow.has_direccion_override, true);

    // Y en reversa: una corrección hecha desde Choferes tiene que verse desde Clientes.
    const driverRes = await driverService.setDriverDeliveryOverride({
      driverId,
      lightdataId: envioId,
      manualPrice: null,
      forceTurbo: false,
      doublePrice: false,
      postalCodeOverride: "1600",
      direccionOverride: "Dirección re-corregida desde Choferes",
      observation: null,
      actorId: 1,
    });
    assert.equal(driverRes.ok, true);

    const storeService = require("../legacy/liquidaciones/liquidaciones.service");
    const storeDetail = await storeService.getClienteDetail(storeId);
    const storeRow = storeDetail.deliveries.find((d2) => String(d2.lightdata_id) === String(envioId));
    assert.equal(storeRow.cp, "1600", "el CP re-corregido desde Choferes se ve en Clientes");
    assert.equal(storeRow.direccion, "Dirección re-corregida desde Choferes", "la dirección re-corregida desde Choferes se ve en Clientes");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
  }
});
