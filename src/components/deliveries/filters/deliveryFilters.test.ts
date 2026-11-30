// Reglas de los filtros de Lista de envíos: OR dentro de cada selección
// múltiple, AND entre filtros, Estado Lynx y Estado proveedor independientes,
// Asignado condicional y resumen de filtros aplicados.
import {
  activeFilterChips,
  advancedActiveCount,
  DeliveryFilters,
  emptyFilters,
  FilterableDelivery,
  matchesFilters,
  NONE,
  setAssigned,
  textMatches,
} from "./deliveryFilters";

const TODAY = "2026-11-17";

const row = (over: Partial<FilterableDelivery> = {}): FilterableDelivery => ({
  id: 1,
  tracking: "45000000001",
  id_venta_ml: "2000001234",
  store_id: 10,
  store_name: "Tienda A",
  account_name: "Cuenta A",
  ops_status: "OUT_FOR_DELIVERY",
  provider_status: "shipped",
  provider_visible_key: "shipped",
  provider_visible_label: "En camino",
  assigned_driver_id: 7,
  chofer: "Juan Pérez",
  origen: "Mercado Libre",
  tipo_envio: "Flex",
  is_turbo: false,
  reverse_kind: "",
  nombre_destinatario: "María Gómez",
  direccion: "Av. Siempre Viva 742",
  localidad: "Vicente López",
  provincia: "Buenos Aires",
  codigo_postal: "1638",
  comentario_destino: "Timbre 3B",
  aditional_notes: "",
  ...over,
});

const f = (over: Partial<DeliveryFilters> = {}): DeliveryFilters => ({ ...emptyFilters(TODAY), ...over });

const ids = (rows: FilterableDelivery[], filters: DeliveryFilters) => rows.filter((r) => matchesFilters(r, filters)).map((r) => r.id);

describe("filtros vacíos", () => {
  test("arrancan en Hoy con Fecha sistema y no restringen nada", () => {
    const empty = emptyFilters(TODAY);
    expect(empty.dateType).toBe("sistema");
    expect(empty.dateFrom).toBe(TODAY);
    expect(empty.dateTo).toBe(TODAY);
    expect(matchesFilters(row(), empty)).toBe(true);
  });
});

describe("estados: OR dentro, AND entre grupos, sin mezclar Lynx con proveedor", () => {
  // provider_visible_key ya viene resuelto (ver resolveProviderVisibleStatus
  // en deliveryStatus.ts): matchesFilters solo compara, no normaliza.
  const rows = [
    row({ id: 1, ops_status: "DELIVERED", provider_visible_key: "ready_to_ship" }),
    row({ id: 2, ops_status: "OUT_FOR_DELIVERY", provider_visible_key: "ready_to_ship" }),
    row({ id: 3, ops_status: "OUT_FOR_DELIVERY", provider_visible_key: "shipped" }),
    row({ id: 4, ops_status: "SHELVED", provider_visible_key: "ready_to_ship" }),
    row({ id: 5, ops_status: "", provider_visible_key: "" }),
  ];

  test("Estado Lynx = Entregado o En camino (OR)", () => {
    expect(ids(rows, f({ opsStatuses: ["DELIVERED", "OUT_FOR_DELIVERY"] }))).toEqual([1, 2, 3]);
  });

  test("… y Estado proveedor = Listo para enviar (AND entre grupos)", () => {
    expect(ids(rows, f({ opsStatuses: ["DELIVERED", "OUT_FOR_DELIVERY"], providerStatuses: ["ready_to_ship"] }))).toEqual([1, 2]);
  });

  test("filtrar por proveedor «Entregado» no usa ops_status (y al revés)", () => {
    const r = [row({ id: 1, ops_status: "DELIVERED", provider_visible_key: "shipped" }), row({ id: 2, ops_status: "SHELVED", provider_visible_key: "delivered" })];
    expect(ids(r, f({ providerStatuses: ["delivered"] }))).toEqual([2]);
    expect(ids(r, f({ opsStatuses: ["DELIVERED"] }))).toEqual([1]);
  });

  test("un subestado filtra distinto del estado principal sin subestado", () => {
    // Mismo status_ml "shipped", pero la clave visible ya distingue el
    // subestado (lo resuelve resolveProviderVisibleStatus, no este filtro).
    const r = [
      row({ id: 1, provider_visible_key: "shipped" }),
      row({ id: 2, provider_visible_key: "receiver_absent" }),
    ];
    expect(ids(r, f({ providerStatuses: ["shipped"] }))).toEqual([1]);
    expect(ids(r, f({ providerStatuses: ["receiver_absent"] }))).toEqual([2]);
  });

  test("«Sin estado» elige envíos sin ese dato", () => {
    expect(ids(rows, f({ opsStatuses: [NONE] }))).toEqual([5]);
    expect(ids(rows, f({ providerStatuses: [NONE] }))).toEqual([5]);
  });
});

describe("tiendas por store_id", () => {
  test("varias tiendas (OR) y por id, no por nombre", () => {
    const rows = [
      row({ id: 1, store_id: 10, store_name: "Mismo nombre" }),
      row({ id: 2, store_id: 11, store_name: "Mismo nombre" }),
      row({ id: 3, store_id: 12, store_name: "Otra" }),
      row({ id: 4, store_id: null, store_name: "—" }),
    ];
    expect(ids(rows, f({ storeIds: ["10"] }))).toEqual([1]);
    expect(ids(rows, f({ storeIds: ["10", "12"] }))).toEqual([1, 3]);
    expect(ids(rows, f({ storeIds: [NONE] }))).toEqual([4]);
  });
});

describe("tracking e ID ML con coincidencia", () => {
  test("contiene / exacto / empieza con", () => {
    expect(textMatches("45000000001", "0000")).toBe(true);
    expect(textMatches("45000000001", "0000", "exact")).toBe(false);
    expect(textMatches("45000000001", "45000000001", "exact")).toBe(true);
    expect(textMatches("45000000001", "450", "startsWith")).toBe(true);
    expect(textMatches("45000000001", "001", "startsWith")).toBe(false);
  });

  test("un campo sin dato («—») no coincide con nada", () => {
    expect(matchesFilters(row({ tracking: "—" }), f({ tracking: "—" }))).toBe(false);
  });

  test("ID ML usa id_venta_ml con su propio modo", () => {
    expect(matchesFilters(row(), f({ mlId: "2000001234", mlIdMode: "exact" }))).toBe(true);
    expect(matchesFilters(row(), f({ mlId: "1234", mlIdMode: "startsWith" }))).toBe(false);
  });
});

describe("Asignado + Chofer", () => {
  const rows = [row({ id: 1, assigned_driver_id: 7 }), row({ id: 2, assigned_driver_id: 8 }), row({ id: 3, assigned_driver_id: null })];

  test("Todos / Sí / No", () => {
    expect(ids(rows, f({ assigned: "all" }))).toEqual([1, 2, 3]);
    expect(ids(rows, f({ assigned: "yes" }))).toEqual([1, 2]);
    expect(ids(rows, f({ assigned: "no" }))).toEqual([3]);
  });

  test("Sí + chofer: solo los de ese chofer (por id)", () => {
    expect(ids(rows, f({ assigned: "yes", driverIds: ["8"] }))).toEqual([2]);
    expect(ids(rows, f({ assigned: "yes", driverIds: ["7", "8"] }))).toEqual([1, 2]);
  });

  test("con No o Todos el chofer no cuenta aunque haya quedado cargado", () => {
    expect(ids(rows, f({ assigned: "all", driverIds: ["8"] }))).toEqual([1, 2, 3]);
  });

  test("pasar a Todos/No limpia el chofer; Sí lo conserva", () => {
    const withDriver = f({ assigned: "yes", driverIds: ["8"] });
    expect(setAssigned(withDriver, "no").driverIds).toEqual([]);
    expect(setAssigned(withDriver, "all").driverIds).toEqual([]);
    expect(setAssigned(withDriver, "yes").driverIds).toEqual(["8"]);
  });
});

describe("filtros avanzados", () => {
  test("logística inversa: con, sin y por tipo", () => {
    const rows = [row({ id: 1, reverse_kind: "CAMBIO" }), row({ id: 2, reverse_kind: "RECUPERO" }), row({ id: 3, reverse_kind: "" })];
    expect(ids(rows, f({ reverse: "any" }))).toEqual([1, 2]);
    expect(ids(rows, f({ reverse: "none" }))).toEqual([3]);
    expect(ids(rows, f({ reverse: "RECUPERO" }))).toEqual([2]);
  });

  test("localidad filtra la localidad, no la provincia", () => {
    expect(matchesFilters(row(), f({ localidad: "vicente" }))).toBe(true);
    expect(matchesFilters(row(), f({ localidad: "buenos aires" }))).toBe(false);
  });

  test("observaciones busca en comentario de destino y notas", () => {
    expect(matchesFilters(row(), f({ observaciones: "timbre" }))).toBe(true);
    expect(matchesFilters(row({ comentario_destino: "", aditional_notes: "Frágil" }), f({ observaciones: "frágil" }))).toBe(true);
    expect(matchesFilters(row(), f({ observaciones: "frágil" }))).toBe(false);
  });

  test("turbo, origen, tipo de envío, dirección, CP y destinatario", () => {
    expect(matchesFilters(row({ is_turbo: true }), f({ turbo: "yes" }))).toBe(true);
    expect(matchesFilters(row(), f({ turbo: "yes" }))).toBe(false);
    expect(matchesFilters(row(), f({ origen: "Mercado Libre", tipoEnvio: "Flex" }))).toBe(true);
    expect(matchesFilters(row(), f({ origen: "Manual" }))).toBe(false);
    expect(matchesFilters(row(), f({ direccion: "siempre viva", codigoPostal: "1638", destinatario: "gómez" }))).toBe(true);
  });

  test("búsqueda global incluye estados legibles e ID ML", () => {
    expect(matchesFilters(row(), f({ search: "en camino" }))).toBe(true);
    expect(matchesFilters(row(), f({ search: "2000001234" }))).toBe(true);
    expect(matchesFilters(row(), f({ search: "inexistente" }))).toBe(false);
  });

  test("el contador de avanzados cuenta solo los que tienen valor", () => {
    expect(advancedActiveCount(f())).toBe(0);
    expect(advancedActiveCount(f({ origen: "Manual", localidad: "x", reverse: "any" }))).toBe(3);
  });
});

describe("resumen de filtros aplicados", () => {
  const lookups = {
    storeName: (id: string) => `Tienda ${id}`,
    driverName: (id: string) => `Chofer ${id}`,
    providerStatusName: (key: string) => `Proveedor ${key}`,
  };

  test("la fecha siempre está; quitarla vuelve a Hoy", () => {
    const chips = activeFilterChips(f({ dateType: "colecta", dateFrom: "2026-11-01", dateTo: "2026-11-10" }), lookups);
    expect(chips).toHaveLength(1);
    expect(chips[0].label).toBe("Fecha colecta: 01/11/2026 – 10/11/2026");
    const cleared = chips[0].clear(f({ dateFrom: "2026-11-01", dateTo: "2026-11-10" }));
    expect(cleared.dateFrom).toBe(emptyFilters().dateFrom);
  });

  test("un día solo se muestra una vez; sin fechas dice «todo el historial»", () => {
    expect(activeFilterChips(f(), lookups)[0].label).toBe("Fecha sistema: 17/11/2026");
    expect(activeFilterChips(f({ dateFrom: "", dateTo: "" }), lookups)[0].label).toBe("Fecha sistema: todo el historial");
  });

  test("chips con nombres legibles, +N y quitar uno no toca los demás", () => {
    const filters = f({
      opsStatuses: ["DELIVERED", "OUT_FOR_DELIVERY"],
      storeIds: ["1", "2", "3", NONE],
      assigned: "yes",
      driverIds: ["8"],
      tracking: "450",
      trackingMode: "startsWith",
    });
    const chips = activeFilterChips(filters, lookups);
    const byKey = Object.fromEntries(chips.map((c) => [c.key, c]));
    expect(byKey.ops.label).toBe("Estado Lynx: Entregado, En camino");
    expect(byKey.stores.label).toBe("Tiendas: Tienda 1, Tienda 2 +2");
    expect(byKey.assigned.label).toBe("Asignado: Sí · Chofer 8");
    expect(byKey.tracking.label).toBe("Tracking empieza con: 450");

    const afterAssigned = byKey.assigned.clear(filters);
    expect(afterAssigned.assigned).toBe("all");
    expect(afterAssigned.driverIds).toEqual([]);
    expect(afterAssigned.opsStatuses).toEqual(["DELIVERED", "OUT_FOR_DELIVERY"]);
  });

  test("el chip de Estado proveedor usa el mismo mapa clave->etiqueta que el filtro, no una tabla propia", () => {
    const chips = activeFilterChips(f({ providerStatuses: ["receiver_absent", NONE] }), lookups);
    const provider = chips.find((c) => c.key === "provider");
    expect(provider?.label).toBe("Proveedor: Proveedor receiver_absent, Sin estado");
  });
});
