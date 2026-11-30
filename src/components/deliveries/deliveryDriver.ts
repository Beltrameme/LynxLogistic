// Quién lleva el envío, para la columna «Chofer» de Lista de envíos.
//
// El backend manda el chofer efectivo (effective_driver_*): el del recorrido
// abierto, el que lo tiene en su Baúl, el que lo entregó o, si no hay nada
// de eso, la asignación manual (driver_id). driver_id solo ya no alcanza: la
// operación por recorridos no lo escribe y el envío figuraba «Sin asignar»
// estando en la calle. Con un backend anterior (sin effective_driver_source)
// se sigue mostrando lo de siempre.

export type DeliveryDriverFields = {
  driver_id?: number | string | null;
  cadete?: string | null;
  assigned_driver_first_name?: string | null;
  assigned_driver_last_name?: string | null;
  assigned_driver_name?: string | null;
  assigned_driver_username?: string | null;
  effective_driver_id?: number | string | null;
  effective_driver_source?: string | null;
  effective_driver_first_name?: string | null;
  effective_driver_last_name?: string | null;
};

export type DriverName = { id: number | string; displayName: string };

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const fullName = (first: unknown, last: unknown) => [text(first), text(last)].filter(Boolean).join(" ");
const byId = (drivers: DriverName[], id: number) => drivers.find((d) => Number(d.id) === id)?.displayName || "";

export function deliveryDriverLabel(delivery: DeliveryDriverFields, drivers: DriverName[]): string {
  if (delivery.effective_driver_source !== undefined) {
    if (delivery.effective_driver_id === null || delivery.effective_driver_id === undefined) return text(delivery.cadete) || "—";
    const id = Number(delivery.effective_driver_id);
    return byId(drivers, id) || fullName(delivery.effective_driver_first_name, delivery.effective_driver_last_name) || `Chofer #${id}`;
  }
  const legacyId = delivery.driver_id === null || delivery.driver_id === undefined ? null : Number(delivery.driver_id);
  return (
    (legacyId ? byId(drivers, legacyId) : "") ||
    fullName(delivery.assigned_driver_first_name, delivery.assigned_driver_last_name) ||
    text(delivery.assigned_driver_name) ||
    text(delivery.assigned_driver_username) ||
    text(delivery.cadete) ||
    "—"
  );
}
