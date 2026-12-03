// receptionService.colectasPendientesParaEscaneo: cuándo «Recepcionar» sin
// colecta tiene que frenar. Base simulada: cada consulta responde según su SQL.
const { describe, test, expect } = require("@jest/globals");
const { colectasPendientesParaEscaneo } = require("./receptionService");

const COLECTA = { route_id: 12592, route_stop_id: 5, name: "CENTRO TARDE", store_name: "Tienda Uno" };

function db({ ops = "COLLECTED", existe = true, atribuido = false, llego = false, escaneado = false, colectas = [COLECTA] } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/SELECT ds\.ops_status/.test(sql)) return { rows: existe ? [{ ops_status: ops }] : [] };
      if (/route_stop_pickup_reception_items i/.test(sql)) return { rows: atribuido ? [{ id: 1, route_stop_id: 5, route_id: 12592 }] : [] };
      if (/to_status = 'ARRIVED_WAREHOUSE'/.test(sql)) return { rows: llego ? [{ "?column?": 1 }] : [] };
      if (/rsd\.outcome = 'COLLECTED'/.test(sql)) return { rows: escaneado ? [{ "?column?": 1 }] : [] };
      if (/p\.reception_status = 'PENDIENTE'/.test(sql)) return { rows: colectas };
      throw new Error(`consulta inesperada: ${sql}`);
    },
  };
}

describe("colectasPendientesParaEscaneo", () => {
  test("colectado, sin atribuir ni escaneo del chofer: ofrece la colecta de hoy del depósito", async () => {
    const d = db();
    expect(await colectasPendientesParaEscaneo(d, { deliveryId: 811916, warehouseId: 1 })).toEqual([COLECTA]);
    const last = d.calls.at(-1);
    expect(last.params).toEqual([811916, 1, null]);
    expect(last.sql).toMatch(/America\/Argentina\/Buenos_Aires/);
    // Paradas «sin carga» afuera y una fila por colecta.
    expect(last.sql).toMatch(/rs\.status <> 'SKIPPED'/);
    expect(last.sql).toMatch(/GROUP BY r\.id/);
  });

  test("ya entró a un depósito o dropoff (y volvió a COLLECTED): no frena", async () => {
    expect(await colectasPendientesParaEscaneo(db({ llego: true }), { deliveryId: 1 })).toEqual([]);
  });

  test("sin estado (recién cargado) también frena", async () => {
    expect(await colectasPendientesParaEscaneo(db({ ops: null }), { deliveryId: 1 })).toEqual([COLECTA]);
  });

  test.each(["ARRIVED_WAREHOUSE", "SHELVED", "OUT_FOR_DELIVERY", "DELIVERED"])("ya en planta o más allá (%s): no frena", async (ops) => {
    const d = db({ ops });
    expect(await colectasPendientesParaEscaneo(d, { deliveryId: 1 })).toEqual([]);
    expect(d.calls).toHaveLength(1);
  });

  test("ya atribuido a una colecta: no frena", async () => {
    expect(await colectasPendientesParaEscaneo(db({ atribuido: true }), { deliveryId: 1 })).toEqual([]);
  });

  test("el chofer lo escaneó al retirarlo (se suma solo): no frena", async () => {
    expect(await colectasPendientesParaEscaneo(db({ escaneado: true }), { deliveryId: 1 })).toEqual([]);
  });

  test("la tienda no tiene colecta pendiente hoy: no frena", async () => {
    expect(await colectasPendientesParaEscaneo(db({ colectas: [] }), { deliveryId: 1 })).toEqual([]);
  });

  test("envío inexistente: no frena", async () => {
    expect(await colectasPendientesParaEscaneo(db({ existe: false }), { deliveryId: 1 })).toEqual([]);
  });
});
