// Procesamiento masivo de geolocalización (Fase 2, cierre). Flujo de dos
// pasos, deliberadamente conservador:
//
//   runPreview()  geocodifica pendientes, evalúa confidence con la MISMA
//                 evaluateGeocodeCandidate() de la resolución individual
//                 (nunca un segundo algoritmo), NO escribe nada en DB, y
//                 guarda el resultado en batchStore bajo un previewId.
//   runConfirm()  aplica EXACTAMENTE los candidatos HIGH de ESE preview —
//                 nunca vuelve a llamar al geocoder — reutilizando
//                 geoService.resolveManually() y
//                 shelfService.reclassifyIfShelved() sin duplicar reglas.
//
// Límites y ritmo (justificados, no arbitrarios):
//   - MAX_LIMIT=150: nginx.conf tiene proxy_read_timeout=120s delante de la
//     API. A PACING_MS=550ms por request (bajo el free tier de LocationIQ,
//     2 req/seg), 150 pendientes tardan ~82s — deja margen real contra el
//     límite de 120s. Pedir más de MAX_LIMIT no lo estira: se recorta acá.
//   - Secuencial, sin paralelismo: un lote grande no debe golpear a
//     LocationIQ en ráfaga ni competir por conexiones de Postgres.
//   - Cada confirmación individual es su PROPIA transacción corta (no una
//     transacción para todo el lote): ni mantiene la conexión ocupada
//     mientras espera una request HTTP externa (no hay ninguna durante el
//     confirm) ni dejaría un error de un Delivery afectando a los demás.

const crypto = require("crypto");
const geoService = require("../geoService");
const shelves = require("../../warehouse/shelfService");
const geocodeService = require("./geocodeService");
const batchStore = require("./batchStore");

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 150;
const PACING_MS = 550;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// La misma prioridad que ya usa GeoResolutionPanel en el frontend para
// elegir la propuesta entre varios candidatos de una búsqueda.
function pickBestCandidate(candidates) {
  if (!candidates || !candidates.length) return null;
  const rank = { high: 2, medium: 1, low: 0 };
  return [...candidates].sort((a, b) => rank[b.confidence.level] - rank[a.confidence.level])[0];
}

function summarize(items) {
  const out = { evaluated: items.length, high: 0, medium: 0, low: 0, errors: 0 };
  for (const it of items) {
    if (it.level === "error") out.errors += 1;
    else out[it.level] += 1;
  }
  return out;
}

// Geocodifica los pendientes (hasta el límite), evalúa confidence y guarda
// el resultado bajo un previewId. NO escribe nada en `deliveries` ni en
// `delivery_status`: es enteramente de lectura + llamadas al geocoder.
async function runPreview(pool, { limit, actor } = {}) {
  const cappedLimit = Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const pending = await geoService.listPending(pool, { limit: cappedLimit });

  const items = [];
  for (let i = 0; i < pending.length; i += 1) {
    const d = pending[i];
    // CP operativo: el mismo criterio que la resolución individual
    // (confirmed_postal_code si existe, si no el recibido). Nunca
    // observaciones, nunca el provider de origen.
    const cpOperativo = d.confirmed_postal_code || d.codigo_postal || "";
    const base = {
      deliveryId: d.id,
      tracking: d.tracking,
      store: d.store,
      direccion: d.direccion,
      codigoPostal: d.codigo_postal,
      localidad: d.localidad,
      provincia: d.provincia,
    };
    try {
      const candidates = await geocodeService.searchAddress({
        direccion: d.direccion, codigoPostal: cpOperativo, localidad: d.localidad, provincia: d.provincia,
      });
      const best = pickBestCandidate(candidates);
      items.push({ ...base, candidate: best, level: best ? best.confidence.level : "low" });
    } catch (err) {
      // Un Delivery que falla (geocoder caído, dirección rarísima) no
      // aborta el lote: queda marcado como error y se sigue con el resto.
      items.push({ ...base, candidate: null, level: "error", error: err.message });
    }
    if (i < pending.length - 1) await sleep(PACING_MS);
  }

  const previewId = crypto.randomUUID();
  batchStore.save(previewId, { createdAt: Date.now(), createdBy: actor || null, items });

  return { previewId, ...summarize(items), items };
}

// Aplica los candidatos HIGH de un preview ya evaluado. Nunca vuelve a
// geocodificar. Antes de escribir cada uno, re-chequea que siga pending
// (con FOR UPDATE dentro de su propia transacción corta): si otro operador
// ya lo resolvió entre el preview y esta confirmación, se saltea sin pisar
// nada. shelf_id nunca se mueve automáticamente (reclassifyIfShelved).
async function runConfirm(pool, { previewId, deliveryIds, actor } = {}) {
  const batch = batchStore.get(previewId);
  if (!batch) {
    throw new geocodeService.GeocodeError("El preview expiró o no existe. Volvé a evaluar los pendientes.", 410);
  }

  const wanted = Array.isArray(deliveryIds) && deliveryIds.length
    ? new Set(deliveryIds.map(Number))
    : null;
  const highItems = batch.items.filter(
    (it) => it.level === "high" && it.candidate && (!wanted || wanted.has(it.deliveryId))
  );

  const confirmed = [];
  const alreadyResolved = [];
  const errors = [];

  for (const item of highItems) {
    let client;
    try {
      client = await pool.connect();
      await client.query("BEGIN");

      const cur = await client.query(
        `SELECT geo_status FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`,
        [item.deliveryId]
      );
      if (!cur.rows.length || cur.rows[0].geo_status !== "pending") {
        await client.query("ROLLBACK");
        alreadyResolved.push({ deliveryId: item.deliveryId, tracking: item.tracking });
        continue;
      }

      // Mismo camino que la resolución individual: geo_source queda
      // 'manual' (es una acción explícitamente aprobada por un ADMIN, no
      // hace falta un source nuevo para eso) y confirmed_postal_code no se
      // toca — los HIGH ya tenían el CP operativo consistente.
      await geoService.resolveManually(client, item.deliveryId, {
        latitude: item.candidate.latitude, longitude: item.candidate.longitude, actor,
      });
      const shelf = await shelves.reclassifyIfShelved(client, item.deliveryId);

      await client.query("COMMIT");
      confirmed.push({ deliveryId: item.deliveryId, tracking: item.tracking, misplaced: shelf.misplaced });
    } catch (err) {
      try { await client?.query("ROLLBACK"); } catch {}
      errors.push({ deliveryId: item.deliveryId, tracking: item.tracking, error: err.message });
    } finally {
      client?.release?.();
    }
  }

  // Preview de un solo uso: evita confirmar el mismo lote dos veces.
  batchStore.remove(previewId);

  return {
    confirmed,
    already_resolved: alreadyResolved,
    errors,
    medium_pending: batch.items.filter((it) => it.level === "medium").length,
    low_pending: batch.items.filter((it) => it.level === "low" || it.level === "error").length,
  };
}

module.exports = { runPreview, runConfirm, pickBestCandidate, DEFAULT_LIMIT, MAX_LIMIT, PACING_MS };
