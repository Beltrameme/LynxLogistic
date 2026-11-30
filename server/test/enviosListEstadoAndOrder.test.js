// Envíos > Lista legacy: cobertura dedicada de los ítems 8 y 9 del bloque
// "Lista Legacy" (ver plan aprobado):
//
//  - 8a: fix del bug real del viejo filtro `estado ILIKE '%...%'`, que
//    matcheaba "No entregado" al filtrar por "Entregado" (substring, sin
//    guard de negación). El filtro nuevo usa la MISMA categoría canónica
//    que classifyOperationalStatus() (performance.statusBreakdown.js), vía
//    una réplica SQL de esa función (OPERATIONAL_STATUS_CASE_SQL en
//    enviosList.repository.js) — nunca un segundo heurístico de texto.
//  - 8b: "estado" es ahora un multiselect de categorías (DELIVERED,
//    ABSENT, RESCHEDULED, DELAYED, CANCELLED, REJECTED, IN_PROGRESS,
//    UNKNOWN), no un texto libre.
//  - 9: orden Flex -> Flex Turbo -> Tienda Nube -> Directo -> Otros como
//    clave de orden primaria, antes del sort secundario existente.
//
// Igual que enviosListRange.test.js: inserta filas sintéticas reales en
// legacy.envios (sin mocks) y las borra al final.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const repo = require("../legacy/enviosList.repository");
const enviosListRoutes = require("../legacy/enviosList.routes");
const { classifyOperationalStatus, STATUS_KEYS } = require("../legacy/performance/performance.statusBreakdown");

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
  app.use((req, res, next) => {
    req.headers.authorization = `Bearer ${jwt.sign({ id: 1, rol: "ADMIN" }, process.env.JWT_SECRET || "dev-secret-change-me")}`;
    next();
  });
  app.use(verifyToken);
  app.use("/v1/envios-legacy", enviosListRoutes);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
});

function authFetch(path) {
  const token = jwt.sign({ id: 1, rol: "ADMIN" }, process.env.JWT_SECRET || "dev-secret-change-me");
  return fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
}

// Los mismos 13 raw strings reales confirmados contra la base (ver
// server/test/performance.statusBreakdown.test.js, REAL_PAIRS) — nunca
// inventados.
const REAL_RAW_ESTADOS = [
  "Entregado",
  "Entregado 2DA visita",
  "No entregado",
  "Nadie",
  "Nadie 2DA visita",
  "reprogramado por meli",
  "Reprogramado por meli",
  "En camino reprogramado",
  "En camino",
  "Cancelado",
  "Rechazado por el comprador",
  "Retirado",
  "A planta",
];

test("replica SQL de classifyOperationalStatus (OPERATIONAL_STATUS_CASE_SQL) no diverge de la función JS real para ningún estado conocido", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  for (const estado of REAL_RAW_ESTADOS) {
    const expected = classifyOperationalStatus(estado, null).status;
    // Insertamos un envío sintético con este estado real y lo filtramos por
    // cada una de las 8 categorías contra el repository (que usa
    // OPERATIONAL_STATUS_CASE_SQL) para confirmar que cae exactamente en la
    // categoría esperada por la función JS canónica, y en ninguna otra.
    const stamp = Date.now() + Math.floor(Math.random() * 1000);
    const trackingNum = `TEST-CLASS-${stamp}`;
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_estado, estado, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [stamp, `TEST CLASS STORE ${stamp}`, `cadete${stamp}`, "1000", "2026-10-02T15:00:00.000Z", estado, trackingNum, "MercadoLibre"]
    );
    try {
      for (const category of STATUS_KEYS) {
        const result = await repo.listEnvios({ cliente: `TEST CLASS STORE ${stamp}`, estado: category, pageSize: 5 });
        const matched = result.items.some((i) => i.numero_tracking === trackingNum);
        assert.equal(
          matched,
          category === expected,
          `estado="${estado}" filtrado por categoría ${category}: esperaba matched=${category === expected}`
        );
      }
    } finally {
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [stamp]);
    }
  }
});

test("listEnvios - estado=DELIVERED NO matchea 'No entregado' (ex-bug del ILIKE sin guard de negación)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const storeName = `TEST ESTADO BUG STORE ${stamp}`;
  const ids = [stamp, stamp + 1];
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_estado, estado, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,'Entregado',$6,$7), ($8,$2,$3,$4,$5,'No entregado',$9,$7)`,
      [ids[0], storeName, `cadetebug${stamp}`, "1000", "2026-10-02T15:00:00.000Z", `TEST-BUG-${ids[0]}`, "MercadoLibre", ids[1], `TEST-BUG-${ids[1]}`]
    );

    const result = await repo.listEnvios({ cliente: storeName, estado: "DELIVERED", pageSize: 10 });
    const trackings = result.items.map((i) => i.numero_tracking);
    assert.ok(trackings.includes(`TEST-BUG-${ids[0]}`), "'Entregado' real debe matchear DELIVERED");
    assert.ok(!trackings.includes(`TEST-BUG-${ids[1]}`), "'No entregado' NO debe matchear DELIVERED (ese era el bug)");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
  }
});

test("listEnvios - multiselect de estado (DELIVERED + ABSENT) incluye ambas categorías y excluye el resto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const storeName = `TEST ESTADO MULTI STORE ${stamp}`;
  const ids = [stamp, stamp + 1, stamp + 2];
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_estado, estado, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,'Entregado',$6,$7), ($8,$2,$3,$4,$5,'Nadie',$9,$7), ($10,$2,$3,$4,$5,'Cancelado',$11,$7)`,
      [
        ids[0], storeName, `cadetemulti${stamp}`, "1000", "2026-10-02T15:00:00.000Z", `TEST-MULTI-${ids[0]}`, "MercadoLibre",
        ids[1], `TEST-MULTI-${ids[1]}`,
        ids[2], `TEST-MULTI-${ids[2]}`,
      ]
    );

    const result = await repo.listEnvios({ cliente: storeName, estado: ["DELIVERED", "ABSENT"], pageSize: 10 });
    const trackings = result.items.map((i) => i.numero_tracking);
    assert.ok(trackings.includes(`TEST-MULTI-${ids[0]}`), "Entregado (DELIVERED) debe aparecer");
    assert.ok(trackings.includes(`TEST-MULTI-${ids[1]}`), "Nadie (ABSENT) debe aparecer");
    assert.ok(!trackings.includes(`TEST-MULTI-${ids[2]}`), "Cancelado (CANCELLED) no fue seleccionado, debe quedar afuera");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
  }
});

test("GET /v1/envios-legacy - estado como CSV filtra igual que el array directo al repository, y rechaza categorías inválidas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const storeName = `TEST ESTADO HTTP STORE ${stamp}`;
  const ids = [stamp, stamp + 1];
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_estado, estado, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,'Entregado',$6,$7), ($8,$2,$3,$4,$5,'Cancelado',$9,$7)`,
      [ids[0], storeName, `cadetehttp${stamp}`, "1000", "2026-10-02T15:00:00.000Z", `TEST-HTTP-${ids[0]}`, "MercadoLibre", ids[1], `TEST-HTTP-${ids[1]}`]
    );

    const resInvalid = await authFetch(`/v1/envios-legacy?estado=NOT_A_CATEGORY`);
    assert.equal(resInvalid.status, 400);

    const resOk = await authFetch(`/v1/envios-legacy?estado=DELIVERED,CANCELLED&cliente=${encodeURIComponent(storeName)}`);
    assert.equal(resOk.status, 200);
    const payload = await resOk.json();
    const trackings = payload.items.map((i) => i.numero_tracking);
    assert.ok(trackings.includes(`TEST-HTTP-${ids[0]}`));
    assert.ok(trackings.includes(`TEST-HTTP-${ids[1]}`));
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
  }
});

// Ítem 9 — CORRECCIÓN (ver "LYNX — Correcciones finales antes de cerrar
// FASE B", sección 1): Lista Legacy NO debe reordenar por origen/Turbo —
// el pedido original se retractó explícitamente. El orden Flex -> Flex
// Turbo -> Tienda Nube -> Directo -> Otros se aplica únicamente dentro de
// Liquidaciones (DriverDetailModal/Excel), nunca acá — ver
// server/test/driverLiquidacionesOrderBucket.test.js. Este archivo
// conserva solo la cobertura de 8a/8b.
test("listEnvios - el orden NO se reordena por origen/Turbo — se conserva el criterio existente (sortBy/sortDir/numero_tracking)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const storeName = `TEST NO REORDER STORE ${stamp}`;
  const sameFechaEstado = "2026-10-02T15:00:00.000Z";
  // A propósito en orden DESCENDENTE por numero_tracking (el criterio real,
  // DEFAULT_SORT_COLUMN=last_synced_at NULLS LAST + numero_tracking) para
  // confirmar que origen/turbo nunca se antepone como clave de orden.
  const rows = [
    { id: stamp, origen: "Directo", turbo: null, tracking: `TEST-NOREORDER-A-${stamp}` },
    { id: stamp + 1, origen: "MercadoLibre", turbo: "Si", tracking: `TEST-NOREORDER-B-${stamp}` },
    { id: stamp + 2, origen: "TN", turbo: null, tracking: `TEST-NOREORDER-C-${stamp}` },
  ];
  const ids = rows.map((r) => r.id);
  try {
    for (const r of rows) {
      await pool.query(
        `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_estado, numero_tracking, origen, turbo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [r.id, storeName, `cadetenoreorder${stamp}`, "1000", sameFechaEstado, r.tracking, r.origen, r.turbo]
      );
    }

    const result = await repo.listEnvios({ cliente: storeName, sortBy: "numero_tracking", sortDir: "asc", pageSize: 10 });
    const order = result.items.map((i) => i.numero_tracking);
    const expected = rows.map((r) => r.tracking).sort();
    assert.deepEqual(order, expected, "con sortBy=numero_tracking ASC, el orden debe ser alfabético puro — Directo/Turbo/TN no deben alterarlo");
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
  }
});
