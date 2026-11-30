// Forma real de la respuesta de /rates (verificada contra la API):
//
// {
//   "customerId": "0001922122",
//   "validTo": "2026-08-18T19:06:28.292-03:00",
//   "rates": [
//     { "deliveredType": "D", "productType": "CP",
//       "productName": "Correo Argentino Clasico",
//       "price": 7755, "deliveryTimeMin": "2", "deliveryTimeMax": "5" }
//   ]
// }
//
// La salida respeta el tipo RateResult que ya consume el frontend:
// `service` es el nombre del producto y `sla` el plazo compuesto.

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : null;
}

function buildSla(min, max) {
  if (min && max) return `${min} a ${max} días`;
  if (min) return `desde ${min} días`;
  if (max) return `hasta ${max} días`;

  return "-";
}

function mapRate(rate) {
  const deliveryTimeMin = rate.deliveryTimeMin ?? null;
  const deliveryTimeMax = rate.deliveryTimeMax ?? null;

  return {
    deliveredType: rate.deliveredType ?? "-",
    productType: rate.productType ?? undefined,
    service: rate.productName ?? "-",
    price: toNumber(rate.price),
    sla: buildSla(deliveryTimeMin, deliveryTimeMax),
    deliveryTimeMin,
    deliveryTimeMax,
  };
}

function mapRatesResponse(data) {
  if (!data || !Array.isArray(data.rates)) {
    throw new Error(
      "Respuesta inesperada de MiCorreo: se esperaba un arreglo 'rates'"
    );
  }

  return {
    customerId: data.customerId ?? null,
    validTo: data.validTo ?? null,
    rates: data.rates.map(mapRate),
  };
}

module.exports = { mapRatesResponse, mapRate, buildSla, toNumber };
