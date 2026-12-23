export const slots = ["18:00", "18:30", "19:00", "19:30", "20:00", "20:30"];
export const quota = 3;
export interface Selection {
  slot: string;
  guests: number;
}
export interface Booking extends Selection {
  receipt: string;
  intent: string;
  active: number;
}
export interface Snapshot {
  bookings: Booking[];
  units: number;
  attempts: number;
  replays: number;
  events: { outcome: string; at: number; trace: string; ms: number }[];
  available: string[];
  faults: boolean;
  generation?: string;
  sessionCreated?: boolean;
  siteKey?: string;
}
export function valid(value: Selection) {
  return (
    slots.includes(value.slot) &&
    Number.isInteger(value.guests) &&
    value.guests >= 1 &&
    value.guests <= 4
  );
}
