// Datos de prueba tipados para los tests de la Torre: un envío, unos conteos y
// un chofer completos con valores neutros, que cada test pisa con lo que le
// importa. Si cambia el contrato (src/types/controlTower.ts), se ajusta acá.
import type {
  TowerCounts,
  TowerDriver,
  TowerDriverDetail,
  TowerListedShipment,
  TowerShipment,
} from "../../../types/controlTower";

export function makeCounts(overrides: Partial<TowerCounts> = {}): TowerCounts {
  return {
    total: 0,
    delivered: 0,
    inTransit: 0,
    pending: 0,
    waiting: 0,
    incident: 0,
    rejected: 0,
    delayed: 0,
    rescheduled: 0,
    cancelled: 0,
    other: 0,
    flexTotal: 0,
    flexInTransit: 0,
    nonFlexInTransit: 0,
    unknownShipping: 0,
    previousDays: 0,
    flexPreviousDays: 0,
    nonFlexPreviousDays: 0,
    carryover: 0,
    collections: 0,
    collectionCents: 0,
    collectedCents: 0,
    exchanges: 0,
    pickups: 0,
    ...overrides,
  };
}

export function makeShipment(overrides: Partial<TowerShipment> = {}): TowerShipment {
  return {
    id: "s1",
    tracking: "T1",
    client: "Tienda",
    address: "Calle 1",
    locality: "Palermo",
    postalCode: "",
    zone: "CABA",
    rawStatus: "En camino",
    status: "inTransit",
    statusLabel: "En camino",
    waiting: false,
    shippingUniverse: "FLEX",
    shippingMode: null,
    origin: "ML",
    operationalDate: null,
    stateDate: null,
    latitude: null,
    longitude: null,
    fromPreviousDays: false,
    carryover: false,
    zoneFromDriver: false,
    collection: null,
    management: null,
    ...overrides,
  };
}

export function makeListedShipment(overrides: Partial<TowerListedShipment> = {}): TowerListedShipment {
  return { ...makeShipment(overrides), assignedTo: "Chofer", ...overrides };
}

export function makeDriver(overrides: Partial<TowerDriver> = {}): TowerDriver {
  return {
    id: "d1",
    name: "d1",
    kind: "driver",
    counts: makeCounts(),
    carried: makeCounts(),
    progress: 0,
    state: "idle",
    lastDelivery: null,
    ...overrides,
  };
}

export function makeDriverDetail(overrides: Partial<TowerDriverDetail> = {}): TowerDriverDetail {
  return { ...makeDriver(overrides), zones: [], usernames: [], shipments: [], ...overrides };
}
