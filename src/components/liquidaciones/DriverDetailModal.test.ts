// Orden de presentación Flex -> Flex Turbo -> Tienda Nube -> Directo ->
// Otros DENTRO de Liquidaciones (ver auditoría "LYNX — Correcciones
// finales antes de cerrar FASE B", sección 3) — explícitamente retractado
// para Lista Legacy, aplicado acá y en el Excel del Driver. Puro: solo la
// función exportada, nunca un render completo (no hace falta montar el
// modal para probar un sort).
import { sortByOriginBucket, buildDayEliteCounts } from "./DriverDetailModal";
import type { DeliveryDetail } from "./OverrideEditModal";

function fakeDelivery(overrides: Partial<DeliveryDetail>): DeliveryDetail {
  return {
    lightdata_id: Math.random(),
    tracking: null,
    fecha_colecta: null,
    destinatario: null,
    direccion: null,
    original_cp: null,
    cp: null,
    has_postal_code_override: false,
    tier: null,
    tariff_name: null,
    estado: null,
    is_turbo: false,
    turbo_source: null,
    turbo_price: null,
    is_double: false,
    calculated_price: null,
    manual_price: null,
    final_price: null,
    pricing_status: "PRICED",
    ...overrides,
  } as DeliveryDetail;
}

test("Flex normal aparece antes que Flex Turbo, Flex Turbo antes que TN, TN antes que Directo, Directo antes que Otros", () => {
  const directo = fakeDelivery({ lightdata_id: 1, origen: "Directo" });
  const otros = fakeDelivery({ lightdata_id: 2, origen: "OtroOrigenRaro" });
  const flexTurbo = fakeDelivery({ lightdata_id: 3, origen: "MercadoLibre", is_turbo: true });
  const tn = fakeDelivery({ lightdata_id: 4, origen: "TN" });
  const flex = fakeDelivery({ lightdata_id: 5, origen: "MercadoLibre", is_turbo: false });

  // A propósito en un orden "revuelto" de entrada, para probar que el sort
  // realmente reordena y no solo preserva un orden que ya viniera bien.
  const sorted = sortByOriginBucket([directo, otros, flexTurbo, tn, flex]);

  expect(sorted.map((d) => d.lightdata_id)).toEqual([5, 3, 4, 1, 2]); // flex, flexTurbo, tn, directo, otros
});

test("dentro del mismo balde, conserva el orden original (sort estable) — nunca reordena por otro criterio", () => {
  const flexA = fakeDelivery({ lightdata_id: "A", origen: "MercadoLibre", is_turbo: false });
  const flexB = fakeDelivery({ lightdata_id: "B", origen: "MercadoLibre", is_turbo: false });
  const flexC = fakeDelivery({ lightdata_id: "C", origen: "MercadoLibre", is_turbo: false });

  const sorted = sortByOriginBucket([flexB, flexC, flexA]);
  expect(sorted.map((d) => d.lightdata_id)).toEqual(["B", "C", "A"]);
});

test("no modifica los montos ni la cantidad de envíos — es puramente una reordenación del mismo array", () => {
  const deliveries = [
    fakeDelivery({ lightdata_id: 1, origen: "Directo", base_price: 1000, final_price: 1000 } as any),
    fakeDelivery({ lightdata_id: 2, origen: "MercadoLibre", is_turbo: false, base_price: 2000, elite_bonus: 200, final_price: 2200 } as any),
  ];
  const sorted = sortByOriginBucket(deliveries);

  expect(sorted.length).toBe(deliveries.length);
  const totalAntes = deliveries.reduce((s, d: any) => s + (d.final_price || 0), 0);
  const totalDespues = sorted.reduce((s, d: any) => s + (d.final_price || 0), 0);
  expect(totalDespues).toBe(totalAntes);
  // Mismas referencias de objeto — nunca se clona/modifica cada delivery,
  // solo se reordena el array.
  expect(new Set(sorted)).toEqual(new Set(deliveries));
});

// buildDayEliteCounts (ver "LYNX — FASE 4: Elite visual"): puro, cuenta
// desde elite_status/elite_reason/elite_is_causante que el backend YA
// manda, nunca recalcula ninguna regla de negocio.
describe("buildDayEliteCounts — rejectedCount (FASE 4)", () => {
  test("cuenta solo las filas con elite_reason exacto 'Envío rechazado'", () => {
    const deliveries = [
      fakeDelivery({ lightdata_id: 1, elite_status: "NOT_ELIGIBLE", elite_reason: "Envío rechazado" } as any),
      fakeDelivery({ lightdata_id: 2, elite_status: "NOT_ELIGIBLE", elite_reason: "Envío rechazado" } as any),
      fakeDelivery({ lightdata_id: 3, elite_status: "NOT_ELIGIBLE", elite_reason: "Envío cancelado" } as any),
      fakeDelivery({ lightdata_id: 4, elite_status: "AWARDED", elite_reason: "Entregado antes de las 21:00" } as any),
    ];
    const { rejectedCount } = buildDayEliteCounts(deliveries);
    expect(rejectedCount).toBe(2);
  });

  test("sin rechazados, rejectedCount es 0 (no confundir con 'Envío cancelado' u otro motivo)", () => {
    const deliveries = [
      fakeDelivery({ lightdata_id: 1, elite_status: "NOT_ELIGIBLE", elite_reason: "Envío cancelado" } as any),
      fakeDelivery({ lightdata_id: 2, elite_status: "AWARDED", elite_reason: "Entregado antes de las 21:00" } as any),
    ];
    const { rejectedCount } = buildDayEliteCounts(deliveries);
    expect(rejectedCount).toBe(0);
  });
});
