// Reparación ÚNICA: completa la fecha efectiva de colecta
// (delivery_status.collected_at) de los envíos que LightData informó como
// colectados y que en Current quedaron sin ella: los anteriores a la columna
// (se creó sin reconstruir el histórico) y los que trajo una instancia de la
// API con el código anterior.
//
//   PGHOST=... PGUSER=... PGPASSWORD=... PGDATABASE=... \
//     node scripts/lightdata-completar-fecha-colecta.js --desde 2026-11-01 [--hasta 2026-11-18] [--aplicar]
//
// Sin --aplicar es un ENSAYO: la sesión de Postgres queda en solo lectura y
// solo imprime qué haría. Con --aplicar escribe, cada envío en su transacción.
//
// No tiene regla propia: usa la puerta única de la colecta
// (collectionService.recordCollection), la misma del sincronizador:
//   - la fecha sale de legacy.envios.fecha_colecta (nunca se inventa);
//   - si un envío tiene varias filas de LightData queda la más temprana;
//   - solo ENTERED pasa a COLLECTED (con su evento); un estado posterior no
//     se mueve; status_ml y status no se tocan.
// Solo toma envíos SIN collected_at: se puede cortar y volver a correr.
// --desde/--hasta son días de colecta en hora de Argentina, inclusive.
// Imprime totales e ids, nunca datos del comprador.

const { Pool } = require("pg");
const collection = require("../current/delivery/collectionService");
const exceptions = require("../current/integrations/integrationExceptions");

const PROVIDER = "lightdata";
const AR_OFFSET_MS = 3 * 60 * 60 * 1000; // Argentina: UTC-3 fijo, sin horario de verano.
const NOTES = "fecha de colecta completada desde LightData (reparación)";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// { value, utc } de parseLegacyCollectedAt → hora local de Argentina como
// "YYYY-MM-DD HH:MM:SS" (se compara como texto: día y orden).
function arLocal(at) {
  const ms = at.utc ? Date.parse(at.value) - AR_OFFSET_MS : Date.parse(`${at.value}Z`);
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

// Envíos de Current vinculados a LightData, sin fecha de colecta, con su(s)
// fila(s) de Legacy. Una fila por referencia.
async function candidates(db) {
  const { rows } = await db.query(
    `SELECT r.delivery_id::int AS delivery_id, r.external_id AS lightdata_id, e.fecha_colecta, ds.ops_status
       FROM public.delivery_external_refs r
       JOIN public.delivery_status ds ON ds.delivery_id = r.delivery_id
       JOIN legacy.envios e ON e.lightdata_id = CASE WHEN r.external_id ~ '^[0-9]{1,18}$' THEN r.external_id::bigint END
      WHERE r.provider = $1 AND ds.collected_at IS NULL
      ORDER BY r.delivery_id, r.id`,
    [PROVIDER]
  );
  return rows;
}

// Qué se haría: una entrada por envío, con la fecha más temprana legible
// dentro del rango. Sin fecha o ilegible: se cuenta y no se toca.
function plan(rows, { desde, hasta = null }) {
  const byDelivery = new Map();
  const out = { sin_fecha_en_lightdata: 0, fecha_ilegible: 0, fuera_de_rango: 0, con_varias_filas: 0 };
  for (const row of rows) {
    const raw = String(row.fecha_colecta ?? "").trim();
    if (!raw) { out.sin_fecha_en_lightdata += 1; continue; }
    const at = collection.parseLegacyCollectedAt(raw);
    if (!at) { out.fecha_ilegible += 1; continue; }
    const local = arLocal(at);
    const prev = byDelivery.get(row.delivery_id);
    if (prev) {
      prev.refs.push(row.lightdata_id);
      if (local < prev.local) Object.assign(prev, { at, local });
    } else {
      byDelivery.set(row.delivery_id, { deliveryId: row.delivery_id, at, local, ops: row.ops_status, refs: [row.lightdata_id] });
    }
  }
  const items = [];
  for (const it of byDelivery.values()) {
    const day = it.local.slice(0, 10);
    if (day < desde || (hasta && day > hasta)) { out.fuera_de_rango += 1; continue; }
    if (it.refs.length > 1) out.con_varias_filas += 1;
    items.push(it);
  }
  return { items, ...out };
}

function summarize(p) {
  const porDia = {}, porEstado = {};
  for (const it of p.items) {
    const day = it.local.slice(0, 10);
    porDia[day] = (porDia[day] ?? 0) + 1;
    porEstado[it.ops] = (porEstado[it.ops] ?? 0) + 1;
  }
  const { items, ...rest } = p;
  return {
    a_completar: items.length, pasan_a_colectado: porEstado.ENTERED ?? 0, ...rest,
    por_estado_actual: porEstado, por_dia_de_colecta: Object.fromEntries(Object.entries(porDia).sort()),
  };
}

// Aplica el plan. Cada envío en su transacción: uno que falla no frena a los
// demás y queda para la próxima corrida (sigue sin collected_at).
async function apply(pool, items, { log = console, every = 2000 } = {}) {
  const out = { completados: 0, pasaron_a_colectado: 0, ya_tenian_fecha: 0, errores: 0, ids_con_error: [] };
  for (const it of items) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Otra pasada (el sincronizador) pudo completarlo mientras tanto.
      const { rows } = await client.query(`SELECT collected_at FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`, [it.deliveryId]);
      if (rows[0]?.collected_at) {
        out.ya_tenian_fecha += 1;
      } else {
        const r = await collection.recordCollection(client, it.deliveryId, {
          at: it.at, source: collection.SOURCES.LIGHTDATA, actor: "lightdata", notes: NOTES,
        });
        for (const ref of it.refs) {
          await exceptions.resolveExceptions(client, {
            provider: PROVIDER, externalId: ref, reason: exceptions.REASONS.COLLECTION_DATE_UNREADABLE, by: "lightdata-reparacion",
          });
        }
        out.completados += 1;
        if (r.transitioned) out.pasaron_a_colectado += 1;
      }
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch (_) { /* conexión rota */ }
      out.errores += 1;
      if (out.ids_con_error.length < 50) out.ids_con_error.push(it.deliveryId);
      log.error(`[fecha-colecta] envío ${it.deliveryId}: ${err.message}`);
    } finally {
      client.release();
    }
    const done = out.completados + out.ya_tenian_fecha + out.errores;
    if (every && done % every === 0) log.log(`[fecha-colecta] ${done}/${items.length}`);
  }
  return out;
}

async function run(pool, { desde, hasta = null, aplicar = false, log = console } = {}) {
  if (!DAY.test(String(desde ?? ""))) throw new Error("falta --desde AAAA-MM-DD (día de colecta, hora de Argentina)");
  if (hasta != null && !DAY.test(String(hasta))) throw new Error("--hasta debe ser AAAA-MM-DD");
  const p = plan(await candidates(pool), { desde, hasta });
  const result = { modo: aplicar ? "APLICAR" : "ENSAYO (no escribe)", desde, hasta, ...summarize(p) };
  if (aplicar) result.resultado = await apply(pool, p.items, { log });
  return result;
}

module.exports = { run, plan, summarize, apply, candidates, arLocal };

if (require.main === module) {
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
  const aplicar = process.argv.includes("--aplicar");
  // Ensayo: la sesión no puede escribir aunque el código quisiera.
  const pool = new Pool({ max: 2, ...(aplicar ? {} : { options: "-c default_transaction_read_only=on" }) });
  run(pool, { desde: arg("desde"), hasta: arg("hasta"), aplicar })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exitCode = r.resultado?.errores ? 2 : 0; })
    .catch((err) => { console.error(err.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
