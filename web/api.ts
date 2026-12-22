import type { ClinicBranding } from '../shared/branding.js';
import type { Price } from '../shared/billing.js';
import { hasPermission, type Permission, type Role } from '../shared/rbac.js';

export type { ClinicBranding, Permission, Role };

export interface AuthUser {
  id: string;
  tenant_id: string;
  location_id: string;
  name: string;
  email: string;
  role: Role;
  permissions: readonly Permission[];
}

export interface StaffMember {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: boolean;
  created_at: string;
}

export interface Clinic {
  name: string; location: string; time_zone: string; currency: string; today: string;
  providers: { id: string; name: string }[];
  types: { id: string; name: string; duration_minutes: number }[];
}
export interface Patient {
  id: string; client_id: string; name: string; species: string; breed: string;
  sex: string; birth_date: string | null; microchip: string; alerts: string; deceased: boolean;
}
export interface Client {
  id: string; name: string; phone: string; email: string; patients: Patient[];
  reminder_email: boolean; reminder_sms: boolean;
}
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
  invoice_number: string; currency: string; total_minor: string; method: keyof typeof methods | null;
  posted_at: string; recorded_at: string | null;
  lines: { position: number; description: string; quantity: number; unit_price_minor: string; total_minor: string;
    amount_minor: string; fee_minor: string; discount_minor: string; tax_minor: string;
    price_snapshot: Price | null; override_reason: string | null }[];
}
export const methods = { cash: 'Cash', check: 'Check', external_card: 'Card paid externally' };

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function can(user: AuthUser | undefined, permission: Permission): boolean {
  return user ? hasPermission(user.role, permission) : true;
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch('/api/v1/' + path, {
    method,
    credentials: 'same-origin',
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new ApiError(result.message ?? 'The operation could not be completed.', response.status);
  return result;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function mixHex(hexA: string, hexB: string, weightB: number): string {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const mix = (i: number) => Math.round(a[i] * (1 - weightB) + b[i] * weightB);
  return '#' + [mix(0), mix(1), mix(2)].map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
}

export function applyBranding(branding: ClinicBranding) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement.style;
  root.setProperty('--green', branding.primary_color);
  root.setProperty('--green-hover', mixHex(branding.primary_color, '#000000', 0.18));
  root.setProperty('--forest', branding.sidebar_color);
  root.setProperty('--forest-active', mixHex(branding.sidebar_color, '#ffffff', 0.15));
  root.setProperty('--accent', branding.accent_color);
  root.setProperty('--soft', mixHex(branding.primary_color, '#ffffff', 0.88));
  root.setProperty('--hero-start', branding.sidebar_color);
  root.setProperty('--hero-mid', branding.primary_color);
  root.setProperty('--hero-end', mixHex(branding.primary_color, '#ffffff', 0.16));
  document.title = `${branding.clinic_name} · Practice workspace`;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', branding.sidebar_color);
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
