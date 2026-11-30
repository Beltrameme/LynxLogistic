// finance_access sobre PUT /choferes/:driverId/envios/:lightdataId/override —
// HTTP real contra un Express mínimo montando el router real. Mismo patrón
// que liquidacionesOverrideRoute.test.js (Clientes). Se saltea entero sin
// DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const { withRoleUser } = require("./helpers/roleUser");
const { verifyToken } = require("../auth/middleware");
const LegacyDriverLiquidaciones = require("../legacy/driverLiquidaciones/driverLiquidaciones.routes");
const { argentinaNowParts } = require("../legacy/performance/performance.periods");

// Driver Daily Performance (ver informe "LYNX — Driver Daily Performance +
// Premios Elite") congela CADA DÍA por separado al cierre operativo
// (23:30 Argentina, ver DAILY_CLOSE_HOUR/MINUTE) — un envío fixture con
// fecha_colecta en un día YA CERRADO nunca aparecería en el detalle
// (Driver Daily Performance es INMUTABLE una vez congelado, ni los
// overrides lo tocan). Usar "mañana" para esquivar el cierre diario se
// rompe cuando HOY es el último día de la semana de liquidación (jueves):
// "mañana" cae en la semana SIGUIENTE, todavía no abierta (PERIOD_CLOSED)
// — ver auditoría Fase 1.4. HOY siempre pertenece al período correcto por
// definición; la única ventana de riesgo (correr la suite después de las
// 23:30 Argentina) es la misma que ya acepta el resto de la suite.
const todayKey = argentinaNowParts().dateKey;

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
  app.use("/v1/liquidaciones", verifyToken, LegacyDriverLiquidaciones);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
  await pool.end();
});

const jwt = require("jsonwebtoken");
function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}
function sign_(role, id) {
  return sign({ id, rol: role });
}

async function withFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `testdriverhttp${stamp}`;
  const envioId = 891000000 + (stamp % 100000);
  let userId, driverId;
  try {
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    // CP 1002 (CABA, confirmado existente en public.postal_codes) para la
    // tarifa Moto: recién sembrada por seedDriverTariffs, sin ningún CP
    // configurado todavía — a diferencia de 'ST' (Store), que ya trae CPs
    // reales cargados. ON CONFLICT DO NOTHING: es un dato real válido
    // (CABA), no hace falta borrarlo en el cleanup.
    await pool.query(
      `INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1, '1002', 'CABA') ON CONFLICT (tariff_id, postal_code) DO NOTHING`,
      [tariffRow.rows[0].id]
    );
    const hash = await bcrypt.hash("x", 4);
    const u = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [`u_${username}`, `${username}@test.local`, hash]
    );
    userId = u.rows[0].id;
    const d = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id) VALUES ($1,$2,$3) RETURNING id`,
      [userId, username, tariffRow.rows[0].id]
    );
    driverId = d.rows[0].id;

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, username, "1002", `${todayKey}T12:00:00.000Z`, "TEST-DRIVER-OVERRIDE-HTTP", "MercadoLibre"]
    );
    await fn({ driverId, envioId, username });
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

async function withUnauthorizedAdmin(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `test-no-finance-driver-${stamp}`;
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

test("PUT override Driver - ADMIN sin finance_access -> 403", async (t) => {
  await withFixture(t, async ({ driverId, envioId }) => {
    await withUnauthorizedAdmin(t, async (userId) => {
      const token = sign_("ADMIN", userId);
      const res = await fetch(`${base}/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ manual_price: 100, force_turbo: false }),
      });
      assert.equal(res.status, 403);
    });
  });
});

test("PUT override Driver - DRIVER -> 403 (nunca puede editar su propio override financiero)", async (t) => {
  await withFixture(t, async ({ driverId, envioId }) => {
    const token = sign_("DRIVER", 999999);
    const res = await fetch(`${base}/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manual_price: 100, force_turbo: false }),
    });
    assert.equal(res.status, 403);
  });
});

test("PUT override Driver - SELLER -> 403", async (t) => {
  await withFixture(t, async ({ driverId, envioId }) => {
    const token = sign_("SELLER", 888888);
    const res = await fetch(`${base}/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manual_price: 100, force_turbo: false }),
    });
    assert.equal(res.status, 403);
  });
});

test("GET /choferes - DRIVER -> 403 (un chofer nunca accede a Liquidaciones)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  await withRoleUser("DRIVER", async (id) => {
    const res = await fetch(`${base}/v1/liquidaciones/choferes`, {
      headers: { Authorization: `Bearer ${sign_("DRIVER", id)}` },
    });
    assert.equal(res.status, 403);
  });
});

test("PUT override Driver - ADMIN con finance_access -> 200, refleja el override en la respuesta inmediatamente", async (t) => {
  await withFixture(t, async ({ driverId, envioId }) => {
    const token = sign_("ADMIN", 1);
    const res = await fetch(`${base}/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manual_price: 2100, force_turbo: false, observation: "Ajuste manual" }),
    });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const body = await res.json();
    assert.equal(body.ok, true);
    const row = body.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
    assert.equal(row.manual_price, 2100);
    assert.equal(row.final_price, 2100);
    assert.equal(body.summary.totalReparto, 2100);
    assert.equal(body.summary.totalFinal, 2100, "sin Premio Elite/Colecta todavia, totalFinal == totalReparto");
  });
});

test("PUT override Driver - double_price=true se refleja de inmediato (×2)", async (t) => {
  await withFixture(t, async ({ driverId, envioId }) => {
    const token = sign_("ADMIN", 1);
    const res = await fetch(`${base}/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ force_turbo: false, double_price: true }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    const row = body.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
    assert.equal(row.is_double, true);
    assert.equal(row.calculated_base_price, 1500, "Moto/CABA");
    assert.equal(row.final_price, 3000);
  });
});

test("PUT override Driver - manual_price inválido (negativo) -> 400", async (t) => {
  await withFixture(t, async ({ driverId, envioId }) => {
    const token = sign_("ADMIN", 1);
    const res = await fetch(`${base}/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manual_price: -50, force_turbo: false }),
    });
    assert.equal(res.status, 400);
  });
});

test("PUT override Driver - driverId ajeno al envío real (cadete de otro chofer) -> 400 DRIVER_MISMATCH", async (t) => {
  await withFixture(t, async ({ envioId }) => {
    if (!dbAvailable) return;
    // Un SEGUNDO Driver real, sin relación con el envío del fixture —
    // driverId+1 no sirve acá porque puede no existir ninguna fila con ese id.
    const stamp = Date.now();
    const otherUsername = `otherdriverhttp${stamp}`;
    const hash = await bcrypt.hash("x", 4);
    let otherUserId, otherDriverId;
    try {
      const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`u_${otherUsername}`, `${otherUsername}@test.local`, hash]);
      otherUserId = u.rows[0].id;
      const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1,$2) RETURNING id`, [otherUserId, otherUsername]);
      otherDriverId = d.rows[0].id;

      const token = sign_("ADMIN", 1);
      const res = await fetch(`${base}/v1/liquidaciones/choferes/${otherDriverId}/envios/${envioId}/override`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ manual_price: 100, force_turbo: false }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /no pertenece al Driver/);
    } finally {
      if (otherDriverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [otherDriverId]);
      if (otherUserId) await pool.query("DELETE FROM public.users WHERE id = $1", [otherUserId]);
    }
  });
});

test("Override de Store y Override de Driver del MISMO envío conviven sin pisarse (tabla polimórfica)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `testdriverpoly${stamp}`;
  const legacyName = `TEST POLY STORE ${stamp}`;
  const envioId = 892000000 + (stamp % 100000);
  let userId, driverId, storeId;
  try {
    const driverTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const storeTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const hash = await bcrypt.hash("x", 4);
    const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`u_${username}`, `${username}@test.local`, hash]);
    userId = u.rows[0].id;
    const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id) VALUES ($1,$2,$3) RETURNING id`, [userId, username, driverTariff.rows[0].id]);
    driverId = d.rows[0].id;
    const s = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1,$2) RETURNING id`, [legacyName, storeTariff.rows[0].id]);
    storeId = s.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1,$2)`, [legacyName, storeId]);

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, cadete, nombre_fantasia, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [envioId, username, legacyName, "1000", `${todayKey}T12:00:00.000Z`, "TEST-POLY", "MercadoLibre"]
    );

    const adminToken = sign_("ADMIN", 1);

    // Override del lado Driver.
    const dRes = await fetch(`${base}/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manual_price: 1234, force_turbo: false }),
    });
    assert.equal(dRes.status, 200);

    // Override del lado Store, vía el service directamente (no monta liquidaciones.routes acá).
    const liquidacionesService = require("../legacy/liquidaciones/liquidaciones.service");
    const storeResult = await liquidacionesService.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: 5678, forceTurbo: false, doublePrice: false, postalCodeOverride: null, observation: null, actorId: 1 });
    assert.equal(storeResult.ok, true);

    // Ambos overrides coexisten, cada uno con su propio valor.
    const overrides = await pool.query(`SELECT store_id, driver_id, manual_price FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 ORDER BY driver_id NULLS LAST`, [envioId]);
    assert.equal(overrides.rows.length, 2, "un override de Store y uno de Driver, nunca se pisan");
    const storeRow = overrides.rows.find((r) => r.store_id !== null);
    const driverRow = overrides.rows.find((r) => r.driver_id !== null);
    assert.equal(Number(storeRow.manual_price), 5678);
    assert.equal(Number(driverRow.manual_price), 1234);
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
  }
});

// Masivo = ZIP con un .xlsx por Chofer (ver informe "Sprint Operativo —
// cierre", Parte 3) — nunca más un único .xlsx multi-hoja.
test("GET /choferes/export - un ADMIN con finance_access descarga un ZIP real, con un .xlsx por Chofer", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const JSZip = require("jszip");
  const token = sign({ id: 1, rol: "ADMIN" });
  const res = await fetch(`${base}/v1/liquidaciones/choferes/export`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/zip");
  assert.match(res.headers.get("content-disposition") || "", /attachment; filename=.*\.zip/);

  const buf = Buffer.from(await res.arrayBuffer());
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files);
  assert.ok(names.every((n) => n.endsWith(".xlsx")), "cada entrada del ZIP es un .xlsx");
});

// Descarga histórica masiva (ver informe "LYNX — Fase 1.5.4, Snapshot
// cerrado — aclaración de dominio"): un día operativamente cerrado NUNCA
// vuelve a escribir en driver_daily_snapshot (eso sigue siendo cierto y
// se verifica acá: ni fila nueva ni snapshot_at más reciente) — pero
// desde esta fase el Economic Result (elite_bonus/final_price) de un
// período AÚN NO GUARDADO (Guardar Semana es una fase futura, todavía no
// existe) se recalcula dinámicamente contra la tarifa/config VIGENTE,
// usando el mismo motor que un día abierto (getRangeRows ->
// buildDayRowsFromRaw -> calculateEliteForDay). El hecho operativo
// (operational_status/estado al cierre) sí sigue viniendo exclusivamente
// del Snapshot, nunca de legacy.envios. Por eso ya NO comparamos el ZIP
// contra SUM(elite_bonus) crudo de la tabla (ese test encodaba la
// autoridad vieja de elite_*, hoy explícitamente descartada) — comparamos
// contra el mismo cálculo real que expone driverLiquidaciones.service.js
// (getDriverDetail), igual que ya hace el test análogo del lado Store.
test("GET /choferes/export?period=<semana cerrada> - hecho operativo del Snapshot + Economic Result dinámico, consistente con getDriverDetail, sin reescribir driver_daily_snapshot", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const JSZip = require("jszip");

  const periodRow = await pool.query(`SELECT period_key, status FROM public.settlement_periods WHERE status = 'CLOSED' ORDER BY starts_on DESC LIMIT 1`);
  if (periodRow.rows.length === 0) return t.skip("No hay ninguna semana cerrada en este entorno todavía");
  const periodKey = periodRow.rows[0].period_key;

  const driverRow = await pool.query(
    `SELECT DISTINCT driver_id FROM public.driver_daily_snapshot WHERE fecha >= $1::date AND fecha < ($1::date + INTERVAL '7 days') AND elite_bonus > 0 LIMIT 1`,
    [periodKey]
  );
  if (driverRow.rows.length === 0) return t.skip("Ninguna semana cerrada tiene un Driver con Premio Elite ganado para validar en este entorno");
  const driverId = driverRow.rows[0].driver_id;

  const beforeCount = await pool.query(`SELECT count(*) FROM public.driver_daily_snapshot WHERE driver_id = $1`, [driverId]);
  const beforeSnap = await pool.query(`SELECT max(snapshot_at) FROM public.driver_daily_snapshot WHERE driver_id = $1`, [driverId]);

  const token = sign({ id: 1, rol: "ADMIN" });
  const res = await fetch(`${base}/v1/liquidaciones/choferes/export?period=${encodeURIComponent(periodKey)}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  const zip = await JSZip.loadAsync(buf);

  // Nunca recalcula: ni una fila nueva, ni un snapshot_at más reciente.
  const afterCount = await pool.query(`SELECT count(*) FROM public.driver_daily_snapshot WHERE driver_id = $1`, [driverId]);
  const afterSnap = await pool.query(`SELECT max(snapshot_at) FROM public.driver_daily_snapshot WHERE driver_id = $1`, [driverId]);
  assert.equal(afterCount.rows[0].count, beforeCount.rows[0].count, "pedir el ZIP histórico no debe insertar ninguna fila nueva");
  assert.equal(afterSnap.rows[0].max?.getTime?.(), beforeSnap.rows[0].max?.getTime?.(), "pedir el ZIP histórico no debe re-congelar ningún día (snapshot_at intacto)");

  const driverRepo = require("../legacy/driverLiquidaciones/driverLiquidaciones.repository");
  const driver = await driverRepo.fetchDriverById(driverId);
  const driverName = [driver.first_name, driver.last_name].filter(Boolean).join(" ").trim() || driver.lightdata_username;
  const ExcelJS = require("exceljs");
  let matchedEntry = null;
  for (const name of Object.keys(zip.files)) {
    const wbBuf = await zip.files[name].async("nodebuffer");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(wbBuf);
    const resumen = wb.getWorksheet("Resumen");
    if (!resumen) continue;
    const rows = [];
    resumen.eachRow((r) => rows.push(r.values.slice(1)));
    // Resumen superior (ver auditoría Fase 1.5 — "Excel de Liquidaciones"):
    // "LYNX · LIQUIDACIÓN CHOFER" en la fila 1, el nombre del Driver solo en
    // su propia fila justo debajo — ya no una fila etiquetada "Chofer".
    const nameRow = rows.find((r) => typeof r[0] === "string" && r[0].trim() === driverName.trim());
    if (nameRow) {
      matchedEntry = rows;
      break;
    }
  }
  assert.ok(matchedEntry, `el ZIP debe incluir un .xlsx para ${driverName}`);

  const totalBase = Number(matchedEntry.find((r) => r[0] === "TOTAL BASE")[1]);
  const totalPremios = Number(matchedEntry.find((r) => r[0] === "TOTAL PREMIOS")[1]);
  const totalGeneral = Number(matchedEntry.find((r) => r[0] === "TOTAL GENERAL")[1]);

  // Mismo cálculo real que expone la API/Dashboard para este Driver+período
  // — ya NO contra la suma cruda de elite_*/base_price/final_price
  // congelados (esa columna dejó de ser autoridad, ver informe "LYNX —
  // Fase 1.5.4"). getDriverDetail pasa por el mismo getRangeRows que usa
  // el export, así que esto prueba consistencia end-to-end, no solo "no
  // reescribe la tabla".
  const driverService = require("../legacy/driverLiquidaciones/driverLiquidaciones.service");
  const detail = await driverService.getDriverDetail(driverId, periodKey);
  assert.equal(totalBase, Number(detail.summary.totalReparto), "TOTAL BASE del ZIP = summary.totalReparto de getDriverDetail (mismo getRangeRows)");
  assert.equal(totalPremios, Number(detail.summary.premioElite), "TOTAL PREMIOS del ZIP = summary.premioElite de getDriverDetail (mismo getRangeRows)");
  assert.equal(totalGeneral, Number(detail.summary.totalFinal), "TOTAL GENERAL del ZIP = summary.totalFinal de getDriverDetail, Base + Premio = Total");
});

test("GET /choferes/export - sin finance_access, 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `test-no-finance-choferes-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  const userId = user.rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, FALSE, FALSE, FALSE, FALSE)`, [userId]);
  try {
    const token = sign({ id: userId, rol: "ADMIN" });
    const res = await fetch(`${base}/v1/liquidaciones/choferes/export`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
});
