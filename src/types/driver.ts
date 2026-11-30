import type { Pickup } from "./pickup";

export type DriverDeliveryPreview = {
  id: string;
  tracking: string;
  recipient: string;
  zone: string;
  status: string;
  etaLabel: string;
};

export type DriverDailySummary = {
  assignedDeliveries: number;
  delivered: number;
  pending: number;
  incidents: number;
};

export type DriverPerformanceSummary = {
  before21: number;
  between21And22: number;
  between22And23: number;
  after23: number;
  estimatedBonus: number;
  estimatedPenalty: number;
};

export type DriverWeeklyPerformanceItem = {
  dayLabel: string;
  deliveries: number;
};

export type DriverQuickAction = {
  id: string;
  title: string;
  description: string;
  to?: string;
  disabled?: boolean;
};

export type DriverHomeData = {
  pickupAvailability: boolean;
  todaySummary: DriverDailySummary;
  performanceSummary: DriverPerformanceSummary;
  pickups: Pickup[];
  weeklyPerformance: DriverWeeklyPerformanceItem[];
  quickActions: DriverQuickAction[];
  deliveryPreview: DriverDeliveryPreview[];
};