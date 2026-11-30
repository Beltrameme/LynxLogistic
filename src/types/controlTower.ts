// Contrato de GET /v1/control-tower (server/legacy/controlTower).

// Estado de un envío según la Torre (controlTower.logic.js, classifyStatus).
// delayed: "Reprogramado por meli"; rescheduled: reprogramado por el comprador.
export type TowerStatus =
  | "delivered"
  | "inTransit"
  | "pending"
  | "incident"
  | "delayed"
  | "rescheduled"
  | "cancelled"
  | "other";
export type ShippingUniverse = "FLEX" | "NON_FLEX" | "UNKNOWN";
export type TowerZoneName = "CABA" | "NORTE" | "SUR" | "OESTE" | "Sin clasificar";
// Estado del chofer en el día (controlTower.logic.js, driverState).
export type DriverState = "inTransit" | "pending" | "incident" | "review" | "finished" | "idle";

export type TowerCounts = {
  total: number;
  delivered: number;
  inTransit: number;
  pending: number;
  waiting: number;
  incident: number;
  // Parte de las incidencias que son rechazos del comprador.
  rejected: number;
  delayed: number;
  rescheduled: number;
  cancelled: number;
  other: number;
  flexTotal: number;
  flexInTransit: number;
  nonFlexInTransit: number;
  unknownShipping: number;
  // previousDays: colectados antes del día; carryover: los que entran solo por
  // seguir activos con un chofer, sin movimiento en el día.
  previousDays: number;
  flexPreviousDays: number;
  nonFlexPreviousDays: number;
  carryover: number;
  // Cobros al entregar (no cancelados), en centavos; cambios y retiros.
  collections: number;
  collectionCents: number;
  collectedCents: number;
  exchanges: number;
  pickups: number;
};

export type TowerShipment = {
  id: string;
  tracking: string;
  client: string;
  address: string;
  locality: string;
  postalCode: string;
  zone: TowerZoneName;
  rawStatus: string;
  status: TowerStatus;
  statusLabel: string;
  waiting: boolean;
  shippingUniverse: ShippingUniverse;
  shippingMode: string | null;
  origin: string;
  // "YYYY-MM-DD HH:MM", o solo la fecha si la fuente no trae hora.
  operationalDate: string | null;
  stateDate: string | null;
  latitude: number | null;
  longitude: number | null;
  fromPreviousDays: boolean;
  carryover: boolean;
  // Ni la localidad ni el CP lo ubicaban: tomó la zona en la que reparte su chofer.
  zoneFromDriver: boolean;
  // Monto a cobrar al entregar (pesos) y si es un cambio o un retiro.
  collection: number | null;
  management: "exchange" | "pickup" | null;
  // Quién recibe y su teléfono, si Lightdata los tiene.
  recipient?: string;
  recipientPhone?: string;
};

// Un chofer, o el chofer dentro de una zona. counts: lo de hoy; carried: lo
// que arrastra de días anteriores sin movimiento hoy. progress y state miran
// lo de hoy.
export type TowerDriver = {
  id: string;
  name: string;
  kind: "driver" | "unassigned" | "internal";
  counts: TowerCounts;
  carried: TowerCounts;
  progress: number;
  state: DriverState;
  lastDelivery: string | null;
};
// usernames: usuarios de Lightdata del chofer; no se muestran, solo sirven para buscar.
export type TowerDriverDetail = TowerDriver & { zones: TowerZoneName[]; usernames: string[]; shipments: TowerShipment[] };
// Envío listado suelto (depósito, sin cerrar, ubicaciones por revisar): a
// quién está asignado y, si es un chofer de la Torre, su id para abrir su detalle.
export type TowerListedShipment = TowerShipment & { assignedTo: string; driverId?: string };

type TowerSummaryCounts = TowerCounts & {
  drivers: number;
  activeDrivers: number;
  unassigned: number;
  internal: number;
  inDepot: number;
};

export type TowerDashboard = {
  ok: true;
  date: string;
  today: string;
  shippingType: string;
  includesCarryover: boolean;
  generatedAt: string;
  lastSyncAt: string | null;
  source: {
    name: string;
    operationalDateField: string;
    operationalDateLabel: string;
    countLabel: string;
    scopeDescription: string;
  } | null;
  // Toda la operación del día, con lo arrastrado.
  summary: TowerSummaryCounts;
  // Solo lo colectado en el día (fecha de colecta).
  collectedSummary: TowerSummaryCounts;
  quality: {
    unreadableDates: number;
    missingCollectionDate: number;
    unknownZone: number;
    zoneFromDriver: number;
    duplicateRows: number;
    unknownShipping: number;
    depotClosed: number;
    // Día pasado: envíos con el estado al cierre de ese día (historial del poller).
    stateFromHistory: number;
    shipmentsRead: number;
  };
  zones: { zone: TowerZoneName; counts: TowerCounts; carried: TowerCounts; drivers: TowerDriver[] }[];
  drivers: TowerDriverDetail[];
  // Depósito (Larrazábal / Bermúdez): no salieron a reparto o volvieron; no están en las zonas.
  depot: { counts: TowerCounts; shipments: TowerListedShipment[] };
  // En camino o pendientes sin movimiento desde antes del último día de reparto:
  // quedaron sin cerrar en Lightdata y no suman en los conteos.
  unclosed: TowerListedShipment[];
  // Días que abarca `unclosed` (colectados desde `from`, sin movimiento después de `to`); solo hoy.
  unclosedRange?: { from: string; to: string } | null;
  // Cambios, retiros y cobros que se cerraron el último día de reparto (no suman en el día).
  previousManagements?: TowerListedShipment[];
  geoAlerts: TowerGeoAlerts;
  // Sincronización automática con Lightdata: si está prendida y cada cuánto corre.
  sync: { enabled: boolean; intervalMinutes: number };
};

// Envíos lejos del núcleo del reparto de su chofer (posible despacho cruzado).
// doubtfulLocation: coordenadas que contradicen la dirección (geolocalización fallida).
export type TowerGeoAlert = {
  id: string;
  driverId: string;
  driverName: string;
  logistics: boolean;
  severity: "main" | "light" | "doubtfulLocation" | "noLocation";
  shipment: TowerShipment;
  distanceKm: number | null;
  usualRadiusKm: number | null;
  thresholdKm: number | null;
  groupSize: number | null;
  center: { latitude: number; longitude: number } | null;
  reason: string;
};
export type TowerGeoAlerts = {
  items: TowerGeoAlert[];
  summary: {
    main: number;
    light: number;
    noLocation: number;
    doubtfulLocation: number;
    flexMain: number;
    drivers: number;
  };
  criteria: string;
};
