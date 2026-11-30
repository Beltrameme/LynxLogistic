// Chofer efectivo de un envío: quién lo tiene (o lo tuvo) a cargo según la
// operación real, no según la asignación manual vieja.
//
// La asignación operativa vive en los recorridos (route_stop_deliveries +
// routes.driver_id): escanear «Asignarme», aceptar una oferta, un Turbo o
// sumar el envío a un reparto la escriben ahí y nunca en deliveries.driver_id.
// Ese campo queda como la asignación manual Legacy del panel (PUT
// /v2/deliveries/:id/driver, que el chofer acepta o rechaza). Por eso Lista
// de envíos mostraba «Sin asignar» con el envío en la calle (recorrido #351).
//
// Orden de la regla (gana la primera que aplica):
//   1. ROUTE            en un reparto o Turbo abierto, sin resultado ni liberado:
//                       el chofer del recorrido (null si todavía no tiene: el
//                       envío está reservado y la asignación manual no manda).
//   2. BAUL             no entregado: el chofer del último intento, el que lo
//                       tiene en su Baúl (misma regla que ops.holderDriverId).
//   3. ROUTE_DELIVERED  entregado en un reparto o Turbo: el chofer que lo entregó.
//   4. LEGACY           deliveries.driver_id, la asignación manual.
// Colectas (PICKUP) no cuentan: quien colecta no es quien entrega. Con dos
// recorridos abiertos gana el más nuevo, como claimService.openRouteOf. No
// debería pasar (lo evita la aplicación; la base no lo impide), así que no
// se esconde: effective_active_routes cuenta en cuántos recorridos abiertos
// está el envío, y más de 1 es una inconsistencia para revisar.
//
// Es SQL para sumar a una consulta que ya tiene el envío (`d`) y su estado
// (`ds`): una sola consulta para toda la lista, sin una por envío.

const EFFECTIVE_DRIVER_JOIN = `
       LEFT JOIN LATERAL (
         SELECT x.driver_id, x.source, x.route_id, x.active_routes FROM (
           SELECT r.driver_id::int AS driver_id, 'ROUTE'::text AS source, r.id::int AS route_id, 1 AS rank,
                  count(*) OVER ()::int AS active_routes
             FROM public.route_stop_deliveries rsd
             JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
             JOIN public.routes r ON r.id = rs.route_id
            WHERE rsd.delivery_id = d.id AND rsd.outcome IS NULL AND rsd.released_at IS NULL
              AND r.type IN ('DELIVERY','TURBO') AND r.status NOT IN ('COMPLETED','CANCELLED')
           UNION ALL
           (SELECT r.driver_id::int, 'BAUL', r.id::int, 2, 0
              FROM public.delivery_ops_events e
              JOIN public.routes r ON r.id = e.route_id
             WHERE ds.ops_status = 'NOT_DELIVERED' AND e.delivery_id = d.id AND e.to_status = 'NOT_DELIVERED'
             ORDER BY e.id DESC LIMIT 1)
           UNION ALL
           SELECT r.driver_id::int, 'ROUTE_DELIVERED', r.id::int, 3, 0
             FROM public.route_stop_deliveries rsd
             JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
             JOIN public.routes r ON r.id = rs.route_id
            WHERE ds.ops_status = 'DELIVERED' AND rsd.delivery_id = d.id AND rsd.outcome = 'DELIVERED'
              AND rsd.released_at IS NULL AND r.type IN ('DELIVERY','TURBO')
           UNION ALL
           SELECT d.driver_id::int, 'LEGACY', NULL::int, 4, 0 WHERE d.driver_id IS NOT NULL
         ) x
         ORDER BY x.rank, x.route_id DESC NULLS LAST
         LIMIT 1) ed ON TRUE
       LEFT JOIN public.driver_data edd ON edd.id = ed.driver_id
       LEFT JOIN public.users edu ON edu.id = edd.user_id`;

const EFFECTIVE_DRIVER_COLUMNS = `ed.driver_id AS effective_driver_id, ed.source AS effective_driver_source,
              ed.route_id AS effective_route_id, COALESCE(ed.active_routes, 0) AS effective_active_routes,
              edu.first_name AS effective_driver_first_name, edu.last_name AS effective_driver_last_name`;

module.exports = { EFFECTIVE_DRIVER_JOIN, EFFECTIVE_DRIVER_COLUMNS };
