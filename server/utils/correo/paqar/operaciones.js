// Las operaciones reales contra Paq.ar: alta, cancelación, rótulos, historial
// y sucursales. Cada función devuelve datos ya normalizados a nuestro
// vocabulario de salida; la traducción de entrada (nuestra orden → su alta)
// vive en ../translate.js.

const client = require("./client");

// POST /v1/orders. La respuesta repite la orden e informa el trackingNumber
// (lo genera Correo cuando el alta no lo trae, que es nuestro caso).
async function crearEnvio(payload) {
  const data = await client.request("/orders", { method: "POST", body: payload });

  const trackingNumber =
    (data && typeof data === "object" &&
      (data.trackingNumber ?? data.order?.trackingNumber)) ||
    null;

  if (!trackingNumber) {
    // Un alta "exitosa" sin tracking number no sirve para nada de lo que
    // sigue (rótulo, seguimiento, cancelación). Mejor enterarse acá.
    throw new Error(
      "Paq.ar aceptó el alta pero no informó trackingNumber: revisar la respuesta"
    );
  }

  return {
    trackingNumber: String(trackingNumber),
    externalId:
      (data.id ?? data.order?.id) != null ? String(data.id ?? data.order?.id) : null,
    raw: data,
  };
}

// PATCH /v1/orders/{trackingNumber}/cancel — anula una preimposición.
// Responde {"codigo": 200, "mensaje": "... Pedido Cancelado - No fue impuesto"}.
async function cancelarEnvio(trackingNumber) {
  const data = await client.request(
    `/orders/${encodeURIComponent(trackingNumber)}/cancel`,
    { method: "PATCH" }
  );

  return {
    codigo: data?.codigo ?? null,
    mensaje: data?.mensaje ?? String(data ?? ""),
    raw: data,
  };
}

// POST /v1/labels — rótulos en lote. El resultado es POR ELEMENTO: en un
// mismo lote unos pueden salir bien y otros mal, así que acá se normaliza
// cada uno con su veredicto y NUNCA se da el lote por bueno en conjunto.
async function etiquetas(items, { labelFormat } = {}) {
  const formato = labelFormat ?? process.env.PAQAR_LABEL_FORMAT ?? "10x15";

  // El manual lista `labelFormat` como "parámetro" separado del cuerpo; se
  // manda por query string. Verificar contra el ambiente de prueba cuando
  // haya credenciales (pendiente B1).
  const query = formato ? `?labelFormat=${encodeURIComponent(formato)}` : "";

  const data = await client.request(`/labels${query}`, {
    method: "POST",
    body: items.map((item) => ({
      sellerId: item.sellerId ?? process.env.PAQAR_SELLER_ID ?? "",
      trackingNumber: item.trackingNumber,
    })),
  });

  if (!Array.isArray(data)) {
    throw new Error("Paq.ar /labels no devolvió un arreglo de rótulos");
  }

  return data.map((rotulo) => {
    // El manual muestra el veredicto en `result` (y en un ejemplo, `status`).
    const veredicto = String(rotulo.result ?? rotulo.status ?? "").trim();
    const ok = veredicto.toUpperCase() === "OK";

    return {
      trackingNumber: rotulo.trackingNumber ?? null,
      ok,
      fileBase64: ok ? rotulo.fileBase64 ?? null : null,
      fileName: rotulo.fileName ?? rotulo.filename ?? null,
      detalle: veredicto,
    };
  });
}

// GET /v1/tracking — historial de eventos, en lote, con los trackingNumbers
// en el cuerpo (sí, un GET con cuerpo: así lo define el manual).
async function historial(trackingNumbers) {
  const headers = {};

  if (process.env.PAQAR_EXT_CLIENT) {
    headers.extClient = process.env.PAQAR_EXT_CLIENT;
  }

  const data = await client.requestGetConCuerpo("/tracking", {
    body: trackingNumbers.map((tn) => ({ trackingNumber: tn })),
    headers,
  });

  if (!Array.isArray(data)) {
    throw new Error("Paq.ar /tracking no devolvió un arreglo");
  }

  // `quantity` 0 significa "no encontré ese TN": se informa como lista de
  // eventos vacía, que es lo que de hecho viene.
  return data.map((pedido) => ({
    trackingNumber: pedido.trackingNumber ?? null,
    quantity: Number(pedido.quantity ?? 0),
    events: Array.isArray(pedido.event) ? pedido.event : [],
    raw: pedido,
  }));
}

// GET /v1/agencies — sucursales habilitadas para el acuerdo. `stateId` usa el
// mismo código de provincia de una letra que el alta.
async function sucursales({ stateId, pickupAvailability, packageReception } = {}) {
  const query = new URLSearchParams();

  if (stateId) query.set("stateId", stateId);
  if (pickupAvailability !== undefined)
    query.set("pickup_availability", String(pickupAvailability));
  if (packageReception !== undefined)
    query.set("package_reception", String(packageReception));

  const sufijo = query.toString() ? `?${query.toString()}` : "";
  const data = await client.request(`/agencies${sufijo}`, { method: "GET" });

  if (!Array.isArray(data)) {
    throw new Error("Paq.ar /agencies no devolvió un arreglo");
  }

  return data;
}

module.exports = {
  crearEnvio,
  cancelarEnvio,
  etiquetas,
  historial,
  sucursales,
};
