export interface Clinic {
  name: string; location: string; time_zone: string; currency: string; today: string;
  providers: { id: string; name: string }[];
  types: { id: string; name: string; duration_minutes: number }[];
}
export interface Patient {
  id: string; client_id: string; name: string; species: string; breed: string;
  sex: string; birth_date: string | null; microchip: string; alerts: string;
}
export interface Client { id: string; name: string; phone: string; email: string; patients: Patient[] }
export type Status = 'booked' | 'confirmed' | 'checked_in' | 'in_room' | 'with_doctor' | 'ready_for_checkout' | 'checked_out' | 'no_show' | 'cancelled';
export const labels: Record<Status, string> = {
  booked: 'Booked', confirmed: 'Confirmed', checked_in: 'Checked in', in_room: 'In room',
  with_doctor: 'With doctor', ready_for_checkout: 'Ready for checkout', checked_out: 'Checked out',
  no_show: 'No-show', cancelled: 'Cancelled',
};
export interface Appointment {
  id: string; patient_id: string; client_id: string; patient: string; client: string; provider: string;
  type: string; starts_at: string; reason: string; status: Status; status_at: string; version: number;
  local_date: string; local_time: string;
  has_visit: boolean; species: string; breed: string; alerts: string;
}
export interface Note {
  version: number; subjective: string; objective: string; assessment: string; plan: string;
  weight_kg: string | null; signed_at: string | null; updated_at?: string;
}
export interface Receipt {
  invoice_number: string; currency: string; total_minor: string; method: keyof typeof methods;
  recorded_at: string;
  lines: { position: number; description: string; quantity: number; unit_price_minor: string; total_minor: string }[];
}
export const methods = { cash: 'Cash', check: 'Check', external_card: 'Card paid externally' };

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch('/api/v1/' + path, {
    method, ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new ApiError(result.message ?? 'The operation could not be completed.', response.status);
  return result;
}
export const errorText = (error: unknown) => error instanceof Error ? error.message : 'Try again.';
export const formatDay = (date: string, timeZone = 'UTC') => new Intl.DateTimeFormat('en-US', {
  weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone,
}).format(new Date(date));
export const formatTime = (instant: string, clinic: Clinic) => new Intl.DateTimeFormat('en-US', {
  hour: 'numeric', minute: '2-digit', timeZone: clinic.time_zone,
}).format(new Date(instant));
export const money = (minor: string | number, currency: string) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(Number(minor) / 100);
