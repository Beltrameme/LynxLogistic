// Referencias externas de un Delivery (tabla delivery_external_refs): la
// identidad del envío en cada proveedor (Mercado Libre, LightData, a futuro
// Tienda Nube o WooCommerce). Única por (provider, external_id) en toda la
// base, sin importar la tienda.

const PROVIDERS = Object.freeze({
  MERCADOLIBRE: "mercadolibre",
  LIGHTDATA: "lightdata",
});

function normRef(ref) {
  if (!ref || !ref.provider) return null;
  const externalId = ref.externalId === undefined || ref.externalId === null ? "" : String(ref.externalId).trim();
  if (!externalId) return null;
  return { provider: String(ref.provider), externalId };
}

// Delivery que ya tiene alguna de estas referencias, o null. Si dos
// referencias apuntan a Deliveries distintos (no debería pasar) gana la
// primera de la lista: el caller la pasa en orden de confianza.
async function findDeliveryByRefs(db, refs) {
  for (const ref of refs.map(normRef).filter(Boolean)) {
    const { rows } = await db.query(
      `SELECT delivery_id::int AS delivery_id FROM public.delivery_external_refs
        WHERE provider = $1 AND external_id = $2`,
      [ref.provider, ref.externalId]
    );
    if (rows.length) return rows[0].delivery_id;
  }
  return null;
}

// Agrega las referencias que falten. Una referencia que ya apunta a OTRO
// Delivery no se mueve: se devuelve en `conflicts` para que el caller decida.
async function attachRefs(db, deliveryId, refs) {
  const added = [];
  const conflicts = [];
  for (const ref of refs.map(normRef).filter(Boolean)) {
    const { rows } = await db.query(
      `INSERT INTO public.delivery_external_refs (delivery_id, provider, external_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (provider, external_id) DO NOTHING
       RETURNING id`,
      [deliveryId, ref.provider, ref.externalId]
    );
    if (rows.length) { added.push(ref); continue; }
    const owner = await findDeliveryByRefs(db, [ref]);
    if (owner !== deliveryId) conflicts.push({ ...ref, deliveryId: owner });
  }
  return { added, conflicts };
}

// Referencias de un Delivery, para mostrar o para decidir (p. ej. la cola de
// etiquetas excluye los que ya traen etiqueta de LightData).
async function refsOf(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT provider, external_id FROM public.delivery_external_refs WHERE delivery_id = $1 ORDER BY id`,
    [deliveryId]
  );
  return rows.map((r) => ({ provider: r.provider, externalId: r.external_id }));
}

module.exports = { PROVIDERS, findDeliveryByRefs, attachRefs, refsOf };
