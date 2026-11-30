// Agrupaciones de Colectas en vivo: la regla de suma (lo de la tienda una sola
// vez, las diferencias sin compensar), con Kalydon Prueba y Tienda Doble.
import {
  EnVivoRoute, EnVivoStop, dayTotals, driverMatches, groupByDriver, groupByStore, routeMatchesFilter, routeMatchesSearch, storeMatches,
} from "./enVivoGroups";

const stop = (over: Partial<EnVivoStop>): EnVivoStop => ({
  route_id: 0, stop_id: 0, sequence: 1, store_id: 1, store_name: "X", declared_count: null, declared_at: null, declared_by_driver_id: null,
  reconciliation_status: "PENDIENTE", reconciliation_amount: null, reception_status: "PENDIENTE", received_count: 0,
  current_total_tienda: 0, sin_atribuir_tienda: 0, recibidos_tienda: 0, conciliado: null, conciliado_tienda: 0, remanente_tienda: 0,
  controles: { declaracion: "PENDIENTE", conciliacion: "PENDIENTE", recepcion: "PENDIENTE", recepcion_fase: "SIN_RECEPCION", con_diferencia: false, cerrada: false, finalizada: false, cierre: "ABIERTA" },
  ...over,
});
const route = (over: Partial<EnVivoRoute>, stops: EnVivoStop[]): EnVivoRoute => ({
  route_id: 0, status: "IN_PROGRESS", scheduled_date: "2026-11-16", driver_id: null, driver_username: null, driver_name: null,
  template_id: null, template_name: null, notes: null, departure_time: "13:50:00", driver_confirmation: null,
  stops, stops_total: stops.length, stops_pending: 0, total_declared: null, last_declared_at: null, declaration_status: "INFORMADO",
  ...over,
});

// Kalydon Prueba (16/11): 248 declarados (chofer) y conciliados, 252 en Current,
// 250 recibidos sin colecta elegida → 0 atribuidos.
const kalydon = route({ route_id: 662, driver_id: 365, driver_name: "Fabián Alemanno", template_name: "kalydon prueba" }, [
  stop({
    route_id: 662, stop_id: 1525, store_id: 114, store_name: "KALYDON", declared_count: 248, declared_source: "MOBILE", declarado_chofer: 248,
    reconciliation_status: "APROBADA", reconciliation_amount: 248, received_count: 0,
    current_total_tienda: 252, recibidos_tienda: 250, sin_atribuir_tienda: 250, conciliado: 248, conciliado_tienda: 248, remanente_tienda: 4,
    controles: { declaracion: "CORRECTA", conciliacion: "CORRECTA", recepcion: "PENDIENTE", recepcion_fase: "SIN_RECEPCION", cerrada: false, finalizada: false, cierre: "ABIERTA" },
  }),
]);
// Tienda Doble: colecta A (Juan) +2 y colecta B (Pedro) −4; Current 55 (de la
// tienda, viene repetido en las dos paradas).
const doble = (current = 55) => [
  route({ route_id: 701, driver_id: 1, driver_name: "Juan Pérez", template_name: "Doble mañana" }, [
    stop({ route_id: 701, stop_id: 9001, store_id: 500, store_name: "TIENDA DOBLE", declared_count: 30, reconciliation_status: "APROBADA", reconciliation_amount: 30, received_count: 32, current_total_tienda: current, recibidos_tienda: 50, sin_atribuir_tienda: 2, conciliado: 30, conciliado_tienda: 50, remanente_tienda: current - 50,
      controles: { declaracion: "CORRECTA", conciliacion: "CORRECTA", recepcion: "PENDIENTE", recepcion_fase: "EXCEDE", con_diferencia: true, cerrada: false, finalizada: false, cierre: "ABIERTA" } }),
  ]),
  route({ route_id: 702, driver_id: 2, driver_name: "Pedro Gómez", template_name: "Doble tarde" }, [
    stop({ route_id: 702, stop_id: 9002, store_id: 500, store_name: "TIENDA DOBLE", declared_count: 20, reconciliation_status: "APROBADA", reconciliation_amount: 20, received_count: 16, current_total_tienda: current, recibidos_tienda: 50, sin_atribuir_tienda: 2, conciliado: 20, conciliado_tienda: 50, remanente_tienda: current - 50,
      controles: { declaracion: "CORRECTA", conciliacion: "CORRECTA", recepcion: "DIFERENCIA", recepcion_fase: "CERRADA_CON_DIFERENCIA", con_diferencia: true, cerrada: false, finalizada: true, cierre: "CERRADA_CON_DIFERENCIAS" } }),
  ]),
];

describe("vista Tiendas: agrupación por store_id", () => {
  test("Kalydon: Current 252, conciliado 248 → remanente 4 (por cantidad); 250 recibidos y 250 sin atribuir", () => {
    const [g] = groupByStore([kalydon]);
    expect(g).toMatchObject({
      store_id: 114, store_name: "KALYDON", colectas: 1, choferes: ["Fabián Alemanno"],
      declarado: 248, conciliado: 248, current_total: 252, recibidos: 250, atribuido: 0, sin_atribuir: 250, remanente: 4,
      diferencias: 0, abiertas: 1,
    });
  });

  test("Tienda Doble: Current y recibidos de la tienda NO se suman por parada; lo de cada parada sí", () => {
    const [g] = groupByStore(doble());
    expect(g.colectas).toBe(2);
    expect(g.current_total).toBe(55); // no 110
    expect(g.recibidos).toBe(50);     // no 100
    expect(g.sin_atribuir).toBe(2);   // no 4
    expect(g.declarado).toBe(50);
    expect(g.conciliado).toBe(50);
    expect(g.atribuido).toBe(48);
    expect(g.remanente).toBe(5);
    expect(g.choferes).toEqual(["Juan Pérez", "Pedro Gómez"]);
  });

  test("Tienda Doble: +2 en A y −4 en B son DOS diferencias, nunca un neto compensado", () => {
    const [g] = groupByStore(doble());
    expect(g.diferencias).toBe(2);
    expect(g.atribuido - g.declarado!).toBe(-2); // el neto existe, pero no es lo que se informa
  });

  test("las paradas de depósito no forman una tienda", () => {
    const deposito = route({ route_id: 9 }, [stop({ route_id: 9, stop_id: 1, store_id: null, store_name: null })]);
    expect(groupByStore([deposito])).toEqual([]);
  });
});

describe("vista Choferes", () => {
  test("cada chofer suma sus paradas; avisa cuántas de sus tiendas tienen remanente", () => {
    const groups = groupByDriver([kalydon, ...doble()]);
    const fabian = groups.find((g) => g.driver_name === "Fabián Alemanno")!;
    expect(fabian).toMatchObject({ colectas: 1, paradas: 1, declarado: 248, conciliado: 248, atribuido: 0, tiendas_con_remanente: 1 });
    const juan = groups.find((g) => g.driver_name === "Juan Pérez")!;
    expect(juan).toMatchObject({ colectas: 1, declarado: 30, atribuido: 32, diferencias: 1 });
  });
  test("las colectas sin chofer quedan juntas y al final", () => {
    const sin = route({ route_id: 5 }, [stop({ route_id: 5, stop_id: 5, store_id: 7 })]);
    const groups = groupByDriver([sin, kalydon]);
    expect(groups[groups.length - 1].driver_name).toBe("Sin chofer");
  });
});

describe("totales del día", () => {
  test("Current, recibidos y sin atribuir una vez por tienda; remanente solo positivo y sin compensar entre tiendas", () => {
    const sobre = route({ route_id: 800, driver_id: 3, driver_name: "Ana" }, [
      stop({ route_id: 800, stop_id: 8000, store_id: 600, store_name: "SOBRE", declared_count: 10, reconciliation_status: "APROBADA", reconciliation_amount: 10, current_total_tienda: 8, conciliado: 10, conciliado_tienda: 10, remanente_tienda: -2 }),
    ]);
    const t = dayTotals([kalydon, ...doble(), sobre]);
    expect(t.tiendas).toBe(3);
    expect(t.colectas).toBe(4);
    expect(t.choferes).toBe(4);
    expect(t.current_total).toBe(252 + 55 + 8);
    expect(t.recibidos).toBe(250 + 50);
    expect(t.sin_atribuir).toBe(250 + 2);
    expect(t.remanente).toBe(4 + 5); // la tienda con −2 no descuenta
    expect(t.tiendas_sobreconciliadas).toBe(1);
    expect(t.diferencias).toBe(2);
  });
});

describe("búsqueda y filtros", () => {
  const all = [kalydon, ...doble()];
  const stores = new Map(groupByStore(all).map((g) => [g.store_id, g]));
  test("busca por tienda, chofer, colecta o número, sin importar tildes ni mayúsculas", () => {
    expect(routeMatchesSearch(kalydon, "kalydon")).toBe(true);
    expect(routeMatchesSearch(kalydon, "fabian")).toBe(true);
    expect(routeMatchesSearch(kalydon, "662")).toBe(true);
    expect(routeMatchesSearch(kalydon, "doble")).toBe(false);
  });
  test("filtros: con diferencias, pendientes, sin atribuir/remanente y cerradas", () => {
    expect(all.filter((r) => routeMatchesFilter(r, "diferencias", stores)).map((r) => r.route_id)).toEqual([701, 702]);
    expect(all.filter((r) => routeMatchesFilter(r, "pendientes", stores)).map((r) => r.route_id)).toEqual([662, 701]);
    expect(all.filter((r) => routeMatchesFilter(r, "cerradas", stores)).map((r) => r.route_id)).toEqual([702]);
    expect(all.filter((r) => routeMatchesFilter(r, "sin_atribuir", stores)).map((r) => r.route_id)).toEqual([662, 701, 702]);
    const [k] = groupByStore([kalydon]);
    expect(storeMatches(k, "sin_atribuir", "")).toBe(true);
    expect(storeMatches(k, "diferencias", "")).toBe(false);
    expect(storeMatches(k, "todas", "fabián")).toBe(true);
    const drivers = groupByDriver(all);
    expect(drivers.filter((d) => driverMatches(d, "diferencias", "", stores)).map((d) => d.driver_name)).toEqual(["Juan Pérez", "Pedro Gómez"]);
  });
});

describe("una sola fuente de reglas: la Web lee los derivados del backend", () => {
  test("el remanente y las diferencias vienen del backend; la Web no los recalcula", () => {
    // Datos a propósito «inconsistentes» para la Web: si recalculara (Current − conciliado
    // o fases de recepción), los resultados serían otros.
    const s = stop({
      route_id: 1, stop_id: 1, store_id: 9, store_name: "X", declared_count: 5, reconciliation_status: "APROBADA", reconciliation_amount: 5,
      conciliado: 5, current_total_tienda: 100, conciliado_tienda: 90, remanente_tienda: 10,
      controles: { declaracion: "CORRECTA", conciliacion: "CORRECTA", recepcion: "PENDIENTE", recepcion_fase: "EXCEDE", con_diferencia: false, cerrada: false, finalizada: false, cierre: "ABIERTA" },
    });
    const [g] = groupByStore([route({ route_id: 1 }, [s])]);
    expect(g.remanente).toBe(10);   // no 100 − 5
    expect(g.diferencias).toBe(0);  // con_diferencia del backend manda
    expect(g.conciliado).toBe(5);
  });
});
