// Filtros de Lista de envíos ⇄ parámetros de la URL, para que F5 (o un link
// copiado) vuelva a la misma consulta. El servidor sigue aplicando los
// permisos de quien abre el link: la URL solo dice QUÉ se quiere ver.
//
// Formato (solo lo que difiere del valor por defecto):
//   tf=colecta|asignacion            tipo de fecha (por defecto, sistema)
//   desde=AAAA-MM-DD hasta=…         rango; se omite si es Hoy/Hoy. Un
//                                    parámetro presente y vacío = sin esa
//                                    fecha (consulta confirmada de historial)
//   lynx=…&lynx=…                    Estado Lynx (repetido, uno por valor)
//   prov=…  tienda=…                 Estado proveedor, tiendas (store_id)
//   trk / trkm, ml / mlm             tracking e ID ML + coincidencia
//   asig=si|no  chofer=…             asignado y choferes (solo con asig=si)
//   origen, tipo, turbo=si|no, inversa, dest, dir, loc, cp, obs, q
//
// Nunca lleva credenciales ni datos de sesión. Lo que se lee se valida: un
// valor desconocido o inválido se ignora y queda el valor por defecto.

import {
  AssignedFilter,
  DATE_TYPES,
  DateType,
  DeliveryFilters,
  emptyFilters,
  MATCH_MODE_LABEL,
  MatchMode,
} from "./deliveryFilters";
import { getArgentinaDateKey } from "../deliveryDates";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 200;
const MAX_LIST = 200;

const TEXT_KEYS: [keyof DeliveryFilters, string][] = [
  ["tracking", "trk"],
  ["mlId", "ml"],
  ["origen", "origen"],
  ["tipoEnvio", "tipo"],
  ["reverse", "inversa"],
  ["destinatario", "dest"],
  ["direccion", "dir"],
  ["localidad", "loc"],
  ["codigoPostal", "cp"],
  ["observaciones", "obs"],
  ["search", "q"],
];

const LIST_KEYS: [keyof DeliveryFilters, string][] = [
  ["opsStatuses", "lynx"],
  ["providerStatuses", "prov"],
  ["storeIds", "tienda"],
];

export function filtersToParams(f: DeliveryFilters, today: string = getArgentinaDateKey()): URLSearchParams {
  const p = new URLSearchParams();
  if (f.dateType !== "sistema") p.set("tf", f.dateType);
  if (f.dateFrom !== today || f.dateTo !== today) {
    p.set("desde", f.dateFrom);
    p.set("hasta", f.dateTo);
  }
  LIST_KEYS.forEach(([key, param]) => (f[key] as string[]).forEach((v) => p.append(param, v)));
  TEXT_KEYS.forEach(([key, param]) => {
    const v = f[key] as string;
    if (v) p.set(param, v);
  });
  if (f.tracking && f.trackingMode !== "contains") p.set("trkm", f.trackingMode);
  if (f.mlId && f.mlIdMode !== "contains") p.set("mlm", f.mlIdMode);
  if (f.assigned !== "all") p.set("asig", f.assigned === "yes" ? "si" : "no");
  if (f.assigned === "yes") f.driverIds.forEach((id) => p.append("chofer", id));
  if (f.turbo) p.set("turbo", f.turbo === "yes" ? "si" : "no");
  return p;
}

const clean = (v: string | null) => (v ?? "").trim().slice(0, MAX_TEXT);
const list = (p: URLSearchParams, key: string) =>
  Array.from(new Set(p.getAll(key).map((v) => v.trim()).filter(Boolean))).slice(0, MAX_LIST);
const isMode = (v: string | null): v is MatchMode => v !== null && v in MATCH_MODE_LABEL;

export function filtersFromParams(p: URLSearchParams, today: string = getArgentinaDateKey()): DeliveryFilters {
  const f = emptyFilters(today);

  const tf = p.get("tf");
  if (tf && (DATE_TYPES as string[]).includes(tf)) f.dateType = tf as DateType;

  if (p.has("desde") || p.has("hasta")) {
    const from = clean(p.get("desde"));
    const to = clean(p.get("hasta"));
    const valid = (v: string) => v === "" || DAY.test(v);
    // Un rango inválido (fecha rota o Desde > Hasta) vuelve a Hoy.
    if (valid(from) && valid(to) && !(from && to && from > to)) {
      f.dateFrom = from;
      f.dateTo = to;
    }
  }

  f.opsStatuses = list(p, "lynx");
  f.providerStatuses = list(p, "prov");
  f.storeIds = list(p, "tienda");

  TEXT_KEYS.forEach(([key, param]) => {
    (f as Record<string, unknown>)[key] = clean(p.get(param));
  });
  if (isMode(p.get("trkm"))) f.trackingMode = p.get("trkm") as MatchMode;
  if (isMode(p.get("mlm"))) f.mlIdMode = p.get("mlm") as MatchMode;

  const asig = p.get("asig");
  const assigned: AssignedFilter = asig === "si" ? "yes" : asig === "no" ? "no" : "all";
  f.assigned = assigned;
  f.driverIds = assigned === "yes" ? list(p, "chofer") : [];

  const turbo = p.get("turbo");
  f.turbo = turbo === "si" ? "yes" : turbo === "no" ? "no" : "";

  return f;
}
