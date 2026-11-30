// Envío NATIVO de Lynx: el que nació dentro de Lynx (alta del panel o
// External API) y no en un proveedor (Mercado Libre, LightData). Es la
// única regla que deciden el seguimiento público desde la WebApp y la
// vista previa de etiquetas -- nunca una segunda interpretación.
//
// Por qué NO alcanza con `lynx_code IS NOT NULL`: el código LP lo puede
// recibir cualquier envío -- "Imprimir etiqueta" en el detalle del panel
// (POST /v2/deliveries/:id/label) y la reimpresión en planta
// (POST /v2/warehouse/deliveries/:id/label) llaman ensureCode() sin mirar
// el origen, así que un envío de Mercado Libre también puede terminar con
// un LP. Tener código es "tiene etiqueta Lynx", no "es de Lynx".
//
// La marca real es `deliveries.method`, que ninguna ruta edita después del
// alta (PUT /v2/deliveries/:id no la toca):
//   'manual'   -> alta del panel (Admin/Seller), delivery.js POST /
//   'external' -> External API, seller/external.js POST /deliveries
// Ojo con la mayúscula: Mercado Libre escribe 'Manual' (y 'Automatico')
// en utils/mercadolibre.js -- la comparación es sensible a mayúsculas a
// propósito. Además se exige que no tenga identidad de proveedor (tracking
// de ML, id de venta ML ni referencia externa registrada), como red de
// seguridad ante un dato viejo o mal cargado.
const NATIVE_METHODS = Object.freeze(["manual", "external"]);

// SQL reutilizable con alias `d` de public.deliveries.
const NATIVE_DELIVERY_SQL = `(d.method IN ('manual', 'external')
  AND d.tracking IS NULL
  AND d.id_venta_ml IS NULL
  AND NOT EXISTS (SELECT 1 FROM public.delivery_external_refs r WHERE r.delivery_id = d.id))`;

module.exports = { NATIVE_METHODS, NATIVE_DELIVERY_SQL };
