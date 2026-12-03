// lookupService.js: qué dice «Consultar» de un paquete. Sin base: la regla de
// estanterías (shelfService) va simulada; polygon.js corre de verdad.
const { describe, test, expect, beforeEach, jest: j } = require("@jest/globals");

j.mock("./shelfService", () => {
  class ShelfError extends Error {
    constructor(message, statusCode = 400) { super(message); this.statusCode = statusCode; }
  }
  return { ShelfError, shelfForDelivery: j.fn(), shelfForPostalCode: j.fn(), getShelf: j.fn() };
});

const shelves = require("./shelfService");
const { lookupDelivery, insideArgentina } = require("./lookupService");

const WH = 1;
const CBM = { id: 156, code: "LOG-CBM", name: "CBM", unclassified: false, warehouse_id: WH };
const AURA = { id: 157, code: "LOG-AURA", name: "Aura Flex", unclassified: false, warehouse_id: WH };
const SINCLAS = { id: 1, code: "SIN-CLAS", name: "Sin clasificar", unclassified: true, warehouse_id: WH };
const SHELVES = new Map([CBM, AURA, SINCLAS].map((s) => [s.id, s]));

// Paquete de Pacheco (CP 1617), con coordenadas dentro del país.
const paquete = (extra = {}) => ({
  id: 811916, tracking: "45000000001", lynx_code: "LP000000001", store: "Tienda", receiver: "Cliente",
  address: "Calle 123", locality: "General Pacheco", postal_code: "B1617", postal_code_norm: "1617",
  lat: -34.45, lng: -58.65, ops_status: "SHELVED", shelf_id: CBM.id, shelved_at: null, ...extra,
});

let db;
function conPaquete(row) {
  db = { query: j.fn(async () => ({ rows: row ? [row] : [] })) };
}
function regla({ toca, matchedBy, porCp }) {
  shelves.shelfForDelivery.mockResolvedValue({ ...toca, matched_by: matchedBy });
  shelves.shelfForPostalCode.mockResolvedValue(porCp);
}
const codigos = (r) => r.warnings.map((w) => w.code);

beforeEach(() => {
  j.clearAllMocks();
  shelves.getShelf.mockImplementation(async (_db, id) => SHELVES.get(id));
});

describe("lookupDelivery", () => {
  test("estanteado donde le toca, polígono y CP de acuerdo: sin avisos", async () => {
    conPaquete(paquete());
    regla({ toca: CBM, matchedBy: "polygon", porCp: CBM });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(r.expected_shelf).toEqual({ id: 156, code: "LOG-CBM", name: "CBM", unclassified: false, matched_by: "polygon" });
    expect(r.current_shelf).toEqual({ id: 156, code: "LOG-CBM", name: "CBM", unclassified: false, warehouse_id: WH });
    expect(r.delivery.has_coords).toBe(true);
    expect(r.warnings).toEqual([]);
    expect(shelves.shelfForDelivery).toHaveBeenCalledWith(db, WH, { postalCodeNorm: "1617", lat: -34.45, lng: -58.65 });
  });

  test("solo lee: una sola consulta y es un SELECT", async () => {
    conPaquete(paquete());
    regla({ toca: CBM, matchedBy: "polygon", porCp: CBM });
    await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0].trim()).toMatch(/^SELECT/);
  });

  test("polígono y CP apuntan a estanterías distintas: avisa el cruce", async () => {
    conPaquete(paquete({ shelf_id: AURA.id, postal_code_norm: "1627" }));
    regla({ toca: AURA, matchedBy: "polygon", porCp: CBM });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(codigos(r)).toEqual(["POLYGON_CP_MISMATCH"]);
    expect(r.warnings[0].text).toContain("LOG-AURA");
    expect(r.warnings[0].text).toContain("LOG-CBM");
    expect(r.by_postal_code.code).toBe("LOG-CBM");
  });

  test("CP sin estantería: no es un cruce", async () => {
    conPaquete(paquete());
    regla({ toca: CBM, matchedBy: "polygon", porCp: SINCLAS });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(codigos(r)).toEqual([]);
  });

  test("sin coordenadas (o el 0,0 que dejan algunos orígenes): se ubica por CP y lo avisa", async () => {
    for (const [lat, lng] of [[null, null], [0, 0], ["", ""]]) {
      conPaquete(paquete({ lat, lng }));
      regla({ toca: CBM, matchedBy: "postal_code", porCp: CBM });
      const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
      expect(r.delivery.has_coords).toBe(false);
      expect(codigos(r)).toEqual(["NO_COORDS"]);
    }
  });

  test("coordenadas en otro continente: avisa fuera de la Argentina", async () => {
    for (const [lat, lng] of [[40.4168, -3.7038], [25.76, -80.19]]) {
      conPaquete(paquete({ lat, lng }));
      regla({ toca: CBM, matchedBy: "postal_code", porCp: CBM });
      const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
      expect(codigos(r)).toEqual(["OUT_OF_COUNTRY"]);
    }
  });

  test("coordenadas que no caen en ningún polígono (Montevideo): ubicado por CP, lo avisa", async () => {
    conPaquete(paquete({ lat: -34.9, lng: -56.16 }));
    regla({ toca: CBM, matchedBy: "postal_code", porCp: CBM });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(r.warnings).toEqual([{ code: "NO_POLYGON", level: "info", text: "La ubicación no cae en ningún polígono: se ubica por código postal." }]);
  });

  test("estanteado en otra estantería: fuera de lugar", async () => {
    conPaquete(paquete({ shelf_id: AURA.id }));
    regla({ toca: CBM, matchedBy: "polygon", porCp: CBM });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(codigos(r)).toEqual(["MISPLACED"]);
    expect(r.warnings[0].text).toBe("Está en LOG-AURA y le toca LOG-CBM: se corrige con «Mover de estantería».");
  });

  test("estantería de otro depósito: no lo compara, avisa", async () => {
    conPaquete(paquete({ shelf_id: AURA.id }));
    regla({ toca: CBM, matchedBy: "polygon", porCp: CBM });
    shelves.getShelf.mockResolvedValue({ ...AURA, warehouse_id: 2 });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(codigos(r)).toEqual(["OTHER_WAREHOUSE"]);
  });

  test("fuera de planta: no dice dónde está aunque quede un shelf_id viejo", async () => {
    conPaquete(paquete({ ops_status: "OUT_FOR_DELIVERY", shelf_id: AURA.id }));
    regla({ toca: CBM, matchedBy: "polygon", porCp: CBM });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(r.current_shelf).toBeNull();
    expect(shelves.getShelf).not.toHaveBeenCalled();
    expect(r.warnings).toEqual([{ code: "NOT_IN_PLANT", level: "info", text: "No está en planta (estado: OUT_FOR_DELIVERY)." }]);
  });

  test("llegó a planta sin estantería", async () => {
    conPaquete(paquete({ ops_status: "ARRIVED_WAREHOUSE", shelf_id: null }));
    regla({ toca: CBM, matchedBy: "polygon", porCp: CBM });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(codigos(r)).toEqual(["NOT_SHELVED"]);
  });

  test("sin CP ni polígono: «Sin clasificar»", async () => {
    conPaquete(paquete({ postal_code_norm: null, lat: null, lng: null, shelf_id: SINCLAS.id }));
    regla({ toca: SINCLAS, matchedBy: null, porCp: SINCLAS });
    const r = await lookupDelivery(db, { deliveryId: 811916, warehouseId: WH });
    expect(r.expected_shelf.matched_by).toBeNull();
    expect(codigos(r)).toEqual(["NO_COORDS", "NO_POSTAL_CODE", "UNCLASSIFIED"]);
  });

  test("envío inexistente: 404", async () => {
    conPaquete(null);
    await expect(lookupDelivery(db, { deliveryId: 1, warehouseId: WH })).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("insideArgentina", () => {
  test("bordes del país", () => {
    expect(insideArgentina([-34.6, -58.4])).toBe(true); // CABA
    expect(insideArgentina([-54.8, -68.3])).toBe(true); // Ushuaia
    expect(insideArgentina([-22.1, -65.6])).toBe(true); // La Quiaca
    expect(insideArgentina([-33.45, -70.66])).toBe(true); // Santiago de Chile: la caja no separa la cordillera
    expect(insideArgentina([-23.55, -46.63])).toBe(false); // San Pablo
    expect(insideArgentina([0, 0])).toBe(false);
  });
});
