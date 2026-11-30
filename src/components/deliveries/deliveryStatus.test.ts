// KPIs por Estado Lynx y estado del proveedor.
import {
  countOpsKpis,
  KPI_CANCELLED,
  KPI_DELIVERED,
  KPI_PENDING,
  OPS_STATUS_META,
  providerStatusLabel,
  providerStatusShortLabel,
  resolveProviderVisibleStatus,
  SUBSTATUS_LABEL,
  UNCLASSIFIED_PROVIDER_LABEL,
} from "./deliveryStatus";

test("cada estado del ciclo cae en exactamente un indicador", () => {
  const all = [...KPI_DELIVERED, ...KPI_PENDING, ...KPI_CANCELLED];
  expect(new Set(all).size).toBe(all.length);
  expect(new Set(all)).toEqual(new Set(Object.keys(OPS_STATUS_META)));
});

test("cancelados no son pendientes; no entregado (en custodia) sí; sin estado va aparte", () => {
  const rows = ["DELIVERED", "DELIVERED", "CANCELLED", "NOT_DELIVERED", "ENTERED", "OUT_FOR_DELIVERY", "", "RARO"].map((ops_status) => ({ ops_status }));
  expect(countOpsKpis(rows)).toEqual({ delivered: 2, pending: 3, cancelled: 1, unknown: 2 });
});

test("los KPIs no miran el estado del proveedor", () => {
  const rows = [{ ops_status: "OUT_FOR_DELIVERY", status_ml: "delivered" }];
  expect(countOpsKpis(rows)).toEqual({ delivered: 0, pending: 1, cancelled: 0, unknown: 0 });
});

test("estado del proveedor: códigos de ML traducidos y textos viejos tal cual", () => {
  expect(providerStatusShortLabel("ready_to_ship")).toBe("Listo para enviar");
  expect(providerStatusShortLabel("Entregado")).toBe("Entregado");
  expect(providerStatusLabel("shipped")).toBe("Mercado Libre: En camino");
  expect(providerStatusLabel("")).toBe("—");
});

describe("resolveProviderVisibleStatus: estado visible de «Estado proveedor»", () => {
  // 1. Traducción de los subestados conocidos pedidos como referencia.
  test.each([
    ["receiver_absent", "Nadie en domicilio"],
    ["delivery_failed", "Entrega fallida"],
    ["rescheduled_by_meli", "Reprogramado por Mercado Libre"],
    ["buyer_rescheduled", "Reprogramado por el comprador"],
    ["out_for_delivery", "En reparto"],
    ["soon_deliver", "Próximo a entregar"],
    ["not_visited", "No visitado"],
  ])("%s -> %s", (raw, label) => {
    expect(resolveProviderVisibleStatus({ statusMl: "shipped", substatus: null, substatusMl: raw, opsStatus: "COLLECTED" })).toEqual({
      key: raw,
      label,
    });
  });

  // 2. Normalización: substatus_ml crudo manda sobre lo que haya en substatus.
  test("prioriza substatus_ml como identificador por sobre substatus", () => {
    expect(
      resolveProviderVisibleStatus({ statusMl: "shipped", substatus: "cualquier cosa vieja", substatusMl: "receiver_absent", opsStatus: "COLLECTED" }),
    ).toEqual({ key: "receiver_absent", label: "Nadie en domicilio" });
  });

  // 2b. Sin substatus_ml (dato viejo, columna sin backfill): se reconoce la
  // traducción que el backend ya había escrito con otra redacción.
  test("sin substatus_ml, un texto ya traducido por el backend con otra redacción cae en el mismo subestado", () => {
    expect(resolveProviderVisibleStatus({ statusMl: "shipped", substatus: "Destinatario ausente", substatusMl: null, opsStatus: "COLLECTED" })).toEqual(
      { key: "receiver_absent", label: "Nadie en domicilio" },
    );
  });

  // 4. Dos registros del mismo subestado real, con datos distintos, nunca
  // generan dos claves/opciones distintas.
  test("sin opciones duplicadas: mismo subestado real, llegue como llegue, misma clave", () => {
    const a = resolveProviderVisibleStatus({ statusMl: "shipped", substatus: "Destinatario ausente", substatusMl: "receiver_absent", opsStatus: "COLLECTED" });
    const b = resolveProviderVisibleStatus({ statusMl: "shipped", substatus: null, substatusMl: "receiver_absent", opsStatus: "COLLECTED" });
    const c = resolveProviderVisibleStatus({ statusMl: "shipped", substatus: "Destinatario ausente", substatusMl: null, opsStatus: "COLLECTED" });
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(a.label).toBe("Nadie en domicilio");
  });

  test("estado principal sin subestado -> el estado principal traducido", () => {
    expect(resolveProviderVisibleStatus({ statusMl: "shipped", substatus: null, substatusMl: null, opsStatus: "ENTERED" })).toEqual({
      key: "shipped",
      label: "En camino",
    });
  });

  // 5. Prioridad de estados terminales sobre un subestado residual.
  test("estado terminal (delivered) con subestado residual -> el subestado NO se muestra", () => {
    expect(
      resolveProviderVisibleStatus({ statusMl: "delivered", substatus: null, substatusMl: "soon_deliver", opsStatus: "DELIVERED" }),
    ).toEqual({ key: "delivered", label: "Entregado" });
  });

  test("estado terminal ya traducido en datos viejos (cancelled/Cancelado) también ignora el subestado", () => {
    expect(resolveProviderVisibleStatus({ statusMl: "Cancelado", substatus: "algo", substatusMl: "algo", opsStatus: "CANCELLED" })).toEqual({
      key: "cancelado",
      label: "Cancelado",
    });
  });

  // 6. Fallback a Estado Lynx cuando no hay estado de proveedor.
  test("envío sin estado de proveedor (p. ej. LightData) -> el mismo visible que Estado Lynx", () => {
    expect(resolveProviderVisibleStatus({ statusMl: null, substatus: null, substatusMl: null, opsStatus: "DELIVERED" })).toEqual({
      key: "delivered",
      label: "Entregado",
    });
    expect(resolveProviderVisibleStatus({ statusMl: "", substatus: "", substatusMl: "", opsStatus: "ENTERED" })).toEqual({
      key: "entered",
      label: "Ingresado",
    });
  });

  // 7. Subestado desconocido: nunca un código técnico en inglés en pantalla,
  // nunca una traducción inventada; se conserva el valor original en `key`.
  test("subestado crudo desconocido -> etiqueta genérica en español, sin inventar traducción", () => {
    expect(
      resolveProviderVisibleStatus({ statusMl: "shipped", substatus: null, substatusMl: "algun_subestado_nuevo", opsStatus: "ENTERED" }),
    ).toEqual({ key: "algun_subestado_nuevo", label: UNCLASSIFIED_PROVIDER_LABEL });
  });

  test("subestado desconocido pero ya con pinta de texto traducido (mayúscula inicial) se muestra tal cual, no genérico", () => {
    expect(
      resolveProviderVisibleStatus({ statusMl: "shipped", substatus: null, substatusMl: "Algo que el backend ya tradujo", opsStatus: "ENTERED" }),
    ).toEqual({ key: "algo que el backend ya tradujo", label: "Algo que el backend ya tradujo" });
  });

  test("el string literal \"null\" que manda ML a veces no cuenta como subestado", () => {
    expect(resolveProviderVisibleStatus({ statusMl: "shipped", substatus: "null", substatusMl: "null", opsStatus: "ENTERED" })).toEqual({
      key: "shipped",
      label: "En camino",
    });
  });

  test("la tabla de subestados no tiene códigos técnicos como valor (todo en español)", () => {
    const englishLike = /^[a-z_]+$/;
    Object.values(SUBSTATUS_LABEL).forEach((label) => {
      expect(englishLike.test(label)).toBe(false);
    });
  });
});
