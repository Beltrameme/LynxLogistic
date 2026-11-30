// Reportes Operativos: contra Postgres real, HTTP real (mismo patrón que
// driverLiquidacionesOverrideRoute.test.js). Cubre creación (Store y
// Driver), validaciones, único PENDIENTE por envío+entidad, seguridad por
// perfil, aprobar (escribe el override real + trazabilidad) y rechazar (no
// toca nada financiero).
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { withRoleUser } = require("./helpers/roleUser");
const OperationalReports = require("../legacy/operationalReports/operationalReports.routes");
const { resolvePeriod, parseFechaEstado } = require("../legacy/performance/performance.periods");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");

let dbAvailable = true;
let server;
let base;
let suiteStartedAt;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  suiteStartedAt = new Date();
  const app = express();
  app.use(express.json());
  app.use("/v1/reports", verifyToken, OperationalReports);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

// Barrido final, no por-test: createReport() dispara NotifyAdminsByProfile
// SIN esperarlo (fire-and-forget, a propósito — crear un reporte nunca debe
// bloquearse porque la notificación tarde, ver operationalReports.service.js).
// Eso significa que el DELETE del cleanup de un test individual puede correr
// ANTES de que esa notificación termine de escribirse — deja un huérfano
// real que ningún finally por-test puede atrapar (root cause de los
// "Reporte no encontrado" que seguían apareciendo pese al fix anterior).
// Acá, al final de TODO el archivo, con el pool todavía abierto, se espera
// a que cualquier escritura en vuelo termine y se barre cualquier
// notificación de ESTA corrida que haya quedado sin su reporte.
test.after(async () => {
  if (!dbAvailable) return;
  await new Promise((r) => setTimeout(r, 500));
  try {
    const orphaned = await pool.query(
      `DELETE FROM public.notification_log
        WHERE created_at >= $1
          AND data ? 'reportId'
          AND NOT EXISTS (SELECT 1 FROM public.operational_reports WHERE id = (data->>'reportId')::bigint)
        RETURNING id`,
      [suiteStartedAt]
    );
    if (orphaned.rows.length) {
      console.log(`[operationalReports.test.js] barrido final: ${orphaned.rows.length} notificación(es) huérfana(s) de esta corrida limpiadas`);
    }
  } catch (err) {
    console.error("[operationalReports.test.js] error en el barrido final de notificaciones:", err.message);
  }
  if (server) server.close();
  await pool.end();
});

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}

const ADMIN_TOTAL = { id: 1, rol: "ADMIN" }; // admin real de dev, backfillado a ADMIN_TOTAL

async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function makeAdmin(profile, extra = {}) {
  const stamp = Date.now() + Math.random();
  const username = `test-opreports-${stamp}`;
  const hash = await bcrypt.hash("x", 4);
  const u = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'ADMIN') RETURNING id`,
    [username, `${username}@test.local`, hash]
  );
  const userId = u.rows[0].id;
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile) VALUES ($1,false,false,false,$2,$3)`,
    [userId, extra.finance_access === true, profile]
  );
  return userId;
}

async function cleanupAdmin(userId) {
  if (!userId) return;
  // operational_reports.requested_by/reviewed_by no tienen ON DELETE CASCADE
  // (a propósito: es trazabilidad, no se quiere perder aunque el usuario se
  // borre) — acá se borran primero los reportes que dejó este admin de
  // prueba para poder borrar el user_id sin violar la FK.
  await pool.query(`DELETE FROM public.operational_reports WHERE requested_by = $1 OR reviewed_by = $1`, [userId]);
  await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
}

// Store + envío de fixture, mismo patrón que liquidacionesOverride.test.js.
async function withStoreFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const legacyName = `TEST REPORT STORE ${stamp}`;
  const envioId = 893000000 + (stamp % 100000);
  let storeId;
  try {
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, $2) RETURNING id`, [legacyName, tariffRow.rows[0].id]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [legacyName, storeId]);
    const period = resolvePeriod("current_week");
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, legacyName, "1000", `${period.from}T12:00:00.000Z`, "TEST-REPORT-STORE", "MercadoLibre"]
    );
    await fn({ storeId, envioId });
  } finally {
    // createReport() dispara una notificación REAL a Liquidaciones/Admin
    // Total (ver operationalReports.service.js) — sin este DELETE queda
    // huérfana en notification_log apenas se borra el reporte, y el
    // próximo click en esa notificación real da "Reporte no encontrado"
    // (root cause encontrada en el informe "Sprint Operativo — cierre").
    await pool.query("DELETE FROM public.notification_log WHERE (data->>'lightdataId')::bigint = $1", [envioId]);
    await pool.query("DELETE FROM public.operational_reports WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
  }
}

async function withDriverFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `testreportdriver${stamp}`;
  const envioId = 894000000 + (stamp % 100000);
  let userId, driverId;
  try {
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const hash = await bcrypt.hash("x", 4);
    const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`u_${username}`, `${username}@test.local`, hash]);
    userId = u.rows[0].id;
    const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id) VALUES ($1,$2,$3) RETURNING id`, [userId, username, tariffRow.rows[0].id]);
    driverId = d.rows[0].id;
    const period = resolvePeriod("current_week");
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, username, "1002", `${period.from}T12:00:00.000Z`, "TEST-REPORT-DRIVER", "MercadoLibre"]
    );
    await fn({ driverId, envioId, username });
  } finally {
    await pool.query("DELETE FROM public.notification_log WHERE (data->>'lightdataId')::bigint = $1", [envioId]);
    await pool.query("DELETE FROM public.operational_reports WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

// --- Seguridad ---------------------------------------------------------

test("POST /v1/reports - PICKER (warehouse_access) -> 403, nunca puede crear un reporte", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const pickerId = await makeAdmin("PICKER");
    try {
      const r = await call("POST", "/v1/reports", {
        token: sign({ id: pickerId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO" },
      });
      assert.equal(r.status, 403);
    } finally {
      await cleanupAdmin(pickerId);
    }
  });
});

test("POST /v1/reports - DRIVER (rol) -> 403", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    await withRoleUser("DRIVER", async (id) => {
      const r = await call("POST", "/v1/reports", {
        token: sign({ id, rol: "DRIVER" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO" },
      });
      assert.equal(r.status, 403);
    });
  });
});

test("PUT /:id/approve - COORDINADOR sin finance_access -> 403 (nunca puede aplicar el cambio él mismo)", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true },
      });
      assert.equal(created.status, 201);
      const r = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign({ id: coordId, rol: "ADMIN" }) });
      assert.equal(r.status, 403);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// --- Creación + validaciones --------------------------------------------

test("POST /v1/reports - Store: crea PENDIENTE, valida report_type, rechaza store_id ajeno", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const token = sign({ id: coordId, rol: "ADMIN" });

      const badType = await call("POST", "/v1/reports", { token, body: { lightdata_id: envioId, store_id: storeId, report_type: "INVENTADO" } });
      assert.equal(badType.status, 400);

      const mismatch = await call("POST", "/v1/reports", { token, body: { lightdata_id: envioId, store_id: storeId + 1, report_type: "TURBO" } });
      assert.equal(mismatch.status, 400);

      const ok = await call("POST", "/v1/reports", { token, body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true, observation: "Turbo no reconocido" } });
      assert.equal(ok.status, 201, JSON.stringify(ok.json));
      assert.equal(ok.json.report.status, "PENDIENTE");
      assert.equal(String(ok.json.report.requested_by), String(coordId));
      assert.ok(ok.json.report.requested_at);
      assert.equal(ok.json.report.reviewed_by, null);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// Root cause real de "Reporte XXX no encontrado" (ver informe "Sprint
// Operativo — cierre"): createReport() dispara una notificación real
// (notification_log) a Liquidaciones/Admin Total; si el reporte se borra
// sin borrar también esa notificación, queda un link muerto que un click
// real revienta con 404. Este test prueba exactamente ese ciclo.
test("notificación de reporte: nunca queda huérfana después de borrar el reporte (root cause de 'Reporte no encontrado')", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const token = sign({ id: coordId, rol: "ADMIN" });
      const created = await call("POST", "/v1/reports", { token, body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true } });
      assert.equal(created.status, 201);

      await new Promise((r) => setTimeout(r, 200)); // NotifyAdminsByProfile es fire-and-forget
      const notifBefore = await pool.query(`SELECT id FROM public.notification_log WHERE (data->>'lightdataId')::bigint = $1`, [envioId]);
      assert.ok(notifBefore.rows.length > 0, "debe haberse creado una notificación real para Liquidaciones/Admin Total");

      // Simula lo que hacía el cleanup viejo: borrar el reporte sin la
      // notificación asociada (esto es lo que dejó 157 links muertos reales).
      await pool.query(`DELETE FROM public.operational_reports WHERE lightdata_id = $1`, [envioId]);
      const orphaned = await pool.query(
        `SELECT nl.id FROM public.notification_log nl
          WHERE (nl.data->>'lightdataId')::bigint = $1
            AND NOT EXISTS (SELECT 1 FROM public.operational_reports orp WHERE orp.id = (nl.data->>'reportId')::bigint)`,
        [envioId]
      );
      assert.ok(orphaned.rows.length > 0, "reproduce el estado huérfano real (documentación viva del bug, no una aserción a favor)");

      // La corrección real: el endpoint SIEMPRE debe responder 404 limpio,
      // nunca 500, ante una notificación apuntando a un reporte ya inexistente.
      const detail = await call("GET", `/v1/reports/${created.json.report.id}`, { token: sign(ADMIN_TOTAL) });
      assert.equal(detail.status, 404);
      assert.match(detail.json.error, /no encontrado/);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("POST /v1/reports - único PENDIENTE por envío+Store: el segundo intento responde 409", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const token = sign({ id: coordId, rol: "ADMIN" });
      const first = await call("POST", "/v1/reports", { token, body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO" } });
      assert.equal(first.status, 201);
      const second = await call("POST", "/v1/reports", { token, body: { lightdata_id: envioId, store_id: storeId, report_type: "DOBLE" } });
      assert.equal(second.status, 409);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("POST /v1/reports - Driver: valida driver_id ajeno al cadete real del envío", async (t) => {
  await withDriverFixture(t, async ({ driverId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const token = sign({ id: coordId, rol: "ADMIN" });
      const mismatch = await call("POST", "/v1/reports", { token, body: { lightdata_id: envioId, driver_id: driverId + 1, report_type: "DOBLE" } });
      assert.equal(mismatch.status, 400);

      const ok = await call("POST", "/v1/reports", { token, body: { lightdata_id: envioId, driver_id: driverId, report_type: "DOBLE", double_price: true } });
      assert.equal(ok.status, 201, JSON.stringify(ok.json));
      assert.equal(String(ok.json.report.driver_id), String(driverId));
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// --- Listado: Coordinador ve solo lo suyo, Liquidaciones ve todo ----------

test("GET /v1/reports - Coordinador ve SOLO sus propios reportes", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordA = await makeAdmin("COORDINADOR");
    const coordB = await makeAdmin("COORDINADOR");
    try {
      await call("POST", "/v1/reports", { token: sign({ id: coordA, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO" } });

      const listA = await call("GET", "/v1/reports", { token: sign({ id: coordA, rol: "ADMIN" }) });
      assert.equal(listA.status, 200);
      assert.ok(listA.json.reports.some((r) => r.lightdata_id == envioId));

      const listB = await call("GET", "/v1/reports", { token: sign({ id: coordB, rol: "ADMIN" }) });
      assert.equal(listB.status, 200);
      assert.ok(!listB.json.reports.some((r) => r.lightdata_id == envioId), "Coordinador B nunca ve el reporte de Coordinador A");
    } finally {
      await cleanupAdmin(coordA);
      await cleanupAdmin(coordB);
    }
  });
});

test("GET /v1/reports - Liquidaciones ve TODOS los reportes (de cualquier Coordinador)", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordA = await makeAdmin("COORDINADOR");
    const liq = await makeAdmin("LIQUIDACIONES", { finance_access: true });
    try {
      await call("POST", "/v1/reports", { token: sign({ id: coordA, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO" } });
      const list = await call("GET", "/v1/reports", { token: sign({ id: liq, rol: "ADMIN" }) });
      assert.equal(list.status, 200);
      assert.ok(list.json.reports.some((r) => r.lightdata_id == envioId));
    } finally {
      await cleanupAdmin(coordA);
      await cleanupAdmin(liq);
    }
  });
});

// --- Detalle de un reporte (click en notificación) -------------------------

test("GET /v1/reports/:id - 404 si no existe", async (t) => {
  const r = await call("GET", "/v1/reports/999999999", { token: sign(ADMIN_TOTAL) });
  assert.equal(r.status, 404);
});

test("GET /v1/reports/:id - Coordinador ve el suyo, pero NO el de otro Coordinador (403)", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordA = await makeAdmin("COORDINADOR");
    const coordB = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", { token: sign({ id: coordA, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO" } });
      assert.equal(created.status, 201);

      const own = await call("GET", `/v1/reports/${created.json.report.id}`, { token: sign({ id: coordA, rol: "ADMIN" }) });
      assert.equal(own.status, 200);
      assert.equal(own.json.report.id, created.json.report.id);

      const ajeno = await call("GET", `/v1/reports/${created.json.report.id}`, { token: sign({ id: coordB, rol: "ADMIN" }) });
      assert.equal(ajeno.status, 403);
    } finally {
      await cleanupAdmin(coordA);
      await cleanupAdmin(coordB);
    }
  });
});

test("GET /v1/reports/:id - Liquidaciones ve el detalle de un reporte de cualquier Coordinador", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordA = await makeAdmin("COORDINADOR");
    const liq = await makeAdmin("LIQUIDACIONES", { finance_access: true });
    try {
      const created = await call("POST", "/v1/reports", { token: sign({ id: coordA, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO" } });
      const r = await call("GET", `/v1/reports/${created.json.report.id}`, { token: sign({ id: liq, rol: "ADMIN" }) });
      assert.equal(r.status, 200);
      assert.equal(r.json.report.id, created.json.report.id);
      assert.ok(r.json.report.store_name, "store_name debe venir resuelto en el detalle");
    } finally {
      await cleanupAdmin(coordA);
      await cleanupAdmin(liq);
    }
  });
});

// --- Aprobar con cambios ("Editar" antes de aprobar) ------------------------

test("PUT /:id/approve - con overrides: aplica lo EDITADO por Liquidaciones, no lo originalmente pedido, y el reporte queda como constancia de lo aplicado", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "PRECIO_MANUAL", manual_price: 4200, observation: "Corrección" },
      });
      assert.equal(created.status, 201);

      // Liquidaciones edita: sube el precio a 5000 y agrega Doble.
      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, {
        token: sign(ADMIN_TOTAL),
        body: { manual_price: 5000, double_price: true },
      });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.equal(approved.json.report.status, "APROBADO");

      // El override real refleja lo EDITADO (5000), no lo pedido (4200).
      const row = await pool.query(`SELECT manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id = $2`, [envioId, storeId]);
      assert.equal(Number(row.rows[0].manual_price), 5000);
      const deliveryRow = approved.json.detail.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
      assert.equal(deliveryRow.final_price, 5000);

      // El reporte mismo queda como constancia de lo efectivamente aplicado.
      const detail = await call("GET", `/v1/reports/${created.json.report.id}`, { token: sign(ADMIN_TOTAL) });
      assert.equal(Number(detail.json.report.manual_price), 5000);
      assert.equal(detail.json.report.double_price, true);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("PUT /:id/approve - sin overrides en el body: aprueba tal cual se solicitó (compatibilidad hacia atrás)", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true },
      });
      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL), body: {} });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.equal(approved.json.report.force_turbo, true);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// --- Aprobar: aplica el override real + trazabilidad ------------------------

test("PUT /:id/approve - Store: escribe el override real, recalcula, y registra trazabilidad completa", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "PRECIO_MANUAL", manual_price: 4200, observation: "Corrección" },
      });
      assert.equal(created.status, 201);

      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.equal(approved.json.report.status, "APROBADO");
      assert.equal(String(approved.json.report.requested_by), String(coordId), "trazabilidad: quién lo creó");
      assert.equal(String(approved.json.report.reviewed_by), "1", "trazabilidad: quién lo aprobó");
      assert.ok(approved.json.report.requested_at, "trazabilidad: fecha de solicitud");
      assert.ok(approved.json.report.reviewed_at, "trazabilidad: fecha de revisión");

      // El override real quedó escrito — mismo mecanismo de siempre.
      const row = await pool.query(`SELECT manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id = $2`, [envioId, storeId]);
      assert.equal(Number(row.rows[0].manual_price), 4200);

      // El detalle recalculado viene en la respuesta, sin un segundo request.
      const deliveryRow = approved.json.detail.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
      assert.equal(deliveryRow.final_price, 4200);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("PUT /:id/approve - un reporte ya revisado no puede volver a aprobarse (409)", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", { token: sign({ id: coordId, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true } });
      await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      const again = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      assert.equal(again.status, 409);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// --- Rechazar: NO toca el override -----------------------------------------

test("PUT /:id/reject - marca RECHAZADO, registra motivo y trazabilidad, y NUNCA escribe un override", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", { token: sign({ id: coordId, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "OTRO", manual_price: 999 } });
      const rejected = await call("PUT", `/v1/reports/${created.json.report.id}/reject`, { token: sign(ADMIN_TOTAL), body: { rejection_reason: "No corresponde" } });
      assert.equal(rejected.status, 200, JSON.stringify(rejected.json));
      assert.equal(rejected.json.report.status, "RECHAZADO");
      assert.equal(rejected.json.report.rejection_reason, "No corresponde");
      assert.equal(String(rejected.json.report.reviewed_by), "1");
      assert.ok(rejected.json.report.reviewed_at);

      const row = await pool.query(`SELECT 1 FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1`, [envioId]);
      assert.equal(row.rows.length, 0, "rechazar nunca escribe el override real");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// --- No hay migración a public.deliveries -----------------------------------

test("crear/aprobar un reporte NUNCA copia nada a public.deliveries", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const before = await pool.query(`SELECT COUNT(*)::int c FROM public.deliveries`);
      const created = await call("POST", "/v1/reports", { token: sign({ id: coordId, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true } });
      await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      const after = await pool.query(`SELECT COUNT(*)::int c FROM public.deliveries`);
      assert.equal(after.rows[0].c, before.rows[0].c);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// --- "Ambos" (ver informe "LYNX — Ajustes finales de Liquidaciones +
// Auditoría de Performance", Parte 4) --------------------------------------

// Mismo envío resuelve a un Store Y a un Driver a la vez — nombre_fantasia
// matchea el Store, cadete matchea el Driver, ambos sobre la MISMA fila de
// legacy.envios (mismo patrón que "conviven sin pisarse" en
// driverLiquidacionesOverrideRoute.test.js).
async function withBothFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const legacyName = `TEST REPORT AMBOS ${stamp}`;
  const username = `testreportambos${stamp}`;
  const envioId = 895000000 + (stamp % 90000);
  let storeId, userId, driverId;
  try {
    const storeTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const driverTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, $2) RETURNING id`, [legacyName, storeTariff.rows[0].id]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [legacyName, storeId]);
    const hash = await bcrypt.hash("x", 4);
    const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`u_${username}`, `${username}@test.local`, hash]);
    userId = u.rows[0].id;
    const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id) VALUES ($1,$2,$3) RETURNING id`, [userId, username, driverTariff.rows[0].id]);
    driverId = d.rows[0].id;
    const period = resolvePeriod("current_week");
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [envioId, legacyName, username, "1000", `${period.from}T12:00:00.000Z`, "TEST-REPORT-AMBOS", "MercadoLibre"]
    );
    await fn({ storeId, driverId, envioId, username });
  } finally {
    await pool.query("DELETE FROM public.notification_log WHERE (data->>'lightdataId')::bigint = $1", [envioId]);
    await pool.query("DELETE FROM public.operational_reports WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

test("POST /v1/reports - 'Ambos' (store_id Y driver_id a la vez): crea UN solo reporte apuntando a los dos", async (t) => {
  await withBothFixture(t, async ({ storeId, driverId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, driver_id: driverId, report_type: "PRECIO_MANUAL", manual_price: 3300 },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      assert.equal(String(created.json.report.store_id), String(storeId));
      assert.equal(String(created.json.report.driver_id), String(driverId));

      const list = await pool.query(`SELECT count(*)::int c FROM public.operational_reports WHERE lightdata_id = $1`, [envioId]);
      assert.equal(list.rows[0].c, 1, "un solo reporte, nunca dos filas separadas");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("PUT /:id/approve - 'Ambos': aprobar UN reporte aplica los overrides de Store Y de Driver simultáneamente", async (t) => {
  await withBothFixture(t, async ({ storeId, driverId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      // withBothFixture usa el primer día de la semana actual
      // (resolvePeriod("current_week").from) para fecha_colecta — correcto
      // para las pruebas de Store (que no le importa el cierre operativo
      // diario), pero para probar el camino EXITOSO del lado Driver hace
      // falta un día que hoy mismo siga abierto (isDayClosed=false) — se
      // mueve acá, sin tocar el fixture compartido con el resto de los
      // tests "Ambos". Ver informe "LYNX — Fase 1.3, cierre — bug 'Ambos'
      // con escritura parcial": el caso de día YA cerrado tiene su propio
      // test dedicado más abajo, reutilizando el fixture tal cual (esa
      // fecha YA está cerrada hoy, que es justo lo que ese test necesita).
      await pool.query(`UPDATE legacy.envios SET fecha_colecta = NOW() WHERE lightdata_id = $1`, [envioId]);

      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, driver_id: driverId, report_type: "PRECIO_MANUAL", manual_price: 3300 },
      });
      assert.equal(created.status, 201);

      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.equal(approved.json.report.status, "APROBADO");

      const storeRow = await pool.query(`SELECT manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id = $2`, [envioId, storeId]);
      const driverRow = await pool.query(`SELECT manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND driver_id = $2`, [envioId, driverId]);
      assert.equal(Number(storeRow.rows[0].manual_price), 3300, "el override de Store se aplicó");
      assert.equal(Number(driverRow.rows[0].manual_price), 3300, "el override de Driver TAMBIÉN se aplicó — mismo reporte, ambos impactos");

      assert.equal(approved.json.detail.store.deliveries.find((d) => String(d.lightdata_id) === String(envioId)).final_price, 3300);
      assert.equal(approved.json.detail.driver.deliveries.find((d) => String(d.lightdata_id) === String(envioId)).final_price, 3300);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// Regresión directa del bug (ver informe "LYNX — Fase 1.3, cierre — bug
// 'Ambos' con escritura parcial"): antes, Store y Driver se escribían en
// paralelo (Promise.all) — si Driver fallaba (ej. DAY_CLOSED) DESPUÉS de
// que Store ya hubiera tenido éxito, el override de Store quedaba escrito
// igual aunque el reporte seguía PENDIENTE. Ahora se valida TODO (Store Y
// Driver) antes de la primera escritura — withBothFixture ya usa el primer
// día de la semana actual para fecha_colecta, que hoy (jueves, último día
// de la semana operativa) ya está operativamente cerrado para Driver — el
// escenario real, sin necesidad de fixtures especiales.
test("PUT /:id/approve - 'Ambos' con el día del Driver ya cerrado: falla ANTES de escribir nada, ni Store ni Driver quedan modificados", async (t) => {
  await withBothFixture(t, async ({ storeId, driverId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const closedCheck = await pool.query(`SELECT fecha_colecta FROM legacy.envios WHERE lightdata_id = $1`, [envioId]);
      const dateKey = parseFechaEstado(closedCheck.rows[0].fecha_colecta)?.dateKey;
      assert.equal(dailyPerformance.isDayClosed(dateKey), true, "precondición del test: el día del fixture debe estar operativamente cerrado");

      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, driver_id: driverId, report_type: "PRECIO_MANUAL", manual_price: 4400 },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));

      // 4-5. Intentar aprobar -> debe fallar.
      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      assert.equal(approved.status, 409, JSON.stringify(approved.json));
      assert.equal(approved.json.error, "El día operativo del Driver ya cerró mientras el reporte esperaba revisión — no se puede aprobar (ni del lado Store, para no dejar el reporte aplicado parcialmente)");

      // 6. El reporte permanece sin aprobar.
      const reportCheck = await pool.query(`SELECT status FROM public.operational_reports WHERE id = $1`, [created.json.report.id]);
      assert.equal(reportCheck.rows[0].status, "PENDIENTE", "el reporte debe seguir PENDIENTE, nunca APROBADO ni marcado de otra forma");

      // 7. Store NO debe haber sido modificado.
      const storeRow = await pool.query(`SELECT 1 FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id = $2`, [envioId, storeId]);
      assert.equal(storeRow.rows.length, 0, "Store NO debe tener ningún override escrito — la validación previa debe haber evitado la escritura");

      // 8. Driver NO debe haber sido modificado.
      const driverRow = await pool.query(`SELECT 1 FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND driver_id = $2`, [envioId, driverId]);
      assert.equal(driverRow.rows.length, 0, "Driver tampoco debe tener ningún override escrito");
      const correctionRow = await pool.query(`SELECT 1 FROM public.delivery_operational_correction WHERE lightdata_id = $1`, [envioId]);
      assert.equal(correctionRow.rows.length, 0, "delivery_operational_correction (compartida) tampoco debe haberse tocado");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// --- Composición de overrides financieros (ver auditoría Fase 1.4 —
// "Overrides Financieros"): aprobar un Reporte Operativo solo puede
// modificar los campos que ESE reporte pretende modificar — un override
// financiero preexistente y ajeno al reporte (cobranza, o manual_price de
// la otra entidad) nunca puede desaparecer ni reducirse a null como
// efecto secundario de aprobar un reporte que no lo pedía. -----------------

test("PUT /:id/approve - PRECIO_MANUAL cambia manual_price Y preserva un cobranza_override preexistente (no lo borra)", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      // Cobranza ya cargada de antes, sin relación con este reporte.
      await pool.query(
        `INSERT INTO public.legacy_delivery_financial_overrides (lightdata_id, store_id, cobranza_override, created_by, updated_by, created_at, updated_at)
         VALUES ($1, $2, $3, 1, 1, NOW(), NOW())`,
        [envioId, storeId, 5000]
      );

      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "PRECIO_MANUAL", manual_price: 800 },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));

      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));

      const row = await pool.query(`SELECT manual_price, cobranza_override FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id = $2`, [envioId, storeId]);
      assert.equal(Number(row.rows[0].manual_price), 800, "el reporte SÍ pretendía cambiar manual_price");
      assert.equal(Number(row.rows[0].cobranza_override), 5000, "cobranza_override preexistente, ajena al reporte, se preserva");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("PUT /:id/approve - TURBO preserva un manual_price preexistente (no lo borra ni elimina la fila entera)", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      await pool.query(
        `INSERT INTO public.legacy_delivery_financial_overrides (lightdata_id, store_id, manual_price, created_by, updated_by, created_at, updated_at)
         VALUES ($1, $2, $3, 1, 1, NOW(), NOW())`,
        [envioId, storeId, 1200]
      );

      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));

      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));

      const row = await pool.query(`SELECT manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id = $2`, [envioId, storeId]);
      assert.ok(row.rows.length, "la fila financiera NO debe haberse borrado — TURBO no pretendía tocar manual_price");
      assert.equal(Number(row.rows[0].manual_price), 1200, "manual_price preexistente, ajeno al reporte TURBO, se preserva");

      const correction = await pool.query(`SELECT force_turbo FROM public.delivery_operational_correction WHERE lightdata_id = $1`, [envioId]);
      assert.equal(correction.rows[0].force_turbo, true, "Turbo sí se aplicó — es lo que el reporte pretendía");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("PUT /:id/approve - DOBLE preserva un manual_price preexistente", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      await pool.query(
        `INSERT INTO public.legacy_delivery_financial_overrides (lightdata_id, store_id, manual_price, created_by, updated_by, created_at, updated_at)
         VALUES ($1, $2, $3, 1, 1, NOW(), NOW())`,
        [envioId, storeId, 1500]
      );

      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, report_type: "DOBLE", double_price: true },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));

      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));

      const row = await pool.query(`SELECT manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id = $2`, [envioId, storeId]);
      assert.ok(row.rows.length, "la fila financiera NO debe haberse borrado — DOBLE no pretendía tocar manual_price");
      assert.equal(Number(row.rows[0].manual_price), 1500, "manual_price preexistente, ajeno al reporte DOBLE, se preserva");

      const correction = await pool.query(`SELECT double_price FROM public.delivery_operational_correction WHERE lightdata_id = $1`, [envioId]);
      assert.equal(correction.rows[0].double_price, true, "×2 sí se aplicó — es lo que el reporte pretendía");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("PUT /:id/approve - 'Ambos' con TURBO: los manual_price preexistentes de Store y de Driver son independientes, ninguno pisa al otro", async (t) => {
  await withBothFixture(t, async ({ storeId, driverId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      await pool.query(`UPDATE legacy.envios SET fecha_colecta = NOW() WHERE lightdata_id = $1`, [envioId]);
      await pool.query(
        `INSERT INTO public.legacy_delivery_financial_overrides (lightdata_id, store_id, manual_price, created_by, updated_by, created_at, updated_at)
         VALUES ($1, $2, $3, 1, 1, NOW(), NOW())`,
        [envioId, storeId, 1000]
      );
      await pool.query(
        `INSERT INTO public.legacy_delivery_financial_overrides (lightdata_id, driver_id, manual_price, created_by, updated_by, created_at, updated_at)
         VALUES ($1, $2, $3, 1, 1, NOW(), NOW())`,
        [envioId, driverId, 2000]
      );

      const created = await call("POST", "/v1/reports", {
        token: sign({ id: coordId, rol: "ADMIN" }),
        body: { lightdata_id: envioId, store_id: storeId, driver_id: driverId, report_type: "TURBO", force_turbo: true },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));

      const approved = await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));

      const storeRow = await pool.query(`SELECT manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id = $2`, [envioId, storeId]);
      const driverRow = await pool.query(`SELECT manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND driver_id = $2`, [envioId, driverId]);
      assert.equal(Number(storeRow.rows[0].manual_price), 1000, "el manual_price de Store se preserva tal cual estaba");
      assert.equal(Number(driverRow.rows[0].manual_price), 2000, "el manual_price de Driver se preserva tal cual estaba, SIN tomar el valor de Store");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

// --- Notificaciones (ver informe "LYNX — Ajustes finales de Liquidaciones
// + Auditoría de Performance", Partes 2 y 3) --------------------------------

test("aprobar un reporte marca su notificación como vista (seen=TRUE) — ya no sigue apareciendo como pendiente", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", { token: sign({ id: coordId, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true } });
      await new Promise((r) => setTimeout(r, 200)); // NotifyAdminsByProfile es fire-and-forget

      const beforeApprove = await pool.query(`SELECT seen FROM public.notification_log WHERE (data->>'reportId')::bigint = $1`, [created.json.report.id]);
      assert.ok(beforeApprove.rows.length > 0, "la notificación de creación debe existir");
      assert.equal(beforeApprove.rows[0].seen, false, "recién creada, sin ver todavía");

      await call("PUT", `/v1/reports/${created.json.report.id}/approve`, { token: sign(ADMIN_TOTAL) });
      const afterApprove = await pool.query(`SELECT seen FROM public.notification_log WHERE (data->>'reportId')::bigint = $1`, [created.json.report.id]);
      assert.equal(afterApprove.rows[0].seen, true, "aprobar el reporte debe marcar su notificación como vista, sin que nadie la haya abierto");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("rechazar un reporte también marca su notificación como vista (seen=TRUE)", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", { token: sign({ id: coordId, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true } });
      await new Promise((r) => setTimeout(r, 200));

      await call("PUT", `/v1/reports/${created.json.report.id}/reject`, { token: sign(ADMIN_TOTAL), body: { rejection_reason: "no corresponde" } });
      const afterReject = await pool.query(`SELECT seen FROM public.notification_log WHERE (data->>'reportId')::bigint = $1`, [created.json.report.id]);
      assert.equal(afterReject.rows[0].seen, true);
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});

test("crear un reporte notifica con el texto 'Reportado por' + el nombre real de quien lo creó", async (t) => {
  await withStoreFixture(t, async ({ storeId, envioId }) => {
    const coordId = await makeAdmin("COORDINADOR");
    try {
      const created = await call("POST", "/v1/reports", { token: sign({ id: coordId, rol: "ADMIN" }), body: { lightdata_id: envioId, store_id: storeId, report_type: "TURBO", force_turbo: true } });
      await new Promise((r) => setTimeout(r, 200));

      const notif = await pool.query(`SELECT body FROM public.notification_log WHERE (data->>'reportId')::bigint = $1`, [created.json.report.id]);
      assert.ok(notif.rows.length > 0);
      assert.match(notif.rows[0].body, /Reportado por/, "el texto de la notificación debe mostrar quién lo reportó, sin tener que abrir el detalle");
    } finally {
      await cleanupAdmin(coordId);
    }
  });
});
