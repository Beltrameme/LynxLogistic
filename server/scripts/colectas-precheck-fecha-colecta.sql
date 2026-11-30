-- Chequeo previo (SOLO LECTURA) antes de desplegar la conciliación por fecha
-- de colecta (delivery_status.collected_at) en lugar de la fecha sistema
-- (fecha_wynflex). No escribe nada: se corre en una sesión de solo lectura.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f server/scripts/colectas-precheck-fecha-colecta.sql
--
-- Si la consulta 2 devuelve filas, NO activar el criterio nuevo hasta
-- resolverlas (no se aprueba nada automáticamente ni se inventan fechas).

BEGIN TRANSACTION READ ONLY;

-- 0. Modo del sincronizador LightData → Current que registró la base
--    (lo escribe el job al arrancar; 'off' no deja fila). Debe ser 'on'.
SELECT name, mode, since, last_run_at, last_result->'counts' AS ultimas_decisiones
  FROM public.integration_sync_state WHERE name = 'lightdata';

-- 1. ¿Existe ya la columna collected_at? (la crea migration.sql al arrancar
--    la API nueva). Si devuelve 0, todavía no se desplegó e5112e4: TODOS los
--    envíos están sin fecha de colecta y la consulta 2 no se puede correr.
SELECT count(*) AS columna_collected_at
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'delivery_status' AND column_name = 'collected_at';

-- 2. Conciliaciones PENDIENTES (y con DIFERENCIA, que se pueden re-decidir)
--    cuyo total cambiaría con el criterio nuevo: por tienda y fecha de la
--    colecta, total por fecha sistema (criterio actual) contra total por
--    fecha de colecta (criterio nuevo), y cuántos envíos del día no tienen
--    fecha de colecta. `queda_sin_saldo`: la cantidad declarada ya no entra
--    en el disponible nuevo (aprobarla daría 409).
WITH pendientes AS (
  SELECT p.route_stop_id, p.store_id, r.scheduled_date AS fecha, p.declared_count, p.reconciliation_status
    FROM public.route_stop_pickups p
    JOIN public.route_stops rs ON rs.id = p.route_stop_id
    JOIN public.routes r       ON r.id = rs.route_id
   WHERE p.store_id IS NOT NULL
     AND p.reconciliation_status IN ('PENDIENTE', 'DIFERENCIA')
     AND r.status <> 'CANCELLED'
),
dias AS (SELECT DISTINCT store_id, fecha FROM pendientes),
totales AS (
  SELECT x.store_id, x.fecha,
         count(*) FILTER (WHERE ds.fecha_wynflex >= x.fecha AND ds.fecha_wynflex < x.fecha + 1)                            AS total_fecha_sistema,
         count(*) FILTER (WHERE ds.collected_at  >= x.fecha AND ds.collected_at  < x.fecha + 1)                            AS total_fecha_colecta,
         count(*) FILTER (WHERE ds.fecha_wynflex >= x.fecha AND ds.fecha_wynflex < x.fecha + 1 AND ds.collected_at IS NULL) AS sin_fecha_colecta
    FROM dias x
    JOIN public.deliveries d       ON d.store_id = x.store_id
    JOIN public.delivery_status ds ON ds.delivery_id = d.id
   WHERE (ds.ops_status IS NULL OR ds.ops_status <> 'CANCELLED')
     AND ((ds.fecha_wynflex >= x.fecha AND ds.fecha_wynflex < x.fecha + 1)
       OR (ds.collected_at  >= x.fecha AND ds.collected_at  < x.fecha + 1))
   GROUP BY x.store_id, x.fecha
),
aprobado AS (
  SELECT p.store_id, r.scheduled_date AS fecha, sum(p.reconciliation_amount) AS aprobado
    FROM public.route_stop_pickups p
    JOIN public.route_stops rs ON rs.id = p.route_stop_id
    JOIN public.routes r       ON r.id = rs.route_id
   WHERE p.reconciliation_status = 'APROBADA'
   GROUP BY 1, 2
)
SELECT pe.fecha, pe.store_id, sd.nombre_fantasia AS tienda, pe.route_stop_id, pe.reconciliation_status,
       pe.declared_count,
       COALESCE(t.total_fecha_sistema, 0) AS total_fecha_sistema,
       COALESCE(t.total_fecha_colecta, 0) AS total_fecha_colecta,
       COALESCE(t.sin_fecha_colecta, 0)   AS sin_fecha_colecta,
       COALESCE(a.aprobado, 0)            AS ya_aprobado_dia,
       (pe.declared_count IS NOT NULL
        AND pe.declared_count > COALESCE(t.total_fecha_colecta, 0) - COALESCE(a.aprobado, 0)) AS queda_sin_saldo
  FROM pendientes pe
  LEFT JOIN totales t  ON t.store_id = pe.store_id AND t.fecha = pe.fecha
  LEFT JOIN aprobado a ON a.store_id = pe.store_id AND a.fecha = pe.fecha
  LEFT JOIN public.store_data sd ON sd.id = pe.store_id
 WHERE COALESCE(t.total_fecha_sistema, 0) <> COALESCE(t.total_fecha_colecta, 0)
 ORDER BY pe.fecha DESC, pe.store_id, pe.route_stop_id;

-- 3. Resumen de la consulta 2.
WITH pendientes AS (
  SELECT p.route_stop_id, p.store_id, r.scheduled_date AS fecha
    FROM public.route_stop_pickups p
    JOIN public.route_stops rs ON rs.id = p.route_stop_id
    JOIN public.routes r       ON r.id = rs.route_id
   WHERE p.store_id IS NOT NULL AND p.reconciliation_status IN ('PENDIENTE', 'DIFERENCIA') AND r.status <> 'CANCELLED'
)
SELECT count(*) AS conciliaciones_pendientes,
       count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
          WHERE d.store_id = pe.store_id AND ds.collected_at IS NULL
            AND (ds.ops_status IS NULL OR ds.ops_status <> 'CANCELLED')
            AND ds.fecha_wynflex >= pe.fecha AND ds.fecha_wynflex < pe.fecha + 1)) AS dependen_de_envios_sin_fecha_colecta
  FROM pendientes pe;

ROLLBACK;
