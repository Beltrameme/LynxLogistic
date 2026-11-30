// Quién es el remitente de un envío de LynxPack (Nico, 21-oct).
//
// Lynx despacha con su propio convenio de Correo y sus contratos de
// Andreani, pero cuando el envío es de un cliente, el remitente es ese
// cliente: figura en la etiqueta y es a donde vuelve el paquete si no se
// entrega. Hay dos orígenes posibles:
//
//   · una tienda (store_data): la elige el ADMIN de la lista, o es la del
//     SELLER que opera. Sus datos se completan en el formulario y quedan
//     guardados en lynxpack_senders para la próxima orden;
//   · el remitente propio (LYNXPACK_SENDER_*): solo el ADMIN, para lo que
//     despacha la empresa por su cuenta.
//
//   GET /v2/lynxpack/senders           las tiendas que puede usar quien
//                                      pregunta (id, nombre, si tiene
//                                      remitente guardado) y el propio (ADMIN)
//   GET /v2/lynxpack/senders/:storeId  el remitente sugerido de UNA tienda
//
// La lista no trae datos de los vendedores (auditoría 31-oct, S7): antes
// devolvía razón social, CUIT, mail y teléfono de todas las tiendas.

const express = require("express");
const { pool } = require("../../config/database");
const { allowRoles, sellerOwnsStore } = require("../../auth/roles");
const { registrarYSanear } = require("../../utils/errores");

// Mientras no haya pantalla de configuración, "la empresa" son estas
// variables de entorno.
function remitentePropio() {
  const doc = process.env.LYNXPACK_SENDER_DOC_NUMBER;
  return {
    name: process.env.LYNXPACK_SENDER_NAME ?? null,
    phone: process.env.LYNXPACK_SENDER_PHONE ?? null,
    email: process.env.LYNXPACK_SENDER_EMAIL ?? null,
    ...(doc ? { document: { type: process.env.LYNXPACK_SENDER_DOC_TYPE || "CUIT", number: doc } } : {}),
    address: {
      street: process.env.LYNXPACK_SENDER_STREET ?? null,
      number: process.env.LYNXPACK_SENDER_NUMBER ?? null,
      floor: process.env.LYNXPACK_SENDER_FLOOR ?? null,
      apartment: process.env.LYNXPACK_SENDER_APARTMENT ?? null,
      city: process.env.LYNXPACK_SENDER_CITY ?? null,
      province: process.env.LYNXPACK_SENDER_PROVINCE ?? null,
      postalCode: process.env.LYNXPACK_SENDER_POSTAL_CODE ?? null,
    },
  };
}

// Lo que se sabe de la tienda cuando todavía no tiene remitente guardado:
// nombre, CP, y del vendedor la razón social, el CUIT, el mail y el
// teléfono. La dirección de la ficha es un solo texto: va como pista para
// que la persona la cargue separada, no se adivina calle y altura.
function remitenteDeLaFicha(r) {
  const cuit = r.cuit != null ? String(r.cuit) : "";
  return {
    name: r.razon_social || r.nombre_fantasia || "",
    phone: r.phone || "",
    email: r.email || "",
    ...(/^\d{11}$/.test(cuit) ? { document: { type: "CUIT", number: cuit } } : {}),
    address: {
      street: "", number: "", city: "", province: "",
      postalCode: r.postal_code_norm ? String(r.postal_code_norm).trim() : r.codigo_postal != null ? String(r.codigo_postal) : "",
    },
  };
}

// Quién firma el envío de una tienda (auditoría 31-oct, T8): la razón
// social y el CUIT de su ficha, nunca lo que se escriba en el formulario.
// Antes eran texto libre y se podía firmar el rótulo como otra empresa.
// Teléfono, mail y dirección sí son del formulario.
function identidadDeLaFicha(r) {
  const ficha = remitenteDeLaFicha(r);
  return { name: ficha.name, document: ficha.document ?? null };
}

const FICHA_DE_LA_TIENDA = `
       FROM public.store_data s
       LEFT JOIN public.lynxpack_senders ls ON ls.store_id = s.id
       LEFT JOIN LATERAL (
         SELECT sd.razon_social, sd.cuit, u.email, u.phone
           FROM public.seller_has_stores shs
           JOIN public.seller_data sd ON sd.id = shs.seller_id
           JOIN public.users u ON u.id = sd.user_id
          WHERE shs.store_id = s.id
          ORDER BY (sd.user_id = $1) DESC, shs.seller_id
          LIMIT 1) sel ON true
      WHERE s.id = $2`;

async function identidadDeLaTienda(db, user, storeId) {
  const { rows } = await db.query(
    `SELECT s.nombre_fantasia, sel.razon_social, sel.cuit ${FICHA_DE_LA_TIENDA}`,
    [user?.id ?? null, storeId]
  );
  return rows[0] ? identidadDeLaFicha(rows[0]) : null;
}

// Las tiendas que puede usar como remitente: el ADMIN, todas las activas; el
// SELLER, las suyas. Solo id, nombre y si ya tiene remitente guardado.
async function tiendasDe(db, user) {
  const soloPropias = user?.rol !== "ADMIN";
  const { rows } = await db.query(
    `SELECT s.id::int AS id, s.nombre_fantasia, (ls.store_id IS NOT NULL) AS saved
       FROM public.store_data s
       LEFT JOIN public.lynxpack_senders ls ON ls.store_id = s.id
      WHERE s.active IS DISTINCT FROM false
        ${soloPropias ? `AND EXISTS (SELECT 1 FROM public.seller_has_stores shs
                                       JOIN public.seller_data sd ON sd.id = shs.seller_id
                                      WHERE shs.store_id = s.id AND sd.user_id = $1)` : ""}
      ORDER BY s.nombre_fantasia NULLS LAST, s.id`,
    soloPropias ? [user?.id ?? null] : []
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.nombre_fantasia || `Tienda ${r.id}`,
    saved: Boolean(r.saved),
  }));
}

// El remitente sugerido de UNA tienda (quien llama ya verificó que la puede
// usar): el guardado, o lo que se sabe de la ficha. El nombre y el CUIT son
// siempre los de la ficha (T8), aunque el guardado diga otra cosa.
async function tiendaDe(db, user, storeId) {
  const { rows } = await db.query(
    `SELECT s.id::int AS id, s.nombre_fantasia, s.direccion, s.codigo_postal, s.postal_code_norm,
            ls.sender AS saved, sel.razon_social, sel.cuit, sel.email, sel.phone
       ${FICHA_DE_LA_TIENDA}`,
    [user?.id ?? null, storeId]
  );
  const r = rows[0];
  if (!r) return null;
  const { document: _guardado, ...sugerido } = r.saved ?? remitenteDeLaFicha(r);
  const identidad = identidadDeLaFicha(r);
  return {
    id: r.id,
    name: r.nombre_fantasia || `Tienda ${r.id}`,
    saved: Boolean(r.saved),
    sender: { ...sugerido, name: identidad.name, ...(identidad.document ? { document: identidad.document } : {}) },
    addressHint: r.saved ? null : r.direccion || null,
  };
}

// ¿Puede usar esta tienda como remitente? Tiene que estar activa: el ADMIN,
// cualquiera; el SELLER, solo una suya. Antes al SELLER no se le miraba si
// estaba activa: la lista no le mostraba una tienda que Lynx desactivó,
// pero pidiéndola directo la usaba igual.
async function puedeUsarTienda(db, user, storeId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.store_data WHERE id = $1 AND active IS DISTINCT FROM false`,
    [storeId]
  );

  if (!rows.length) return false;
  if (user?.rol === "ADMIN") return true;

  return sellerOwnsStore(db, user?.id, storeId);
}

// La única tienda del SELLER, si tiene exactamente una: así quien llama sin
// storeId (y con una sola tienda) no tiene que elegir.
async function unicaTiendaDelSeller(db, userId) {
  const { rows } = await db.query(
    `SELECT shs.store_id::int AS id FROM public.seller_has_stores shs
       JOIN public.seller_data sd ON sd.id = shs.seller_id
       JOIN public.store_data s ON s.id = shs.store_id
      WHERE sd.user_id = $1 AND s.active IS DISTINCT FROM false`,
    [userId]
  );
  return rows.length === 1 ? rows[0].id : null;
}

const router = express.Router();

router.get("/", allowRoles("ADMIN", "SELLER"), async (req, res) => {
  try {
    const stores = await tiendasDe(pool, req.user);
    res.json({
      ok: true,
      stores,
      own: req.user?.rol === "ADMIN" ? remitentePropio() : null,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: registrarYSanear("Error listando remitentes", error) });
  }
});

// Para una tienda ajena (o que no existe) se contesta 404, como con las
// órdenes: no se confirma que exista.
router.get("/:storeId", allowRoles("ADMIN", "SELLER"), async (req, res) => {
  const storeId = Number(req.params.storeId);

  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "Tienda inválida" });
  }

  try {
    if (!(await puedeUsarTienda(pool, req.user, storeId))) {
      return res.status(404).json({ ok: false, error: "No existe esa tienda" });
    }

    const store = await tiendaDe(pool, req.user, storeId);

    if (!store) {
      return res.status(404).json({ ok: false, error: "No existe esa tienda" });
    }

    res.json({ ok: true, store });
  } catch (error) {
    res.status(500).json({ ok: false, error: registrarYSanear("Error leyendo el remitente de la tienda", error) });
  }
});

module.exports = router;
module.exports.remitentePropio = remitentePropio;
module.exports.remitenteDeLaFicha = remitenteDeLaFicha;
module.exports.tiendasDe = tiendasDe;
module.exports.tiendaDe = tiendaDe;
module.exports.identidadDeLaTienda = identidadDeLaTienda;
module.exports.identidadDeLaFicha = identidadDeLaFicha;
module.exports.puedeUsarTienda = puedeUsarTienda;
module.exports.unicaTiendaDelSeller = unicaTiendaDelSeller;
