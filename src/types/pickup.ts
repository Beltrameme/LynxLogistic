    export type PickupStatus =
  | "assigned"
  | "accepted"
  | "in_progress"
  | "completed"
  | "incident";

export type Pickup = {
  id: string;
  storeName: string;
  address: string;
  scheduleLabel: string;
  quantityExpected: number;
  quantityCollected: number;
  status: PickupStatus;
  notes?: string;
};