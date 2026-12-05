// Arma el formulario (PlanningProblem) y la línea base (lo que pasó de
// verdad, como PlanningSolution) de un día ya trabajado, leyendo la base.
//
// Solo lectura: todo corre dentro de BEGIN READ ONLY y termina en ROLLBACK.
//
// De dónde sale cada cosa:
//   · envíos y quién los llevó: driver_daily_snapshot del día (sin Turbo y
//     sin las cuentas que no son choferes), con latitud/longitud/CP de
//     legacy.envios (una ubicación en 0,0 o lejos del depósito cuenta como
//     sin ubicación: config.json, radio_maximo_km);
//   · vehículo: driver_data.vehiculo (sin dato = auto);
//   · pago por envío: mediana de final_price del chofer ese día;
//   · disponibilidad: los choferes que trabajaron ese día (hasta que
//     Operaciones diga cómo se sabe de antemano);
//   · hechos de la línea base: legacy.envios_estado_historial (la primera
//     vez que el envío quedó Entregado, Nadie o Reprogramado en el día); si
//     no hay historial, el último estado de legacy.envios.
//
// El formulario no lleva nombres, direcciones ni teléfonos: ids internos
// (lightdata_id del envío, driver_data.id del chofer) y coordenadas.

const { toPoint } = require("../zones/polygon");
const { CONFIG, cuentasDe, DEPOSITO_LARRAZABAL, reglasPorDefecto, normalizarVehiculo, grupoDeEstanteria, zonaDeGrupo, ubicacionValida } = require("./rules");

const SQL_ENVIOS = `
  SELECT s.lightdata_id::text            AS envio_id,
         s.driver_id::text               AS chofer_id,
         lower(btrim(coalesce(s.lightdata_username, ''))) AS cuenta,
         d.vehiculo,
         s.final_price,
         s.estado                        AS estado_snapshot,
         e.latitud, e.longitud, e.cp, e.fecha_colecta,
         e.estado                        AS estado_envio,
         e.fecha_estado
    FROM public.driver_daily_snapshot s
    JOIN public.driver_data d ON d.id = s.driver_id
    LEFT JOIN legacy.envios e ON e.lightdata_id = s.lightdata_id
   WHERE s.fecha = $1
     AND NOT s.is_turbo
   ORDER BY s.id`;

// Código postal -> estantería del depósito (para saber de qué grupo se retira cada paquete).
const SQL_ESTANTERIAS = `
  SELECT pc.postal_code AS cp, s.name AS estanteria
    FROM public.warehouse_shelf_postal_codes pc
    JOIN public.warehouse_shelves s ON s.id = pc.shelf_id
   WHERE s.warehouse_id = $1 AND s.active AND NOT s.unclassified
   ORDER BY s.sort_order, s.id`;

const SQL_HISTORIAL = `
  SELECT lightdata_id::text AS envio_id, estado, fecha_estado
    FROM legacy.envios_estado_historial
   WHERE lightdata_id = ANY($1::bigint[])
     AND fecha_estado >= $2 AND fecha_estado < $3
   ORDER BY fecha_estado`;

// Estado de LightData -> estado del hecho.
function estadoHecho(texto) {
  const t = String(texto || "").trim().toLowerCase();
  if (!t) return "PENDIENTE";
  if (t.startsWith("entregado")) return "ENTREGADO";
  if (t.startsWith("nadie")) return "NADIE";
  if (t.includes("reprogramado") && !t.startsWith("en camino")) return "REPROGRAMADO";
  if (t.startsWith("no entregado") || t.startsWith("rechazado") || t.startsWith("direccion incorrecta") || t.startsWith("dirección incorrecta")) return "NO_ENTREGADO";
  if (t.startsWith("en camino")) return "PENDIENTE";
  return "OTRO";
}

// "2026-11-24T23:15:50.000Z" (UTC, como lo guarda LightData) -> hora local
// de Argentina (UTC-3, sin horario de verano) "2026-11-24T20:15:50".
function horaLocal(isoUtc) {
  if (!isoUtc) return null;
  const ms = Date.parse(isoUtc);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms - 3 * 3600 * 1000).toISOString().slice(0, 19);
}

// Ventana UTC del día local [fecha 00:00, fecha+1 00:00) en Argentina.
function ventanaUtc(fecha) {
  const desde = new Date(`${fecha}T03:00:00.000Z`);
  const hasta = new Date(desde.getTime() + 24 * 3600 * 1000);
  return [desde.toISOString(), hasta.toISOString()];
}

// Zona por código postal: solo CABA (1000-1499, también «C1425ABC»). El
// resto queda sin zona y la calcula quien tenga los polígonos (el motor).
function zonaPorCp(cp) {
  const m = /(\d{4})/.exec(String(cp || ""));
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1000 && n <= 1499 ? "CABA" : null;
}

const mediana = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

async function enSoloLectura(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    return await fn(client);
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
}

async function buildFromSnapshot(pool, fecha, opciones = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha))) throw new Error(`Fecha inválida: ${fecha}`);
  const {
    reglas = reglasPorDefecto(),
    deposito = DEPOSITO_LARRAZABAL,
    cuentas = CONFIG.cuentas,
    zonas = CONFIG.zonas,
    radioKm = CONFIG.radio_maximo_km,
    zonaDe = (lat, lng, cp, grupo) => zonaDeGrupo(grupo, zonas) ?? zonaPorCp(cp),
  } = opciones;
  const excluidas = new Set(cuentasDe("no_chofer", cuentas).map((c) => c.toLowerCase()));
  const subs = new Set(cuentasDe("sublogistica", cuentas).map((c) => c.toLowerCase()));
  const territorios = new Map(Object.entries(cuentas).map(([k, v]) => [k.toLowerCase(), v.territorio]));
  const tarifas = new Map(Object.entries(cuentas).map(([k, v]) => [k.toLowerCase(), v.tarifa]));

  return enSoloLectura(pool, async (db) => {
    const { rows } = await db.query(SQL_ENVIOS, [fecha]);
    const avisos = { cuentas_excluidas: 0, envios_repetidos: 0 };
    const filas = [];
    const vistos = new Set();
    for (const r of rows) {
      if (excluidas.has(r.cuenta)) { avisos.cuentas_excluidas += 1; continue; }
      if (vistos.has(r.envio_id)) { avisos.envios_repetidos += 1; continue; }
      vistos.add(r.envio_id);
      filas.push(r);
    }

    const [desde, hasta] = ventanaUtc(fecha);
    const hist = new Map();
    if (filas.length) {
      const h = await db.query(SQL_HISTORIAL, [filas.map((f) => f.envio_id), desde, hasta]);
      for (const x of h.rows) {
        const est = estadoHecho(x.estado);
        if (!["ENTREGADO", "NADIE", "REPROGRAMADO"].includes(est) || hist.has(x.envio_id)) continue;
        hist.set(x.envio_id, { estado: est, hora: horaLocal(x.fecha_estado) });
      }
    }

    // Grupo de estanterías de cada código postal (si el depósito las tiene cargadas).
    const grupoDeCp = new Map();
    if (deposito.warehouse_id != null && filas.length) {
      const est = await db.query(SQL_ESTANTERIAS, [deposito.warehouse_id]);
      for (const x of est.rows) {
        const cp = String(x.cp).trim();
        if (!grupoDeCp.has(cp)) grupoDeCp.set(cp, grupoDeEstanteria(x.estanteria));
      }
    }
    const grupoDe = (cp) => {
      const m = /(\d{4})/.exec(String(cp || ""));
      return (m && grupoDeCp.get(m[1])) || null;
    };

    const envios = [];
    const porChofer = new Map();
    for (const f of filas) {
      const q = toPoint(f.latitud, f.longitud);
      const p = q && ubicacionValida(q[0], q[1], deposito, radioKm) ? q : null;
      const lat = p ? Math.round(p[0] * 1e6) / 1e6 : null;
      const lng = p ? Math.round(p[1] * 1e6) / 1e6 : null;
      envios.push({
        id: f.envio_id,
        lat,
        lng,
        zona: zonaDe(lat, lng, f.cp, grupoDe(f.cp)),
        grupo: grupoDe(f.cp),
        cp: f.cp ? String(f.cp).trim() || null : null,
        bultos: 1,
        valor: null,
        volumen_cm3: null,
        ingreso: horaLocal(f.fecha_colecta), // hora de colecta: desde cuándo puede salir
      });
      if (!porChofer.has(f.chofer_id)) porChofer.set(f.chofer_id, { cuenta: f.cuenta, vehiculo: f.vehiculo, precios: [], paradas: [] });
      const c = porChofer.get(f.chofer_id);
      if (f.final_price != null && Number.isFinite(Number(f.final_price))) c.precios.push(Number(f.final_price));
      const hecho = hist.get(f.envio_id) || {
        estado: estadoHecho(f.estado_snapshot || f.estado_envio),
        hora: horaLocal(f.fecha_estado),
      };
      c.paradas.push({ envio_id: f.envio_id, hecho });
    }

    const choferes = [];
    const recorridos = [];
    for (const [id, c] of porChofer) {
      choferes.push({
        id,
        tipo: subs.has(c.cuenta) ? "sublogistica" : "chofer",
        vehiculo: normalizarVehiculo(c.vehiculo),
        deposito_id: deposito.id,
        // Tarifa de config.json si está; si no, lo que cobró ese día en LightData.
        pago_por_envio: tarifas.get(c.cuenta) ?? mediana(c.precios),
        zonas_habituales: [],
        // Sublogística: qué parte de cada partido se lleva (config.json).
        ...(subs.has(c.cuenta) && territorios.get(c.cuenta) ? { territorio: { ...territorios.get(c.cuenta) } } : {}),
      });
      // Orden real: por la hora del hecho; lo que no tiene hora, al final.
      const paradas = [...c.paradas].sort((a, b) => {
        const x = a.hecho.hora || "~";
        const y = b.hecho.hora || "~";
        return x < y ? -1 : x > y ? 1 : 0;
      });
      recorridos.push({ chofer_id: id, salida: null, paradas });
    }

    const problem = { version: "1", fecha, deposito: { ...deposito }, reglas, envios, choferes };
    const baseline = {
      version: "1",
      fecha,
      motor: { nombre: "real-lightdata", version: null, matriz: null, segundos: null, semilla: null },
      recorridos,
      sin_asignar: [],
    };
    return { problem, baseline, avisos };
  });
}

module.exports = { buildFromSnapshot, estadoHecho, horaLocal, ventanaUtc, zonaPorCp, SQL_ENVIOS, SQL_HISTORIAL, SQL_ESTANTERIAS };
