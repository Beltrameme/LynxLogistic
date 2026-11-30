// CSV de Lista de envíos: estados separados, fechas en hora argentina y sin
// inventar fechas que el envío no tiene.
import { buildDeliveriesCsv, CsvDelivery } from "./deliveryCsv";

const base: CsvDelivery = {
  id: 9,
  tracking: "45000000001",
  id_venta_ml: "2000001234",
  store_name: 'Tienda "La Esquina"',
  account_name: "Cuenta A",
  ops_status: "OUT_FOR_DELIVERY",
  provider_status: "ready_to_ship",
  fecha_sistema: "2026-11-18T01:30:00.000Z",
  fecha_colecta: "2026-11-17 09:15:00",
  ultima_asignacion_at: "",
  asignaciones: 0,
  fecha_venta: "",
  nombre_destinatario: "María",
  direccion: "—",
  codigo_postal: "1638",
  localidad: "Vicente López",
  provincia: "Buenos Aires",
  chofer: "—",
  origen: "Mercado Libre",
  tipo_envio: "Flex",
  is_turbo: true,
  reverse_kind: "VA_Y_VUELVE",
};

const parse = (csv: string) => {
  const [header, ...lines] = csv.split("\n");
  const cols = header.split(",").map((h) => h.replace(/"/g, ""));
  return lines.map((line) => {
    const cells = line.match(/"(?:[^"]|"")*"/g)!.map((c) => c.slice(1, -1).replace(/""/g, '"'));
    return Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
  });
};

test("exporta Estado Lynx y Estado proveedor por separado (etiqueta y código)", () => {
  const [r] = parse(buildDeliveriesCsv([base]));
  expect(r.estado_lynx).toBe("En camino");
  expect(r.estado_lynx_codigo).toBe("OUT_FOR_DELIVERY");
  expect(r.estado_proveedor).toBe("Listo para enviar");
  expect(r.estado_proveedor_codigo).toBe("ready_to_ship");
});

test("fechas en hora argentina; sin asignación la fecha queda vacía (no se inventa)", () => {
  const [r] = parse(buildDeliveriesCsv([base]));
  expect(r.fecha_sistema).toBe("17/11/2026 22:30");
  expect(r.fecha_colecta).toBe("17/11/2026 09:15");
  expect(r.fecha_ultima_asignacion).toBe("");
  expect(r.asignaciones).toBe("");
  expect(r.fecha_venta).toBe("");
});

test("con asignación exporta la fecha y la cantidad", () => {
  const [r] = parse(buildDeliveriesCsv([{ ...base, ultima_asignacion_at: "2026-11-17T13:00:00Z", asignaciones: 2 }]));
  expect(r.fecha_ultima_asignacion).toBe("17/11/2026 10:00");
  expect(r.asignaciones).toBe("2");
});

test("escapa comillas, deja vacíos los «—» y traduce turbo y logística inversa", () => {
  const [r] = parse(buildDeliveriesCsv([base]));
  expect(r.tienda).toBe('Tienda "La Esquina"');
  expect(r.direccion).toBe("");
  expect(r.chofer).toBe("");
  expect(r.turbo).toBe("Sí");
  expect(r.logistica_inversa).toBe("Va y vuelve");
  expect(r.localidad).toBe("Vicente López");
  expect(r.provincia).toBe("Buenos Aires");
});
