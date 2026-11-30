const { request, getCustomerId } = require("./client");
const { mapRatesResponse } = require("./mappers");

// deliveredType: "D" domicilio, "S" sucursal.
// Omitirlo hace que Correo devuelva las dos modalidades en una sola llamada.
async function quote({
  postalCodeOrigin,
  postalCodeDestination,
  deliveredType,
  dimensions,
}) {
  const body = {
    customerId: getCustomerId(),
    postalCodeOrigin,
    postalCodeDestination,
    dimensions: {
      weight: dimensions.weight,
      height: dimensions.height,
      width: dimensions.width,
      length: dimensions.length,
    },
  };

  if (deliveredType && deliveredType !== "ALL") {
    body.deliveredType = deliveredType;
  }

  const data = await request("/rates", { method: "POST", body });

  return mapRatesResponse(data);
}

module.exports = { quote };
