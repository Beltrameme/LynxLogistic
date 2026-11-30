// Preview temporal de geocodificación masiva: identificado por previewId,
// vive en memoria de ESTE proceso con un TTL corto. Deliberadamente no es
// infraestructura nueva (nada de Redis/colas/jobs): es un Map en memoria
// porque el MVP corre en un solo proceso Node y un lote se confirma pocos
// minutos después de evaluarlo. Si el proceso se reinicia en el medio, el
// preview se pierde sin dejar nada a medio escribir — el admin simplemente
// vuelve a evaluar. No hay ninguna escritura pendiente en DB asociada al
// preview en sí (ver batchGeocodeService: preview no escribe nada).

const TTL_MS = 30 * 60 * 1000; // 30 minutos

const store = new Map();

function sweep() {
  const now = Date.now();
  for (const [id, batch] of store) {
    if (now - batch.createdAt > TTL_MS) store.delete(id);
  }
}

function save(previewId, data) {
  sweep();
  store.set(previewId, data);
}

function get(previewId) {
  const batch = store.get(previewId);
  if (!batch) return null;
  if (Date.now() - batch.createdAt > TTL_MS) {
    store.delete(previewId);
    return null;
  }
  return batch;
}

function remove(previewId) {
  store.delete(previewId);
}

module.exports = { save, get, remove };
