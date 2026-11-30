// Historial operativo de un envío: dónde está hoy (estado, estantería,
// geolocalización) y todo lo que le pasó (ingreso, estanteado, movido, salió,
// entregado), con quién lo hizo y cuándo. Los eventos se registran desde el
// PR 2 (delivery_ops_events) pero ninguna pantalla los mostraba: el operador
// que movía un bulto no tenía dónde ver el rastro.

async function historialDeEnvio(db, deliveryId) {
  const id = Number(deliveryId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("id inválido");

  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking::text AS tracking, d.lynx_code, d.tipo_envio, d.codigo_postal, d.postal_code_norm,
            d.nombre_fantasia AS store, d.nombre_destinatario AS receiver,
            ds.status, ds.status_ml, ds.ops_status, ds.ops_status_at, ds.ops_updated_by, ds.geo_status, ds.geo_source,
            ds.shelf_id::int AS shelf_id, s.code AS shelf_code, s.name AS shelf_name, ds.shelved_at
       FROM public.deliveries d
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.warehouse_shelves s ON s.id = ds.shelf_id
      WHERE d.id = $1`,
    [id]
  );
  if (!rows.length) return null;

  const eventos = await db.query(
    `SELECT e.id::int AS id, e.from_status, e.to_status, e.source, e.actor, e.notes, e.at,
            e.route_id::int AS route_id, r.type AS route_type, to_char(r.scheduled_date, 'YYYY-MM-DD') AS route_date,
            e.route_stop_id::int AS route_stop_id
       FROM public.delivery_ops_events e
       LEFT JOIN public.routes r ON r.id = e.route_id
      WHERE e.delivery_id = $1
      ORDER BY e.at, e.id`,
    [id]
  );
  return { delivery: rows[0], events: eventos.rows };
}

module.exports = { historialDeEnvio };
