import type { ClinicBranding } from '../shared/branding.js';
import type { Charge, PaymentMethod, Price } from '../shared/billing.js';
import type { Exam, Vitals } from '../shared/clinical.js';
import type { Permission, PermissionGrant, Role } from '../shared/rbac.js';

export type { ClinicBranding, Permission, Role };
export type ThemePreference = 'light' | 'dark';

export interface AuthUser {
  id: string;
  tenant_id: string;
  location_id: string;
  name: string;
  email: string;
  role: Role;
  themePreference: ThemePreference;
  permissions: readonly Permission[];
}

export interface SessionInfo {
  expires_at: string;
  idle_timeout_seconds: number;
}
export interface StaffSession {
  created_at: string;
  last_activity_at: string;
  expires_at: string;
  current: boolean;
}
export interface TokenInfo {
  purpose: 'invite' | 'recovery';
  expires_at: string;
}
export type AuditOutcome = 'success' | 'denied' | 'failure';
export interface AuditEvent {
  id: string;
  occurred_at: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  actor_role: Role | null;
  action: string;
  outcome: AuditOutcome;
  subject_id: string;
  subject_type: string | null;
  reason: string | null;
  metadata: Record<string, unknown>;
}

export interface StaffMember {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: boolean;
  created_at: string;
  grants: PermissionGrant[];
  active_session_count: number;
}

export interface ClinicStaffOption {
  id: string;
  name: string;
  role: Role;
}

export interface AppointmentTypeOption {
  id: string;
  name: string;
  duration_minutes: number;
  provider_role: 'veterinarian' | 'technician';
  requires_technician: boolean;
  color: string;
}

export interface Clinic {
  name: string; location: string; time_zone: string; currency: string; today: string;
  providers: ClinicStaffOption[];
  doctors: ClinicStaffOption[];
  technicians: ClinicStaffOption[];
  kennel_staff: ClinicStaffOption[];
  types: AppointmentTypeOption[];
}
export type PatientStatus = 'active' | 'inactive' | 'deceased' | 'transferred';
export interface Patient {
  id: string; client_id: string; name: string; species: string; breed: string;
  sex: string; birth_date: string | null; microchip: string; alerts: string; deceased: boolean;
  status: PatientStatus; deceased_on: string | null; deceased_cause: string;
  reproductive_status: string; estimated_age_months: number | null; estimated_age_on: string | null;
  markings: string; rabies_tag: string; insurer: string; insurance_policy: string;
}
export type HouseholdRole = 'primary' | 'authorized_treatment' | 'authorized_pickup';
export interface HouseholdMember { name: string; phone: string; email: string; roles: HouseholdRole[] }
export interface Client {
  id: string; name: string; phone: string; email: string; patients: Patient[];
  version: number;
  reminder_email: boolean; reminder_sms: boolean;
  appointment_contact: 'any' | 'email' | 'sms';
  additional_phones: string[]; additional_emails: string[]; addresses: string[];
  preferred_contact: 'none' | 'phone' | 'email' | 'sms' | 'mail'; marketing_consent: boolean;
  notes: string; alerts: string; referral_source: string; referring_clinic: string; referring_vet: string;
  tags: string[]; household: HouseholdMember[];
}
export type Status = 'booked' | 'confirmed' | 'checked_in' | 'in_room' | 'with_doctor' | 'ready_for_checkout' | 'checked_out' | 'no_show' | 'cancelled';
export const labels: Record<Status, string> = {
  booked: 'Booked', confirmed: 'Confirmed', checked_in: 'Checked in', in_room: 'In room',
  with_doctor: 'With doctor', ready_for_checkout: 'Ready for checkout', checked_out: 'Checked out',
  no_show: 'No-show', cancelled: 'Cancelled',
};
export interface Appointment {
  id: string; patient_id: string; client_id: string; patient: string; client: string;
  tax_exempt?: boolean;
  provider_id: string; provider: string; provider_role: 'veterinarian' | 'technician';
  technician_id: string | null; technician: string | null;
  type_id: string; type: string; type_color: string; requires_technician: boolean;
  starts_at: string; ends_at: string; reason: string; status: Status; status_at: string; version: number;
  local_date: string; local_time: string; local_end_time: string;
  needs_scheduling_review: boolean; scheduling_review_note: string;
  has_visit: boolean; species: string; breed: string; alerts: string;
}

export type ShiftKind = 'shift' | 'break' | 'time_off' | 'on_call';
export interface StaffShift {
  id: string;
  staff_id: string;
  staff_name: string;
  staff_role: 'veterinarian' | 'technician' | 'kennel';
  shift_date: string;
  start_time: string;
  end_time: string;
  kind: ShiftKind;
  notes: string;
}
export interface RosterCoverage {
  date: string;
  doctors: number;
  technicians: number;
  kennel: number;
  warnings: string[];
}
export interface RosterResponse {
  start: string;
  end: string;
  today: string;
  staff: { id: string; name: string; role: 'veterinarian' | 'technician' | 'kennel' }[];
  shifts: StaffShift[];
  coverage: RosterCoverage[];
}

export type KennelSize = 'small' | 'medium' | 'large' | 'cat_condo' | 'isolation';
export type SpeciesAllowed = 'any' | 'dog' | 'cat' | 'exotic';
export type BoardingStatus = 'reserved' | 'checked_in' | 'checked_out' | 'cancelled';
export type BlockType = 'cleaning' | 'maintenance' | 'inpatient';
export type CareCategory = 'feeding' | 'medication' | 'walk' | 'observation';

export interface Kennel {
  id: string;
  code: string;
  name: string;
  size: KennelSize;
  species_allowed: SpeciesAllowed;
  daily_rate_minor: string;
  active: boolean;
  notes: string;
}

export interface WardPatient {
  id: string; patient_id: string; patient: string; ward: string; kennel: string; kennel_code: string;
  attending_vet: string; assigned_tech: string | null; overdue_count: number;
}
export interface Admission extends WardPatient {
  appointment_id: string; client: string; reason: string; status: 'admitted' | 'discharged'; expected_discharge_on: string;
  estimate_version: number | null; deposit_amount_minor: string | null; discharge_notes: string | null;
}
export type TreatmentCategory = 'medication' | 'fluids' | 'feeding' | 'walk' | 'vitals' | 'procedure';
export interface TreatmentOrder {
  id: string; category: TreatmentCategory; title: string; instructions: string;
  scheduled_hours: number[]; catalog_item_id: string | null; quantity: number; active: boolean;
}
export interface TreatmentSlot {
  order_id: string; hour: number; scheduled_for: string; status: 'scheduled' | 'done' | 'skipped';
  notes: string | null; vitals: Vitals | null; overdue: boolean; charge_id: string | null;
  charge?: Charge | null;
}
export interface InpatientFlowsheet {
  admission: Admission; orders: TreatmentOrder[]; entries: TreatmentSlot[];
}
export interface BoardingReservation {
  id: string;
  patient_id: string;
  client_id: string;
  kennel_id: string;
  assigned_staff_id: string | null;
  check_in_date: string;
  check_out_date: string;
  status: BoardingStatus;
  feeding_instructions: string;
  medication_instructions: string;
  belongings: string;
  emergency_contact: string;
  vaccines_verified: boolean;
  notes: string;
  cancel_reason: string | null;
  version: number;
  checked_in_at: string | null;
  checked_out_at: string | null;
  patient: string;
  species: string;
  breed: string;
  alerts: string;
  client: string;
  client_phone: string;
  kennel_code: string;
  kennel_name: string;
  daily_rate_minor: string;
  assigned_staff: string | null;
}
export interface KennelBlock {
  id: string;
  kennel_id: string;
  starts_on: string;
  ends_on: string;
  block_type: BlockType;
  reason: string;
  created_by: string;
  created_by_name: string;
  kennel_code: string;
}
export interface BoardingCareLog {
  id: string;
  category: CareCategory;
  status: 'completed' | 'skipped';
  notes: string;
  recorded_at: string;
  recorded_by: string;
}
export interface BoardingCalendarResponse {
  start: string;
  end: string;
  today: string;
  kennels: Kennel[];
  reservations: BoardingReservation[];
  blocks: KennelBlock[];
  summary: {
    checked_in: number;
    arriving_today: number;
    departing_today: number;
    active_kennels: number;
    occupied_today: number;
    blocked_today: number;
    available_today: number;
  };
}
export interface Note {
  version: number; subjective: string; objective: string; assessment: string; plan: string;
  weight_kg: string | null; signed_at: string | null; updated_at?: string;
  vitals?: Vitals;
  exam?: Exam | null;
  signer_name?: string | null;
  draft_write_id?: string | null;
}
export interface Receipt {
  invoice_id: string; client_id: string; tax_exempt: boolean; balance_due_minor: string;
  invoice_number: string; currency: string; total_minor: string; method: PaymentMethod | null;
  posted_at: string; recorded_at: string | null;
  amount_minor: string | null; paid_minor: string; refunded_minor: string; credit_minor: string;
  voided_at: string | null; void_reason: string | null;
  payments: PaymentEntry[];
  refunds: (Omit<PaymentEntry, 'payer_name'> & { payment_id: string | null; reason: string; tax_minor: string })[];
  credit_notes: { id: string; amount_minor: string; tax_minor: string; credit_minor: string; reason: string; recorded_at: string }[];
  lines: { position: number; description: string; quantity: number; unit_price_minor: string; total_minor: string;
    amount_minor: string; fee_minor: string; discount_minor: string; tax_minor: string;
    price_snapshot: Price | null; override_reason: string | null; provider_id?: string | null; provider_name?: string | null }[];
}
export interface PaymentEntry {
  id: string; method: PaymentMethod; amount_minor: string; payer_name: string | null; processor_ref: string | null; recorded_at: string;
}
export interface LedgerEntry {
  id: string; kind: 'deposit' | 'payment' | 'refund' | 'credit_note' | 'void';
  invoice_number: string | null; amount_minor: string; method: PaymentMethod | null; payer_name: string | null;
  processor_ref: string | null; reason: string | null; tax_minor: string | null; credit_minor: string | null; recorded_at: string;
}
export interface ClientAccount {
  currency: string; tax_exempt: boolean; tax_exempt_reason: string | null;
  balance_due_minor: string; available_credit_minor: string; total_deposits_minor: string;
  invoices: { id: string; appointment_id: string; invoice_number: string; total_minor: string;
    balance_due_minor: string; status: 'paid' | 'partial' | 'unpaid' | 'voided' }[];
  ledger: LedgerEntry[];
}
export interface Reconciliation extends Record<PaymentMethod, string> {
  deposits: string; refunds: string;
  deposits_by_method: Record<PaymentMethod, string>; refunds_by_method: Record<PaymentMethod, string>;
}
export const methods: Record<PaymentMethod, string> = {
  cash: 'Cash', check: 'Check', external_card: 'Card paid externally (terminal)',
  card_not_present: 'Card not present (hosted processor)', gift_card: 'Gift card', account_credit: 'Account credit',
};
export const ledgerLabels: Record<LedgerEntry['kind'], string> = {
  payment: 'Payment', deposit: 'Deposit', refund: 'Refund', credit_note: 'Credit note', void: 'Invoice voided',
};
export function positiveMinor(value: string) {
  const match = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return cents > 0 && cents <= 10 ** 13 ? cents : null;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export interface Vaccination {
  id: string; vaccine_name: string; antigen: string; lot_number: string; expiration_date: string | null;
  administered_on: string; due_on: string | null; signed_at: string | null; signed_by_name: string | null;
}
export const recallStages = {
  upcoming: 'Upcoming', first_notice: 'First notice', second_notice: 'Second notice', overdue: 'Overdue',
} as const;
export interface Recall {
  id: string; title: string; patient: string; client: string; due_on: string; stage: keyof typeof recallStages;
  status: 'open' | 'completed' | 'dismissed' | 'suppressed'; status_reason: string;
  deliveries: { id: string; stage: Exclude<keyof typeof recallStages, 'upcoming'>; channel: string; status: string; detail: string }[];
}
export interface RecallCatalogItem { id: string; code: string; description: string; active: boolean; track_stock: boolean }
export interface RecallRule {
  id: string; catalog_item_id: string; catalog_code: string; catalog_name: string; name: string; interval_months: number;
  email: boolean; sms: boolean; postcard: boolean; first_notice_days: number; second_notice_days: number;
  overdue_notice_days: number; template: string; active: boolean;
}

export function can(user: AuthUser | undefined, permission: Permission): boolean {
  return user ? user.permissions.includes(permission) : true;
}

export async function api<T>(path: string, method = 'GET', body?: unknown, { passive = false, signal }: {
  passive?: boolean; signal?: AbortSignal;
} = {}): Promise<T> {
  const payload = body !== undefined ? body : (!['GET', 'HEAD', 'OPTIONS'].includes(method) ? {} : undefined);
  const response = await fetch('/api/v1/' + path, {
    method,
    credentials: 'same-origin',
    signal,
    headers: {
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(passive ? { 'X-OVC-Passive': '1' } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  return jsonResponse<T>(response);
}

async function jsonResponse<T>(response: Response): Promise<T> {
  const result = await response.json();
  if (!response.ok) {
    const error = new ApiError(result.message ?? 'The operation could not be completed.', response.status);
    if (response.status === 401 && /^Your session (expired|timed out)/.test(error.message)) {
      window.dispatchEvent(new CustomEvent('ovc:session-expired', { detail: error.message }));
    }
    throw error;
  }
  return result;
}

export async function download(path: string, filename: string) {
  const response = await fetch('/api/v1/' + path, { credentials: 'same-origin' });
  if (!response.ok) await jsonResponse(response);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
  root.setProperty('--brand-primary', branding.primary_color);
  root.setProperty('--brand-primary-hover', mixHex(branding.primary_color, '#000000', 0.18));
  root.setProperty('--brand-sidebar', branding.sidebar_color);
  root.setProperty('--brand-sidebar-active', mixHex(branding.sidebar_color, '#ffffff', 0.15));
  root.setProperty('--brand-accent', branding.accent_color);
  root.setProperty('--brand-soft', mixHex(branding.primary_color, '#ffffff', 0.88));
  root.setProperty('--brand-hero-end', mixHex(branding.primary_color, '#ffffff', 0.16));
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
