// Seguimiento de un envío para quien lo consulta desde afuera (API externa y
// página pública): el recorrido con sus horarios y el nombre de pila del
// chofer.
//
// Recorrido: sale de webhook_events, que ya llega sin repetidos (solo se
// inserta cuando el estado público cambia de verdad). Si el envío todavía no
// tiene ninguna fila, se informa solo el estado actual.
//
// Chofer: primero el de Lynx (effectiveDriver.js). Si el envío se opera por
// LightData (vínculo en native_lightdata_links), el `cadete` que informa
// LightData es un usuario («sebastianmedina»), no un nombre: se resuelve al
// chofer de Lynx por driver_data.lightdata_username o por sus alias, igual
// que las liquidaciones. Un cadete sin chofer de Lynx queda sin nombre.
// Hacia afuera sale SOLO el nombre de pila, y recién cuando el envío salió a
// reparto: antes, el que lo tiene es quien lo colectó.

const { EFFECTIVE_DRIVER_JOIN } = require("./effectiveDriver");

const TRACE_DRIVER_JOIN = `${EFFECTIVE_DRIVER_JOIN}
       LEFT JOIN LATERAL (
         SELECT tu.first_name
           FROM public.native_lightdata_links nl
           JOIN legacy.envios le ON le.lightdata_id = nl.lightdata_id
           JOIN public.driver_data tdd ON tdd.id = COALESCE(
                  (SELECT x.id FROM public.driver_data x
                    WHERE lower(btrim(x.lightdata_username)) = lower(btrim(le.cadete)) LIMIT 1),
                  (SELECT a.driver_id FROM public.driver_legacy_alias a
                    WHERE lower(btrim(a.lightdata_username)) = lower(btrim(le.cadete)) LIMIT 1))
           JOIN public.users tu ON tu.id = tdd.user_id
          WHERE nl.delivery_id = d.id AND nl.unlinked_at IS NULL
            AND btrim(COALESCE(le.cadete, '')) <> ''
          LIMIT 1) twd ON TRUE`;

const TRACE_DRIVER_COLUMNS = `edu.first_name AS driver_first_name, twd.first_name AS twin_driver_first_name`;

const WITH_DRIVER = new Set(["OUT_FOR_DELIVERY", "NOT_DELIVERED", "DELIVERED"]);

// «SEBASTIAN» / «juan carlos» -> «Sebastian» / «Juan». null si no hay nombre.
function firstName(value) {
  const word = String(value ?? "").trim().split(/\s+/)[0];
  if (!word) return null;
  return word.charAt(0).toLocaleUpperCase("es") + word.slice(1).toLocaleLowerCase("es");
}

function driverName(row) {
  if (!row || !WITH_DRIVER.has(row.ops_status)) return null;
  return firstName(row.driver_first_name) ?? firstName(row.twin_driver_first_name);
}

async function loadTimeline(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT event_type, public_status, occurred_at
       FROM public.webhook_events
      WHERE delivery_id = $1
      ORDER BY id ASC`,
    [deliveryId]
  );
  return rows;
}

// `current` = { public_status, at }: lo único que se informa sin historial.
function timelineJson(timelineRows, current) {
  if (timelineRows.length) {
    return timelineRows.map((e) => ({ public_status: e.public_status, event_type: e.event_type, occurred_at: e.occurred_at }));
  }
  return [{ public_status: current.public_status, event_type: null, occurred_at: current.at }];
}

module.exports = { TRACE_DRIVER_JOIN, TRACE_DRIVER_COLUMNS, firstName, driverName, loadTimeline, timelineJson };
