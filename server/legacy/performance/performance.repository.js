// Acceso a datos para Performance operativa. Sin reglas de negocio acá —
// eso vive en performance.service.js.
const { pool } = require("../../config/database");

const ENVIOS_SELECT_FIELDS = `
  numero_tracking,
  estado,
  estado_ml,
  fecha_estado,
  fecha_colecta,
  cadete,
  nombre_fantasia,
  razon_social,
  cp,
  zona,
  zonas,
  origen,
  metodo_envio
`;

// `legacy.envios` no tiene índice sobre `fecha_estado` ni `fecha_colecta`
// (son TEXT libres, ver server/config/database.js) así que cualquier WHERE
// sobre esas columnas ya implica un seq scan del lado de Postgres. Esta
// consulta no evita ese scan, pero sí evita traer TODO el historial a Node:
// filtra por un rango de calendario amplio (con margen) usando comparación
// de texto sobre AMBOS campos de fecha con OR, porque no sabemos de
// antemano cuál de los dos viene en formato comparable para una fila dada.
// El recorte exacto por día/hora se hace después en JS con el parser
// tolerante a formato (performance.periods.js) — acá solo se acota el
// volumen.
//
// BUG HISTÓRICO (corregido acá): comparar `fecha_estado >= $1 AND < $2`
// directo como TEXT contra límites ISO ("YYYY-MM-DD") es una comparación
// LEXICOGRÁFICA, no cronológica. La auditoría del dataset real de
// `legacy.envios` (2026-09) mostró que ~99.9% de las filas vienen en
// formato "DD/MM/YYYY HH:MM" (carga real de Lightdata/Excel legacy, sin
// segundos) — con el filtro viejo, CUALQUIER fecha real de esas quedaba
// excluida (p.ej. "27/08/2026 18:55" nunca es >= "2026-08-25" en orden de
// bytes porque '7' > '0' en la segunda posición), y Performance mostraba 0
// registros pese a haber miles en la ventana pedida.
//
// Solución: normalizar acá, DENTRO de la query, ambos formatos conocidos
// ("YYYY-MM-DD..." e "DD/MM/YYYY..." o "DD-MM-YYYY...") a una clave de texto
// comparable "YYYY-MM-DD" usando SOLO funciones de texto (substring,
// regexp_match, lpad, concatenación) — NUNCA un cast a date/timestamp. Un
// valor arbitrario/roto (p.ej. "sin fecha") simplemente no matchea ninguno
// de los dos patrones y da NULL: la fila queda afuera de este prefiltro sin
// romper la query por una sola fila inválida (los split_part/regexp_match
// sobre texto libre no lanzan excepción, a diferencia de `::timestamp`).
//
// Estos DOS patrones (ISO y DMY con '/' o '-') son exactamente los mismos
// que reconoce el parser tolerante en JS (`ISO_LIKE_RE` / `DMY_RE` en
// performance.periods.js). Si se agrega un formato nuevo ahí, replicarlo
// acá también — este prefiltro SQL es deliberadamente un superconjunto
// laxo (nunca decide sola una inclusión/exclusión fina de hora): el recorte
// exacto de día/hora sigue siendo responsabilidad única de
// `parseFechaEstado` en JS. Por eso una fila que el SQL deja pasar pero que
// el parser tolerante no puede leer se sigue contando en
// `dataQuality.unparseableDatesInWindow` como antes.
//
// Capa transitoria: cuando Performance migre a `public.deliveries` (con
// fechas tipadas), esta normalización desaparece completa junto con esta
// función.
const DMY_CAPTURE_RE = String.raw`^(\d{1,2})[/-](\d{1,2})[/-](\d{4})`;
const ISO_CAPTURE_RE = String.raw`^(\d{4}-\d{2}-\d{2})`;

async function fetchEnviosForWindow(fromKeyInclusive, toKeyExclusive) {
  const { rows } = await pool.query(
    `WITH raw AS (
       SELECT ${ENVIOS_SELECT_FIELDS},
              substring(fecha_estado from '${ISO_CAPTURE_RE}') AS iso_estado,
              regexp_match(fecha_estado, '${DMY_CAPTURE_RE}') AS dmy_estado,
              substring(fecha_colecta from '${ISO_CAPTURE_RE}') AS iso_colecta,
              regexp_match(fecha_colecta, '${DMY_CAPTURE_RE}') AS dmy_colecta
         FROM legacy.envios
     ),
     normalized AS (
       SELECT ${ENVIOS_SELECT_FIELDS},
              COALESCE(
                iso_estado,
                dmy_estado[3] || '-' || lpad(dmy_estado[2], 2, '0') || '-' || lpad(dmy_estado[1], 2, '0')
              ) AS fecha_estado_key,
              COALESCE(
                iso_colecta,
                dmy_colecta[3] || '-' || lpad(dmy_colecta[2], 2, '0') || '-' || lpad(dmy_colecta[1], 2, '0')
              ) AS fecha_colecta_key
         FROM raw
     )
     SELECT ${ENVIOS_SELECT_FIELDS}
       FROM normalized
      WHERE (fecha_estado_key IS NOT NULL AND fecha_estado_key >= $1 AND fecha_estado_key < $2)
         OR (fecha_colecta_key IS NOT NULL AND fecha_colecta_key >= $1 AND fecha_colecta_key < $2)
      LIMIT 50000`,
    [fromKeyInclusive, toKeyExclusive]
  );
  return rows;
}

module.exports = {
  fetchEnviosForWindow,
};
