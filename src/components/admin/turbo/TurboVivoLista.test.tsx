// La lista del costado de Turbo · En vivo: qué dice cada fila a la derecha, en
// qué grupo va cada Turbo y el orden de las tiendas. Las vistas enteras se
// prueban en TurboVivoPage.test.tsx.
import { aLaDerecha, alertaDe, grupoDe, tiendasDelDia, tituloDe, venceCorto } from "./TurboVivoLista";
import { TurboHoy } from "../../../lib/mapLayers";
import { COLOR } from "../../../lib/turboPopup";

const turbo = (over: Partial<TurboHoy> = {}): TurboHoy => ({
  delivery_id: 7, tracking: "T7", store_id: 1, store_name: "Tienda Sur", tienda: null, destino: null,
  nombre_destinatario: "Juan Comprador", direccion: null, localidad: null, entro_at: null, vence_at: null, seconds_to_deadline: null, distancia_km: null,
  estado: "SIN_CHOFER", estado_at: null, detalle: null, terminal: false, chofer: null, recorrido: null,
  hitos: { pickup_arrived_at: null, collected_at: null, pickup_done_at: null, delivery_arrived_at: null, delivery_done_at: null },
  despacho: null, ...over,
});

// El formato de la hora depende del ICU del entorno («13:00» o «01:00 p. m.»).
const LAS_13 = /(13:00|01:00 p)/;
test("a la derecha, en corto: cuánto falta (amarillo en la última media hora), vencido en rojo, el plan y el cierre", () => {
  const vence = "2026-11-04T16:00:00Z";
  expect(aLaDerecha(turbo({ vence_at: vence, seconds_to_deadline: 3600 }))).toEqual({ texto: "faltan 1 h 0 min", color: undefined });
  expect(aLaDerecha(turbo({ vence_at: vence, seconds_to_deadline: 900 }))).toEqual({ texto: "faltan 15 min", color: COLOR.amarillo });
  expect(aLaDerecha(turbo({ vence_at: vence, seconds_to_deadline: -420 }))).toEqual({ texto: "vencido", color: COLOR.rojo });
  expect(aLaDerecha(turbo({ estado: "EN_CAMINO", plan: { group_id: 1, eta: "2026-11-04T15:20:00Z", holgura_min: 10, estimado: false } })).texto).toMatch(/^llega ~.*12:20/);
  expect(aLaDerecha(turbo({ estado: "EN_CAMINO", plan: { group_id: 1, eta: "2026-11-04T15:20:00Z", holgura_min: -5, estimado: false } }))).toEqual({ texto: "5 min tarde", color: COLOR.rojo });
  expect(aLaDerecha(turbo({ estado: "ENTREGADO", terminal: true, estado_at: "2026-11-04T13:20:00Z" })).texto).toMatch(/^entregado .*10:20/);
  expect(aLaDerecha(turbo({ estado: "NO_ENTREGADO" }))).toEqual({ texto: "no entregado", color: COLOR.rojo });
});

test("grupos: sin chofer y programado para resolver; con chofer, en camino y no entregado en curso; terminados cerrados", () => {
  expect(grupoDe(turbo())).toBe("resolver");
  expect(grupoDe(turbo({ estado: "PROGRAMADO" }))).toBe("resolver");
  expect(grupoDe(turbo({ estado: "CON_CHOFER" }))).toBe("curso");
  expect(grupoDe(turbo({ estado: "NO_ENTREGADO" }))).toBe("curso");
  expect(grupoDe(turbo({ estado: "ENTREGADO", terminal: true }))).toBe("cerrados");
});

test("tiendas: primero la de algo vencido, después la de más sin chofer, la que llega tarde y el resto", () => {
  const tiendas = tiendasDelDia([
    turbo({ delivery_id: 1, store_id: 1, store_name: "Tranquila", estado: "EN_CAMINO" }),
    turbo({ delivery_id: 2, store_id: 2, store_name: "Tarde", estado: "EN_CAMINO", plan: { group_id: 1, eta: null, holgura_min: -3, estimado: false } }),
    turbo({ delivery_id: 3, store_id: 3, store_name: "Dos sin chofer" }),
    turbo({ delivery_id: 4, store_id: 3, store_name: "Dos sin chofer" }),
    turbo({ delivery_id: 5, store_id: 4, store_name: "Vencida", seconds_to_deadline: -60 }),
    turbo({ delivery_id: 6, store_id: 4, store_name: "Vencida", estado: "ENTREGADO", terminal: true }),
  ]);
  expect(tiendas.map((s) => s.nombre)).toEqual(["Vencida", "Dos sin chofer", "Tarde", "Tranquila"]);
  expect(tiendas.map((s) => alertaDe(s)?.texto ?? null)).toEqual(["1 vencido", "2 sin chofer", "1 llega tarde", null]);
  expect(tiendas[0]).toMatchObject({ abiertos: 1, entregados: 1 });
});

test("columna «Vence»: la hora, el día de un programado y nada en uno cerrado", () => {
  expect(venceCorto(turbo({ vence_at: "2026-11-04T16:00:00Z", seconds_to_deadline: 600 }))).toEqual({ texto: expect.stringMatching(LAS_13), color: COLOR.amarillo });
  expect(venceCorto(turbo({ estado: "PROGRAMADO", vence_at: "2026-11-05T16:00:00Z", despacho: { route_id: 1, status: "SCHEDULED", ring: 0, warnings: [], offers_count: 0, escalated_at: null, distance_km: null, scheduled_date: "2026-11-05" } })).texto).toBe("05/11");
  expect(venceCorto(turbo({ vence_at: "2026-11-02T16:00:00Z", seconds_to_deadline: -170000, de_dias_anteriores: true }))).toEqual({ texto: expect.stringMatching(/^0?2\/11$/), color: COLOR.rojo });
  expect(venceCorto(turbo({ estado: "ENTREGADO", terminal: true, vence_at: "2026-11-04T16:00:00Z" })).texto).toBe("—");
});

// Pedido de Mariano: la dirección del comprador. La fila es angosta: va en el
// título (al pasar el mouse) y entera en el popup.
test("el título de la fila lleva la dirección del comprador", () => {
  expect(tituloDe(turbo({ direccion: "Av. Rivadavia 5000", codigo_postal: "1424", localidad: "Caballito" })))
    .toBe("Juan Comprador · Av. Rivadavia 5000 · CP 1424 · Caballito · Tienda Sur · sin chofer");
  expect(tituloDe(turbo())).toBe("Juan Comprador · Tienda Sur · sin chofer");
});
