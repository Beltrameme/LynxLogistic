const express = require("express");
const router = express.Router();
const { allowRoles } = require("../../auth/roles");
// Los transportistas (Correo y Andreani): cotizar consulta a los dos y junta
// las tarifas; quién atiende cada cosa es un detalle de utils/, no de las rutas.
const transportistas = require("../../utils/transportistas");
const { medidasDeBulto } = require("../../utils/packaging");
const { pool } = require("../../config/database");
const { registrarYSanear } = require("../../utils/errores");

const HISTORIAL_LIMITE_MAX = 200;

// Límites documentados por MiCorreo para /rates.
const WEIGHT_MIN_G = 1;
const WEIGHT_MAX_G = 25_000;
const SIDE_MAX_CM = 150;
const DELIVERED_TYPES = ["D", "S", "ALL"];

// Tope de cordura del valor declarado. Sin tope, un valor absurdo pasaba (y
// desde 10^10 reventaba el NUMERIC(12,2) con un 500). El número lo tiene que
// decidir Nico (pregunta abierta del 31-oct): mientras tanto, uno
// conservador y configurable.
const VALOR_DECLARADO_MAX_DEFAULT = 2_000_000;

function valorDeclaradoMax() {
  const valor = Number(process.env.LYNXPACK_VALOR_DECLARADO_MAX);

  return Number.isFinite(valor) && valor > 0 ? valor : VALOR_DECLARADO_MAX_DEFAULT;
}

// El valor declarado (el precio del contenido) es un dato de la cotización:
// en Andreani el seguro es un porcentaje de ese valor y cambia la tarifa. Se
// redondea a centavos, como lo guarda la base.
function parseValorDeclarado(valor, { obligatorio }, errores) {
  if (valor === undefined || valor === null || valor === "") {
    if (obligatorio) {
      errores.push("Falta el valor declarado (el precio del contenido): en Andreani cambia la tarifa");
    }
    return null;
  }

  const numero = Number(valor);

  if (!Number.isFinite(numero) || numero <= 0) {
    errores.push("El valor declarado debe ser un número mayor a cero");
    return null;
  }

  const maximo = valorDeclaradoMax();

  if (numero > maximo) {
    errores.push(`El valor declarado no puede superar $ ${maximo.toLocaleString("es-AR")}`);
    return null;
  }

  return Math.round(numero * 100) / 100;
}

function parseEntero(valor, campo, { min, max }, errores) {
  if (valor === undefined || valor === null || valor === "") {
    errores.push(`Falta ${campo}`);
    return null;
  }

  const numero = Number(valor);

  if (!Number.isInteger(numero)) {
    errores.push(`${campo} debe ser un número entero`);
    return null;
  }

  if (numero < min || numero > max) {
    errores.push(`${campo} debe estar entre ${min} y ${max}`);
    return null;
  }

  return numero;
}

function parseCodigoPostal(valor, campo, errores) {
  const texto = String(valor ?? "").trim();

  if (!texto) {
    errores.push(`Falta ${campo}`);
    return null;
  }

  return texto;
}

// Valida contra los límites de Correo antes de salir a la red: un pedido
// inválido no consume una llamada a la API.
function validarCotizacion(body) {
  const errores = [];
  const dimensiones = body?.dimensions || {};

  const postalCodeOrigin = parseCodigoPostal(
    body?.postalCodeOrigin,
    "el código postal de origen",
    errores
  );

  const postalCodeDestination = parseCodigoPostal(
    body?.postalCodeDestination,
    "el código postal de destino",
    errores
  );

  const deliveredType = body?.deliveredType ?? "ALL";

  if (!DELIVERED_TYPES.includes(deliveredType)) {
    errores.push(
      `El tipo de entrega debe ser uno de: ${DELIVERED_TYPES.join(", ")}`
    );
  }

  const weight = parseEntero(dimensiones.weight, "el peso en gramos", {
    min: WEIGHT_MIN_G,
    max: WEIGHT_MAX_G,
  }, errores);

  const height = parseEntero(dimensiones.height, "el alto en centímetros", {
    min: 1,
    max: SIDE_MAX_CM,
  }, errores);

  const width = parseEntero(dimensiones.width, "el ancho en centímetros", {
    min: 1,
    max: SIDE_MAX_CM,
  }, errores);

  const length = parseEntero(dimensiones.length, "el largo en centímetros", {
    min: 1,
    max: SIDE_MAX_CM,
  }, errores);

  // Uno a uno es obligatorio: de esa cotización sale la orden. La masiva
  // compara precios y puede no traerlo.
  const declaredValue = parseValorDeclarado(
    body?.declaredValue,
    { obligatorio: body?.mode !== "batch" },
    errores
  );

  return {
    errores,
    valor: {
      postalCodeOrigin,
      postalCodeDestination,
      deliveredType,
      dimensions: { weight, height, width, length },
      declaredValue,
    },
  };
}

// Guarda la cotizacion —exitosa o fallida— para que el historial sobreviva a
// un refresh y para poder justificar despues por que se cobro ese monto.
// Nunca rompe la respuesta: si falla el guardado, se cotiza igual.
async function guardarCotizacion(fila) {
  const client = await pool.connect();

  try {
    const { rows } = await client.query(
      `INSERT INTO public.lynxpack_quotes (
         user_id, mode, label,
         postal_code_origin, postal_code_destination, delivered_type,
         weight_g, height_cm, width_cm, length_cm,
         volume_cm3, aforo_kg, billable_kg,
         customer_id, valid_to, rates, error, carrier_errors, declared_value
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING id, created_at`,
      [
        fila.userId ?? null,
        fila.mode,
        fila.label ?? null,
        fila.postalCodeOrigin,
        fila.postalCodeDestination,
        fila.deliveredType,
        fila.dimensions.weight,
        fila.dimensions.height,
        fila.dimensions.width,
        fila.dimensions.length,
        fila.medidas.volumeCm3,
        fila.medidas.aforoKg,
        fila.medidas.billableKg,
        fila.customerId ?? null,
        fila.validTo ?? null,
        fila.rates ? JSON.stringify(fila.rates) : null,
        fila.error ?? null,
        fila.carrierErrors ? JSON.stringify(fila.carrierErrors) : null,
        fila.declaredValue ?? null,
      ]
    );

    return rows[0];
  } catch (error) {
    console.error("⚠️  No se pudo guardar la cotización:", error.message);
    return null;
  } finally {
    client.release();
  }
}

function filaAHistorial(row) {
  return {
    id: String(row.id),
    createdAt: row.created_at,
    mode: row.mode,
    label: row.label ?? undefined,
    postalCodeOrigin: row.postal_code_origin,
    postalCodeDestination: row.postal_code_destination,
    deliveredType: row.delivered_type,
    weight: String(row.weight_g),
    height: String(row.height_cm),
    width: String(row.width_cm),
    length: String(row.length_cm),
    volumeCm3: Number(row.volume_cm3),
    aforoKg: Number(row.aforo_kg),
    billableKg: Number(row.billable_kg),
    declaredValue: row.declared_value != null ? String(Number(row.declared_value)) : undefined,
    customerId: row.customer_id ?? undefined,
    validTo: row.valid_to,
    results: row.rates ?? [],
    error: row.error ?? undefined,
    carrierErrors: row.carrier_errors ?? undefined,
  };
}

// cotizar — ADMIN y SELLER (pedido D1, respondido el 24-ago-2026)
router.post("/", allowRoles("ADMIN", "SELLER"), async (req, res) => {
  const { errores, valor } = validarCotizacion(req.body);

  if (errores.length) {
    return res.status(400).json({ ok: false, error: errores.join(". ") });
  }

  // El aforo y el peso facturable se calculan acá, no en el navegador: de
  // ellos depende un precio.
  const medidas = medidasDeBulto(valor.dimensions);
  const mode = req.body?.mode === "batch" ? "batch" : "single";
  const label = typeof req.body?.label === "string" ? req.body.label.slice(0, 120) : null;

  try {
    const cotizacion = await transportistas.cotizar(valor);

    // Lo que falló de cada transportista, saneado (va al navegador y al
    // historial). Si fallaron TODOS, es un error de la cotización entera.
    const carrierErrors = {};
    for (const [carrier, error] of Object.entries(cotizacion.errores)) {
      carrierErrors[carrier] = registrarYSanear(`Error cotizando en ${carrier}`, error);
    }
    if (Object.keys(carrierErrors).length === transportistas.CARRIERS.length) {
      const nombres = { correo: "Correo", andreani: "Andreani" };
      const texto = Object.entries(carrierErrors).map(([c, m]) => `${nombres[c] ?? c}: ${m}`).join(" · ");
      throw Object.assign(new Error(texto), { publico: true, carrierErrors });
    }

    const guardada = await guardarCotizacion({
      ...valor,
      userId: req.user?.id ?? null,
      mode,
      label,
      medidas,
      customerId: cotizacion.customerId,
      validTo: cotizacion.validTo,
      rates: cotizacion.rates,
      carrierErrors: Object.keys(carrierErrors).length ? carrierErrors : null,
    });

    // Correo no rechaza un bulto que no puede transportar: responde 200 con la
    // lista de tarifas vacia y sin vigencia. Verificado contra la API con un
    // bulto de 25 kg y 150x100x100 cm, que esta dentro de los limites que la
    // propia API acepta. Se distingue para que la pantalla no muestre una
    // tabla vacia sin explicacion.
    const sinTarifas = !cotizacion.rates || cotizacion.rates.length === 0;

    res.status(200).json({
      ok: true,
      sinTarifas,
      message: sinTarifas
        ? "Ningún transportista ofrece servicio para ese bulto hacia ese destino"
        : "Cotización obtenida",
      carrierErrors: Object.keys(carrierErrors).length ? carrierErrors : undefined,
      id: guardada ? String(guardada.id) : null,
      createdAt: guardada ? guardada.created_at : new Date().toISOString(),
      customerId: cotizacion.customerId,
      validTo: cotizacion.validTo,
      declaredValue: valor.declaredValue ?? undefined,
      ...medidas,
      rates: cotizacion.rates,
    });
  } catch (error) {
    // Lo que se guarda y lo que se devuelve es el mensaje saneado: la fila
    // del historial también se le muestra a quien cotiza, y el crudo dice
    // qué variables de entorno faltan y con qué cuerpo contestó Correo. El
    // detalle completo va a los registros del proceso.
    const publico = error.carrierErrors ? error.message : registrarYSanear("Error cotizando", error);

    await guardarCotizacion({
      ...valor,
      userId: req.user?.id ?? null,
      mode,
      label,
      medidas,
      error: publico,
      carrierErrors: error.carrierErrors ?? null,
    });

    res.status(502).json({ ok: false, error: publico });
  }
});

// historial — el ADMIN ve todo; el SELLER, solo sus cotizaciones
router.get("/", allowRoles("ADMIN", "SELLER"), async (req, res) => {
  const limite = Math.min(
    Number(req.query.limit) > 0 ? Number(req.query.limit) : 50,
    HISTORIAL_LIMITE_MAX
  );
  const desde = Number(req.query.offset) > 0 ? Number(req.query.offset) : 0;

  const client = await pool.connect();

  // El filtro por autor es del servidor, no de la pantalla: un SELLER no
  // tiene forma de pedir cotizaciones ajenas por más que arme la URL a mano.
  const soloPropias = req.user?.rol !== "ADMIN";

  try {
    const { rows } = await client.query(
      `SELECT * FROM public.lynxpack_quotes
        ${soloPropias ? "WHERE user_id = $3" : ""}
        ORDER BY created_at DESC, id DESC
        LIMIT $1 OFFSET $2`,
      soloPropias ? [limite, desde, req.user.id] : [limite, desde]
    );

    const total = await client.query(
      `SELECT count(*)::int AS total FROM public.lynxpack_quotes
        ${soloPropias ? "WHERE user_id = $1" : ""}`,
      soloPropias ? [req.user.id] : []
    );

    res.status(200).json({
      ok: true,
      total: total.rows[0].total,
      limit: limite,
      offset: desde,
      quotes: rows.map(filaAHistorial),
    });
  } catch (error) {
    registrarYSanear("Error leyendo el historial", error);
    res.status(500).json({ ok: false, error: "No se pudo leer el historial" });
  } finally {
    client.release();
  }
});

module.exports = router;
module.exports.validarCotizacion = validarCotizacion;
module.exports.parseValorDeclarado = parseValorDeclarado;
