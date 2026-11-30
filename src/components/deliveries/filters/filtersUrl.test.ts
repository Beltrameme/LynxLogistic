// Filtros ⇄ URL: ida y vuelta sin perder nada, URL limpia por defecto y
// valores inválidos ignorados.
import { DeliveryFilters, emptyFilters, NONE } from "./deliveryFilters";
import { filtersFromParams, filtersToParams } from "./filtersUrl";

const TODAY = "2026-11-17";
const f = (over: Partial<DeliveryFilters> = {}): DeliveryFilters => ({ ...emptyFilters(TODAY), ...over });
const roundTrip = (x: DeliveryFilters) => filtersFromParams(new URLSearchParams(filtersToParams(x, TODAY).toString()), TODAY);

test("por defecto (Hoy, sin filtros) la URL queda vacía", () => {
  expect(filtersToParams(f(), TODAY).toString()).toBe("");
  expect(filtersFromParams(new URLSearchParams(""), TODAY)).toEqual(f());
});

test("ida y vuelta con todos los filtros, incluidas las selecciones múltiples", () => {
  const all = f({
    dateType: "asignacion",
    dateFrom: "2026-11-01",
    dateTo: "2026-11-10",
    opsStatuses: ["DELIVERED", "OUT_FOR_DELIVERY"],
    providerStatuses: ["ready_to_ship", NONE],
    storeIds: ["10", "12", NONE],
    tracking: "450",
    trackingMode: "startsWith",
    mlId: "2000",
    mlIdMode: "exact",
    assigned: "yes",
    driverIds: ["7", "8"],
    origen: "Mercado Libre",
    tipoEnvio: "Flex",
    turbo: "no",
    reverse: "VA_Y_VUELVE",
    destinatario: "María Gómez",
    direccion: "Av. Siempre Viva 742",
    localidad: "Vicente López",
    codigoPostal: "B1638",
    observaciones: "timbre, 3B & co",
    search: "a=b?c",
  });
  expect(roundTrip(all)).toEqual(all);
});

test("historial confirmado (sin fechas) se conserva como tal", () => {
  expect(roundTrip(f({ dateFrom: "", dateTo: "" }))).toEqual(f({ dateFrom: "", dateTo: "" }));
});

test("choferes solo con asig=si", () => {
  const p = new URLSearchParams("asig=no&chofer=7");
  expect(filtersFromParams(p, TODAY).driverIds).toEqual([]);
  expect(filtersToParams(f({ assigned: "all", driverIds: ["7"] }), TODAY).has("chofer")).toBe(false);
});

test("valores inválidos se ignoran (quedan los de siempre)", () => {
  const p = new URLSearchParams("tf=otra&desde=2026-13&hasta=ayer&trkm=raro&asig=quizas&turbo=x");
  const r = filtersFromParams(p, TODAY);
  expect(r.dateType).toBe("sistema");
  expect(r.dateFrom).toBe(TODAY);
  expect(r.trackingMode).toBe("contains");
  expect(r.assigned).toBe("all");
  expect(r.turbo).toBe("");
});

test("rango invertido en la URL vuelve a Hoy", () => {
  const r = filtersFromParams(new URLSearchParams("desde=2026-11-20&hasta=2026-11-10"), TODAY);
  expect([r.dateFrom, r.dateTo]).toEqual([TODAY, TODAY]);
});

test("valores repetidos o vacíos en listas se limpian", () => {
  const r = filtersFromParams(new URLSearchParams("tienda=1&tienda=1&tienda=&tienda=2"), TODAY);
  expect(r.storeIds).toEqual(["1", "2"]);
});
