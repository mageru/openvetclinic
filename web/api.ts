import type { BackupRun, BackupStatus, RecoveryDrill } from '../shared/backups.js';
import type { ClinicBranding } from '../shared/branding.js';
import { AA_TEXT_CONTRAST, contrastRatio } from '../shared/branding.js';
import type { ClinicLocale, WeightUnit } from '../shared/localization.js';
import type { Charge, PaymentMethod, Price } from '../shared/billing.js';
import type { Exam, Vitals } from '../shared/clinical.js';
import type { TeamOnboarding, TourCatalog, TourProgress, TourUpdate } from '../shared/onboarding.js';
import type { Permission, PermissionGrant, Role } from '../shared/rbac.js';

export type { ClinicBranding, Permission, Role };
export type ThemePreference = 'light' | 'dark';

export interface OidcProviderInput {
  enabled: boolean;
  provider_name: string;
  issuer_url: string;
  client_id: string;
  scopes: string;
  auto_link_by_email: boolean;
  client_secret?: string;
  clear_client_secret?: boolean;
}
interface OidcLink {
  staff_id: string;
  issuer_url: string;
  subject: string;
  email: string | null;
  linked_at: string;
  last_login_at: string | null;
}
export interface OidcConfig extends OidcProviderInput {
  has_client_secret: boolean;
  callback_url: string | null;
  links: OidcLink[];
}

export const oidcApi = {
  status: (signal: AbortSignal) => api<{ enabled: boolean; provider_name?: string }>('auth/oidc/status', 'GET', undefined, { signal }),
  config: (signal?: AbortSignal) => api<OidcConfig>('admin/oidc', 'GET', undefined, { signal }),
  save: (input: OidcProviderInput) => api<OidcConfig>('admin/oidc', 'PUT', input),
  discover: (issuer_url: string) => api<{ issuer: string }>('admin/oidc/test', 'POST', { issuer_url }),
  link: (staffId: string, subject: string) => api<OidcLink>('admin/staff/' + staffId + '/oidc-link', 'PUT', { subject }),
  unlink: (staffId: string) => api('admin/staff/' + staffId + '/oidc-link', 'DELETE'),
};

export const backupsApi = {
  status: (signal?: AbortSignal) => api<BackupStatus>('backups/status', 'GET', undefined, { signal }),
  run: () => api<BackupRun>('backups/runs', 'POST'),
  drill: () => api<RecoveryDrill>('backups/drills', 'POST'),
};

export const onboardingApi = {
  tours: () => api<TourCatalog>('onboarding/tours'),
  save: (id: string, progress: TourUpdate) => api<TourProgress>('onboarding/tours/' + encodeURIComponent(id) + '/progress', 'PUT', progress),
  reset: (id: string) => api<TourProgress>('onboarding/tours/' + encodeURIComponent(id) + '/reset', 'POST'),
  team: (signal: AbortSignal) => api<TeamOnboarding>('onboarding/team-progress', 'GET', undefined, { signal }),
};

export interface AuthUser {
  id: string;
  tenant_id: string;
  location_id: string;
  name: string;
  email: string;
  role: Role;
  themePreference: ThemePreference;
  permissions: readonly Permission[];
  mfa_enabled: boolean;
  mfa_required: boolean;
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
  mfa_enabled: boolean;
  mfa_required: boolean;
  mfa_enrolled_at: string | null;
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
  is_procedure: boolean;
  is_telemedicine: boolean;
  color: string;
  required_room_category: string | null;
  required_equipment_ids: string[];
  eligible_provider_ids: string[];
  eligible_primary_provider_ids: string[];
  eligible_technician_ids: string[];
}

export interface ClinicHour {
  weekday: number; is_closed: boolean; open_time: string; close_time: string;
}
export type ClinicClosureInput = {
  closure_date: string; all_day: boolean; start_time: string | null; end_time: string | null; reason: string;
};
export interface ClinicClosure extends ClinicClosureInput { id: string; created_at: string }
export type ClinicResourceInput = {
  name: string; kind: 'room' | 'equipment'; category: string; notes: string; active: boolean;
};
export interface ClinicResource extends ClinicResourceInput { id: string; created_at: string }
export interface ClinicAppointmentType extends AppointmentTypeOption {
  active: boolean;
  online_bookable: boolean; online_allow_new_clients: boolean; online_lead_time_hours: number;
  online_max_days_ahead: number; online_deposit_cents: number; online_provider_ids: string[];
}
export type ClinicAppointmentTypeInput = Omit<ClinicAppointmentType, 'eligible_primary_provider_ids' | 'eligible_technician_ids'>;
export interface ClinicSettingsResponse {
  hours: ClinicHour[]; closures: ClinicClosure[]; resources: ClinicResource[]; appointment_types: ClinicAppointmentType[];
  online_staff: (ClinicStaffOption & { active: boolean })[];
}

export interface Clinic extends ClinicLocale {
  name: string; location: string; today: string;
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
  marketing_email: boolean; marketing_sms: boolean;
  marketing_email_changed_at: string | null; marketing_sms_changed_at: string | null; marketing_consent_source: string | null;
  appointment_contact: 'any' | 'email' | 'sms';
  additional_phones: string[]; additional_emails: string[]; addresses: string[];
  preferred_contact: 'none' | 'phone' | 'email' | 'sms' | 'mail'; marketing_consent: boolean;
  notes: string; alerts: string; referral_source: string; referring_clinic: string; referring_vet: string;
  tags: string[]; household: HouseholdMember[];
}
export type Status = 'booked' | 'confirmed' | 'checked_in' | 'in_room' | 'with_doctor' | 'ready_for_checkout' | 'checked_out' | 'no_show' | 'cancelled';
export type CommunicationChannel = 'call' | 'email' | 'sms' | 'in_person';
export type OutreachChannel = 'email' | 'sms';
export type SmsThread = {
  id: string; phone: string; client_id: string | null; patient_id: string | null;
  assigned_staff_id: string | null; status: 'open' | 'closed'; unread_count: number;
  client_name?: string; patient_name?: string; last_message_preview: string; last_message_at: string | null;
};
export type SmsConversation = { thread: SmsThread; messages: SmsMessage[] };
export type SmsMessage = { id: string; body: string; direction: 'inbound' | 'outbound'; staff_name?: string;
  delivery_status: 'received' | 'sent' | 'failed'; delivery_error: string | null; created_at: string };
export type SmsTemplate = { id: string; name: string; body: string; category: string };
export type SurveySettings = { enabled: boolean; default_message: string; google_review_url: string | null; min_rating_for_review: number };
export type SurveyEncounter = { id: string; starts_at: string; patient_name: string; client_name: string };
export type VisitSurvey = { id: string; patient_name: string; client_name: string; link: string | null;
  status: 'sent' | 'submitted' | 'expired' | 'revoked'; sent_channel: OutreachChannel | 'link'; sent_at: string;
  expires_at: string; rating: number | null; delivery_error?: string };
export type SurveySummary = { sent_count: number; response_count: number; response_rate: number; average_rating: number | null;
  average_nps: number | null; review_prompts_count: number; rating_breakdown: Record<number, number>;
  recent_comments: { id: string; comment: string; rating: number; submitted_at: string }[] };
export type MarketingSegment = { species?: string; has_open_recall?: boolean; visited_within_days?: number; not_visited_in_days?: number };
export type MarketingCampaign = { id: string; name: string; subject: string; body: string; status: 'draft' | 'sending' | 'sent' | 'failed';
  channel: OutreachChannel; segment_filter: MarketingSegment; audience_count: number; sent_count: number; suppressed_count: number;
  failed_count: number; sent_at: string | null };
export type MarketingPreview = { audience_count: number; eligible_count: number; suppressed_count: number; deceased_count: number;
  recipients: { client_id: string; client_name: string; patient_name: string; suppression_reason: string | null }[] };
export type MarketingDetail = { campaign: MarketingCampaign; recipients: {
  id: string; client_name: string | null; patient_name: string | null; contact_value: string | null;
  status: 'sent' | 'suppressed' | 'failed'; suppression_reason: string | null; delivery_error: string | null }[] };
export interface Communication {
  id: string; channel: CommunicationChannel; body: string; occurred_at: string;
  subject?: string; author?: string; direction?: 'note' | 'inbound' | 'outbound'; contact_value?: string | null;
  delivery_status: 'logged' | 'sent' | 'failed'; delivery_error: string | null;
}
export interface OwnerUpdates {
  blocked: Partial<Record<'sms' | 'email', string>>;
  updates: Communication[];
}
export interface IntakeForm {
  id: string; title: string; expires_at: string; status: 'sent' | 'submitted' | 'expired' | 'revoked';
  submitted_at: string | null; submitted_by_name?: string | null; responses?: Record<string, string> | null;
}
export interface IntakeInvitation {
  id: string; link: string; delivery_status: Communication['delivery_status']; delivery_error: string | null;
}
export const labels: Record<Status, string> = {
  booked: 'Booked', confirmed: 'Confirmed', checked_in: 'Checked in', in_room: 'In room',
  with_doctor: 'With doctor', ready_for_checkout: 'Ready for checkout', checked_out: 'Checked out',
  no_show: 'No-show', cancelled: 'Cancelled',
};
export interface Appointment {
  physical_location?: string | null;
  location_updated_at?: string | null;
  id: string; patient_id: string; client_id: string; patient: string; client: string;
  patients: Pick<Patient, 'id' | 'name' | 'species' | 'breed'>[] | null;
  is_telemedicine: boolean; video_link: string | null; booked_online: boolean; deposit_required_cents: number;
  tax_exempt?: boolean;
  provider_id: string; provider: string; provider_role: 'veterinarian' | 'technician';
  technician_id: string | null; technician: string | null;
  room_id: string | null; room_name: string | null; room_category: string | null;
  equipment: Pick<ClinicResource, 'id' | 'name' | 'category'>[];
  type_id: string; type: string; type_color: string; requires_technician: boolean;
  starts_at: string; ends_at: string; reason: string; status: Status; status_at: string; version: number;
  local_date: string; local_time: string; local_end_time: string;
  needs_scheduling_review: boolean; scheduling_review_note: string;
  shift_override_reason?: string;
  has_visit: boolean; species: string; breed: string; alerts: string;
  series_id: string | null; occurrence_index: number | null; is_procedure: boolean;
  drop_off_at: string | null; pick_up_at: string | null;
  local_drop_off_time: string | null; local_pick_up_time: string | null;
  pre_op_instructions: string; fasting_hours: number | null;
}

export type BoardArea = 'lobby' | 'exam' | 'treatment' | 'boarding';
export interface OnSiteBoard {
  locations: { name: string; area: BoardArea }[];
  patients: { id: string; patient_id: string; patient: string; kind: 'appointment' | 'boarding' | 'inpatient';
    status: string; status_at: string; appointment_id: string | null; physical_location: string; area: BoardArea;
    provider: string | null; technician: string | null; location_updated_at: string | null }[];
}

export type SeriesFrequency = 'daily' | 'weekly' | 'biweekly' | 'monthly';
export interface ProcedureInput {
  drop_off_time: string | null; pick_up_time: string | null; pre_op_instructions: string; fasting_hours: number | null;
}
export interface AppointmentResourceInput {
  room_id?: string | null; equipment_ids?: string[]; duration_minutes?: number;
}
export interface BookingInput extends Partial<ProcedureInput>, AppointmentResourceInput {
  patient_id: string; provider_id: string; technician_id: string | null; type_id: string; date: string; time: string;
  reason: string; override_reason?: string;
  additional_patient_ids?: string[]; video_link?: string | null;
}
export type RescheduleInput = Pick<BookingInput, 'date' | 'time' | 'override_reason'> &
  Partial<Pick<BookingInput, 'provider_id' | 'technician_id' | 'additional_patient_ids' | 'video_link'>> &
  Partial<ProcedureInput> & AppointmentResourceInput & { version: number };
export interface RecurringBooking extends BookingInput { frequency: SeriesFrequency; occurrences: number }
export interface AppointmentSeries {
  id: string; status: 'active' | 'cancelled'; frequency: SeriesFrequency; occurrences: number;
  local_time: string; start_date: string;
}
type SeriesOccurrence = Pick<Appointment, 'id' | 'series_id' | 'occurrence_index' | 'starts_at' | 'ends_at' | 'status' | 'version'>;

export type OfferChannel = 'email' | 'sms';
export interface WaitlistOffer {
  id: string; status: 'queued' | 'sent' | 'accepted' | 'declined' | 'expired' | 'failed'; channel: OfferChannel;
  slot_starts_at: string; slot_ends_at: string; expires_at: string; sent_at: string | null; booked_appointment_id: string | null;
}
export interface WaitlistInput {
  patient_id: string; type_id: string; preferred_provider_id: string | null; current_appointment_id: string | null;
  earliest_date: string; latest_date: string; preferred_time_window: 'any' | 'morning' | 'afternoon'; notes: string;
}
export interface WaitlistEntry extends WaitlistInput {
  id: string; patient: string; client: string; type: string; preferred_provider: string | null; current_starts_at: string | null;
  status: 'waiting' | 'offered' | 'booked' | 'expired' | 'cancelled'; latest_offer: WaitlistOffer | null;
}
export interface OfferInput { date: string; time: string; provider_id: string; technician_id: string | null; channel?: OfferChannel }

export type TriagePriority = 'critical' | 'urgent' | 'stable';
export type TriageStatus = 'waiting' | 'in_treatment' | 'admitted' | 'discharged' | 'left';
export interface TriageInput {
  patient_id: string; priority: TriagePriority; chief_complaint: string; vitals_summary: string; triage_notes: string;
  assigned_provider_id: string | null;
}
export interface TriageRecord extends TriageInput {
  id: string; status: TriageStatus; version: number; arrived_at: string; seen_at: string | null; resolved_at: string | null;
}
export interface TriageEntry extends TriageRecord { patient: string; client: string; assigned_provider: string | null }
export type TriageUpdate = Partial<Omit<TriageInput, 'patient_id'>> & { version: number; status?: TriageStatus };

export interface AttendancePolicy {
  late_cancel_window_hours: number; no_show_fee_cents: number; late_cancel_fee_cents: number;
}
export interface AttendanceEvent {
  id: string; client_id: string; client: string; patient_id: string; patient: string; appointment_id: string;
  kind: 'no_show' | 'late_cancel'; occurred_at: string; hours_before_start: number; fee_cents: number;
  fee_status: 'none' | 'assessed' | 'waived' | 'invoiced'; waive_reason: string;
}
export interface AttendanceSummary {
  no_show_count: number; late_cancel_count: number; total_assessed_fee_cents: number; events: AttendanceEvent[];
}

export interface ReminderRule {
  type_id: string; name: string; is_procedure: boolean; email: boolean; sms: boolean; lead_minutes: number; template: string;
  confirmation_email: boolean; confirmation_sms: boolean; confirmation_lead_minutes: number; confirmation_template: string;
  pre_op_email: boolean; pre_op_sms: boolean; pre_op_lead_minutes: number; pre_op_template: string;
  fasting_email: boolean; fasting_sms: boolean; fasting_lead_minutes: number; fasting_template: string;
}

export type ShiftKind = 'shift' | 'break' | 'time_off' | 'on_call';
export interface StaffShift {
  id: string;
  staff_id: string;
  staff_name: string;
  staff_role: Role;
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
  skills: Record<string, number>;
  rule_alerts: { rule_id: string; rule_name: string; message: string }[];
}
export interface RosterResponse {
  start: string;
  end: string;
  today: string;
  staff: ClinicStaffOption[];
  shifts: StaffShift[];
  coverage: RosterCoverage[];
}

export interface CoverageRule {
  id: string; name: string; weekdays: number[]; min_doctors: number; min_technicians: number; min_kennel: number;
  skill_requirements: { skill: string; min_count: number }[]; active: boolean;
}
export interface RotationSlot {
  week_index: number; weekday: number; start_time: string; end_time: string; kind: 'shift' | 'on_call'; notes: string;
}
export interface StaffRotation {
  id: string; name: string; cycle_weeks: number; notes: string; active: boolean; slots: RotationSlot[];
}
export type OnCallTier = 'primary' | 'backup';
export interface OnCallRotation {
  id: string; name: string; tier: OnCallTier; staff_ids: string[]; start_time: string; end_time: string;
  rotation_days: number; notes: string; active: boolean;
}
export interface OnCallAssignment {
  id: string; shift_id: string; rotation_id: string | null; tier: OnCallTier; staff_id: string; staff_name: string;
  staff_role: Role; shift_date: string; start_time: string; end_time: string; escalation_notes: string;
  acknowledged_at: string | null; acknowledged_by: string | null;
  availability_warning: string | null;
}
export interface ShiftNotification {
  id: string; shift_id: string | null; kind: string; title: string; body: string; shift_date: string;
  read_at: string | null; created_at: string;
}
export interface MyRosterResponse {
  start: string; end: string; today: string;
  shifts: Omit<StaffShift, 'staff_name' | 'staff_role'>[];
  assignments: OnCallAssignment[]; notifications: ShiftNotification[]; unread_count: number;
}
export interface OnCallRotaResponse {
  start: string; end: string; today: string; rotations: OnCallRotation[]; assignments: OnCallAssignment[];
}

export type CredentialType = 'license' | 'dea' | 'ce' | 'certification';
export interface StaffCredential {
  id: string; staff_id: string; staff_name: string; credential_type: CredentialType; title: string;
  credential_number: string; issuing_authority: string; issued_on: string | null; expires_on: string | null; notes: string;
  alert_status: 'expired' | 'expiring_soon' | 'valid' | 'no_expiry'; days_until_expiry: number | null;
}
export interface StaffSkill { staff_id: string; skill: string }
export interface StaffCredentials { credentials: StaffCredential[]; skills: StaffSkill[] }
export type CredentialAlert = StaffCredential & { alert_status: 'expired' | 'expiring_soon'; days_until_expiry: number };
export type WorkforceRequestStatus = 'pending' | 'approved' | 'denied' | 'cancelled';
export interface WorkforceRequest {
  id: string; status: WorkforceRequestStatus; reason: string; review_note: string;
  reviewed_by: string | null; reviewed_at: string | null; created_at: string;
}
export interface TimeOffRequest extends WorkforceRequest {
  staff_id: string; staff_name: string; start_date: string; end_date: string; start_time: string; end_time: string;
}
export interface ShiftSwapRequest extends WorkforceRequest {
  requester_id: string; target_staff_id: string; requester_name: string; target_staff_name: string;
  requester_shift_id: string | null; target_shift_id: string | null;
  requester_shift_start: string | null; target_shift_start: string | null; target_shift_required: boolean;
}
export interface ClockEntry {
  id: string; staff_id: string; clock_in_at: string; clock_out_at: string | null;
  break_start_at: string | null; break_minutes: number; notes: string;
}
export interface TimeEntry extends ClockEntry {
  staff_name: string; staff_role: Role; work_date: string; net_minutes: number; net_hours: number;
}
export interface Timesheet { entries: TimeEntry[]; active: ClockEntry | null }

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
  weight_input?: { unit: WeightUnit; value: string };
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
    wellness_quantity?: number | null; wellness_savings_minor?: string | null;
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
  constructor(message: string, readonly status: number, readonly details?: unknown) { super(message); }
}

export class ApiNetworkError extends Error {
  constructor(cause: unknown) { super('Could not reach the clinic server.', { cause }); }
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

export async function api<T>(path: string, method = 'GET', body?: unknown, { passive = false, signal, expectedStaff }: {
  passive?: boolean; signal?: AbortSignal; expectedStaff?: string;
} = {}): Promise<T> {
  const payload = body !== undefined ? body : (!['GET', 'HEAD', 'OPTIONS'].includes(method) ? {} : undefined);
  const response = await fetch('/api/v1/' + path, {
    method,
    credentials: 'same-origin',
    signal,
    headers: {
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(passive ? { 'X-OVC-Passive': '1' } : {}),
      ...(expectedStaff ? { 'X-OVC-Expected-Staff': expectedStaff } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  }).catch(cause => {
    if (!(cause instanceof TypeError) || signal?.aborted) throw cause;
    window.dispatchEvent(new Event('ovc:network-unavailable'));
    throw new ApiNetworkError(cause);
  });
  if (path === 'auth/me' && [502, 503, 504].includes(response.status)) {
    window.dispatchEvent(new Event('ovc:network-unavailable'));
    throw new ApiNetworkError(new Error('Staff session gateway unavailable.'));
  }
  return jsonResponse<T>(response);
}

async function jsonResponse<T>(response: Response): Promise<T> {
  const result = await response.json();
  if (!response.ok) {
    const error = new ApiError(result.message ?? 'The operation could not be completed.', response.status, result);
    if (response.status === 401 && /^Your session (expired|timed out)/.test(error.message)) {
      window.dispatchEvent(new CustomEvent('ovc:session-expired', { detail: error.message }));
    }
    throw error;
  }
  return result;
}

export interface RetentionPolicy {
  jurisdiction: string;
  medical_record_retention_years: number;
  controlled_drug_retention_years: number;
  billing_retention_years: number;
  notes: string;
}

export interface ComplianceCheck {
  id: string;
  category: string;
  title: string;
  description: string;
  jurisdiction_note: string;
  status: string;
  evidence: string;
  reviewer_name: string | null;
  reviewed_at: string | null;
}

export interface ComplianceHold {
  id: string;
  subject_name: string;
  scope_type: string;
  case_reference: string;
  reason: string;
  status: 'active' | 'released';
  placed_at: string;
  release_reason: string | null;
  released_at: string | null;
}

export interface ComplianceIncident {
  id: string;
  title: string;
  category: string;
  severity: string;
  status: string;
  summary: string;
  affected_scope: string;
  discovered_at: string;
  root_cause: string;
  remediation: string;
  regulatory_notification_required: boolean;
  regulatory_notified_at: string | null;
  reporter_name: string;
  reviewer_name: string | null;
  reviewed_at: string | null;
}

export interface ComplianceRequest {
  id: string;
  client_id: string;
  client_name: string;
  request_type: 'export' | 'deletion';
  regulation: string;
  status: string;
  requester_name: string;
  requester_email: string;
  notes: string;
  created_at: string;
  due_at: string | null;
  resolution_summary: string;
  retained_exceptions: { category: string; count: number; immutable_count: number; retain_until: string | null }[];
}

export interface ComplianceOverview {
  retention_policy: RetentionPolicy;
  checklist_items: ComplianceCheck[];
  legal_holds: ComplianceHold[];
  incidents: ComplianceIncident[];
  privacy_requests: ComplianceRequest[];
  subjects: { id: string; name: string; email: string; phone: string; patients: { id: string; name: string }[] }[];
  retention_summary: { clinical_visits: number; controlled_drug_entries: number; invoices: number };
}

export const complianceApi = {
  overview: (signal?: AbortSignal) => api<ComplianceOverview>('compliance/overview', 'GET', undefined, { signal }),
  policy: (input: RetentionPolicy) => api('compliance/retention-policy', 'PATCH', input),
  addCheck: (input: Record<string, string>) => api('compliance/checklist', 'POST', input),
  reviewCheck: (id: string, input: Record<string, string>) => api('compliance/checklist/' + id, 'PATCH', input),
  placeHold: (input: Record<string, string>) => api('compliance/legal-holds', 'POST', input),
  releaseHold: (id: string, release_reason: string) => api(`compliance/legal-holds/${id}/release`, 'POST', { release_reason }),
  saveIncident: (input: unknown, id?: string) => api(id ? 'compliance/incidents/' + id : 'compliance/incidents',
    id ? 'PATCH' : 'POST', input),
  createRequest: (input: unknown) => api('compliance/privacy-requests', 'POST', input),
  export: (id: string) => api<Record<string, unknown>>(`compliance/privacy-requests/${id}/export`),
  delete: (id: string) => api(`compliance/privacy-requests/${id}/execute-deletion`, 'POST'),
};

export const seriesApi = {
  create: (input: RecurringBooking) => api<AppointmentSeries & { appointments: SeriesOccurrence[] }>('appointments/series', 'POST', input),
  get: (id: string) => api<AppointmentSeries & { appointments: Appointment[] }>('appointments/series/' + id),
  cancel: (id: string, reason: string) => api<Pick<AppointmentSeries, 'id' | 'status'> & { cancelled_count: number }>(
    'appointments/series/' + id + '/cancel', 'POST', { reason }),
};

export type RefillStatus = 'pending' | 'approved' | 'denied' | 'cancelled';
export interface RefillRequest {
  id: string; prescription_id: string; patient: string; drug: string; status: RefillStatus; notes: string;
  refill_number: number | null; decision_notes: string; created_at: string; reviewed_at: string | null;
}
export interface StaffRefillRequest extends RefillRequest {
  client: string; requested_by_name: string; requested_by_email: string; remaining_refills: number; eligible_patient: boolean;
  strength: string; strength_unit: string; frequency: string; quantity: string; quantity_unit: string; reviewed_by_name: string | null;
}
export interface PortalAppointmentRequest {
  id: string; patient: string; appointment_type: string; preferred_date: string;
  preferred_window: 'morning' | 'afternoon' | 'any'; reason: string; notes: string;
  status: 'pending' | 'scheduled' | 'declined' | 'cancelled'; review_notes: string;
}
export interface StaffPortalAppointment extends PortalAppointmentRequest {
  client: string; bookings: { id: string; starts_at: string; reason: string }[];
}
export interface PortalSummary extends DateTimePreferences {
  session: { display_name: string }; client: { id: string; name: string }; branding: ClinicBranding;
  today: string; currency: string; balance_due_minor: string;
  pets: Pick<Patient, 'id' | 'name' | 'species' | 'breed' | 'sex' | 'birth_date' | 'status' | 'deceased'>[];
  appointment_types: { id: string; name: string }[];
  discharge_instructions: { id: string; patient_id: string; patient_name: string; title: string; body: string;
    created_at: string; visit_date: string }[];
  appointments: ({ id: string; patient: string; appointment_type: string; starts_at: string; reason: string; status: Status } &
    Pick<Appointment, 'patients' | 'is_telemedicine' | 'video_link'>)[];
  vaccinations: { id: string; patient_id: string; patient: string; vaccine_name: string;
    administered_on: string; due_on: string | null; signed_at: string | null }[];
  prescriptions: { id: string; patient: string; drug: string; strength: string; strength_unit: string; frequency: string;
    remaining_refills: number; eligible_patient: boolean; pending_request_id: string | null }[];
  refill_requests: RefillRequest[]; appointment_requests: PortalAppointmentRequest[];
  invoices: { id: string; invoice_number: string; currency: string; total_minor: string; balance_due_minor: string;
    status: string; posted_at: string; lines: { position: number; description: string; quantity: number; total_minor: string }[] }[];
  receipts: { id: string; invoice_number: string; currency: string; amount_minor: string; method: string; recorded_at: string }[];
}
export const clinicSettingsApi = {
  get: (passive = false) => api<ClinicSettingsResponse>('clinic-settings', 'GET', undefined, { passive }),
  saveHours: (hours: ClinicHour[]) => api<{ hours: ClinicHour[] }>('clinic-settings/hours', 'PUT', { hours }),
  addClosure: (input: ClinicClosureInput) => api<ClinicClosure & { flagged_appointments: { id: string; version: number }[] }>(
    'clinic-settings/closures', 'POST', input),
  deleteClosure: (id: string) => api<{ deleted: boolean }>('clinic-settings/closures/' + id, 'DELETE'),
  addResource: (input: ClinicResourceInput) => api<ClinicResource>('clinic-settings/resources', 'POST', input),
  updateResource: (id: string, input: Partial<ClinicResourceInput>) =>
    api<ClinicResource>('clinic-settings/resources/' + id, 'PATCH', input),
  addAppointmentType: (input: ClinicAppointmentTypeInput) =>
    api<ClinicAppointmentType>('clinic-settings/appointment-types', 'POST', input),
  updateAppointmentType: (id: string, input: Partial<Omit<ClinicAppointmentTypeInput, 'id'>>) =>
    api<ClinicAppointmentType>('clinic-settings/appointment-types/' + encodeURIComponent(id), 'PATCH', input),
};
export const waitlistApi = {
  list: (passive = false) => api<WaitlistEntry[]>('waitlist', 'GET', undefined, { passive }),
  upcoming: (patientId: string) => api<Appointment[]>('appointments?patient_id=' + encodeURIComponent(patientId)),
  create: (input: WaitlistInput) => api<{ id: string; status: WaitlistEntry['status'] }>('waitlist', 'POST', input),
  offer: (id: string, input: OfferInput) => api<WaitlistOffer>('waitlist/' + id + '/offer', 'POST', input),
  accept: (id: string) => api<{ booked_appointment_id: string }>('waitlist/offers/' + id + '/accept', 'POST'),
  decline: (id: string) => api<{ status: 'declined' }>('waitlist/offers/' + id + '/decline', 'POST'),
  cancel: (id: string) => api<{ status: 'cancelled' }>('waitlist/' + id + '/cancel', 'POST'),
};
export const triageApi = {
  list: ({ includeResolved = false, passive = false } = {}) =>
    api<TriageEntry[]>('triage?include_resolved=' + includeResolved, 'GET', undefined, { passive }),
  register: (input: TriageInput) => api<TriageRecord>('triage', 'POST', input),
  update: (id: string, input: TriageUpdate) => api<TriageRecord>('triage/' + id, 'PATCH', input),
};
export const attendanceApi = {
  policy: () => api<AttendancePolicy>('attendance/policy'),
  savePolicy: (input: AttendancePolicy) => api<AttendancePolicy>('attendance/policy', 'PUT', input),
  events: (clientId?: string) => api<AttendanceEvent[]>('attendance/events' + (clientId ? '?client_id=' + encodeURIComponent(clientId) : '')),
  client: (clientId: string) => api<AttendanceSummary>('attendance/clients/' + clientId),
  waive: (id: string, reason: string) => api<Pick<AttendanceEvent, 'id' | 'kind' | 'fee_cents' | 'fee_status' | 'waive_reason'>>(
    'attendance/events/' + id + '/waive', 'POST', { reason }),
};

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
  const sidebarHighlight = mixHex(branding.sidebar_color, '#ffffff', 0.15);
  root.setProperty('--brand-sidebar-active', ['#ffffff', branding.accent_color]
    .every(text => contrastRatio(text, sidebarHighlight) >= AA_TEXT_CONTRAST) ? sidebarHighlight : branding.sidebar_color);
  root.setProperty('--brand-accent', branding.accent_color);
  root.setProperty('--brand-soft', mixHex(branding.primary_color, '#ffffff', 0.88));
  root.setProperty('--brand-hero-end', mixHex(branding.primary_color, '#ffffff', 0.16));
  document.title = `${branding.clinic_name} · Practice workspace`;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', branding.sidebar_color);
}

export const errorText = (error: unknown) => error instanceof Error ? error.message : 'Try again.';
let staffLocale: ClinicLocale | undefined;
export function setStaffLocale(settings?: ClinicLocale) { staffLocale = settings; }
export function getStaffLocale() { return staffLocale; }

export type DateTimePreferences = Pick<ClinicLocale, 'locale' | 'time_zone' | 'date_format' | 'time_format'>;
type DateTimeValue = string | number | Date;
type DateTimeSettings = Partial<DateTimePreferences> | string;
const calendarDate = /^\d{4}-\d{2}-\d{2}$/;
const wallTime = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

function dateTimePreferences(prefs?: DateTimeSettings): DateTimePreferences {
  return { locale: 'en-US', time_zone: 'UTC', date_format: 'MDY', time_format: '12h', ...staffLocale,
    ...(typeof prefs === 'string' ? { time_zone: prefs } : prefs) };
}

function dateParts(value: DateTimeValue, prefs: DateTimePreferences, weekday?: 'short' | 'long') {
  const date = new Date(value);
  if (!Number.isFinite(+date)) return;
  const timeZone = typeof value === 'string' && calendarDate.test(value) ? 'UTC' : prefs.time_zone;
  const parts = new Intl.DateTimeFormat(prefs.locale, {
    weekday, month: 'short', day: 'numeric', year: 'numeric', timeZone, calendar: 'gregory',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value;
  const day = part('day'), year = part('year');
  const monthPart = part('month') ?? '';
  const month = /^\p{Decimal_Number}+$/u.test(monthPart)
    ? new Intl.DateTimeFormat(prefs.locale, { month: 'short', timeZone, calendar: 'gregory' }).format(date)
    : monthPart;
  const label = prefs.date_format === 'DMY' ? `${day} ${month} ${year}`
    : prefs.date_format === 'YMD' ? `${year} ${month} ${day}` : `${month} ${day}, ${year}`;
  return { weekday: part('weekday'), label };
}

export function formatDate(value: DateTimeValue, prefs?: DateTimeSettings) {
  return dateParts(value, dateTimePreferences(prefs))?.label ?? '—';
}

export function formatDay(value: DateTimeValue, prefs?: DateTimeSettings, weekday: 'short' | 'long' = 'long') {
  const parts = dateParts(value, dateTimePreferences(prefs), weekday);
  return parts ? `${parts.weekday}, ${parts.label}` : '—';
}

export function formatWeekday(value: DateTimeValue, prefs?: DateTimeSettings) {
  return dateParts(value, dateTimePreferences(prefs), 'short')?.weekday ?? '—';
}

export function formatTime(value: DateTimeValue, prefs?: DateTimeSettings, seconds = false) {
  const clinic = dateTimePreferences(prefs);
  const isWallTime = typeof value === 'string' && wallTime.test(value);
  const date = new Date(isWallTime ? '1970-01-01T' + value + 'Z' : value);
  if (!Number.isFinite(+date)) return '—';
  return new Intl.DateTimeFormat(clinic.locale, {
    hour: clinic.time_format === '24h' ? '2-digit' : 'numeric', minute: '2-digit',
    second: seconds ? '2-digit' : undefined, hourCycle: clinic.time_format === '24h' ? 'h23' : 'h12',
    timeZone: isWallTime ? 'UTC' : clinic.time_zone,
  }).format(date);
}

export function formatDateTime(value: DateTimeValue, prefs?: DateTimeSettings) {
  const local = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)$/.exec(value);
  if (local) {
    const date = formatDate(local[1], prefs), time = formatTime(local[2], prefs);
    return date === '—' || time === '—' ? '—' : date + ' ' + time;
  }
  const date = formatDate(value, prefs);
  return date === '—' || (typeof value === 'string' && calendarDate.test(value)) ? date : date + ' ' + formatTime(value, prefs);
}

export function formatRelativeTime(value: DateTimeValue, now: DateTimeValue = Date.now(), prefs?: DateTimeSettings) {
  const seconds = (+new Date(value) - +new Date(now)) / 1000;
  if (!Number.isFinite(seconds)) return '—';
  const { locale } = dateTimePreferences(prefs);
  const english = /^en(?:-|$)/i.test(locale);
  const magnitude = Math.abs(seconds);
  if (magnitude < 60) return english ? 'just now' : new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'second');
  const [unit, divisor, label] = magnitude >= 86400 ? ['day', 86400, 'd'] as const
    : magnitude >= 3600 ? ['hour', 3600, 'h'] as const : ['minute', 60, 'min'] as const;
  const amount = Math.floor(magnitude / divisor);
  return english ? seconds < 0 ? `${amount} ${label} ago` : `in ${amount} ${label}`
    : new Intl.RelativeTimeFormat(locale, { style: 'short' }).format(seconds < 0 ? -amount : amount, unit);
}
export const money = (minor: string | number, currency: string, locale = staffLocale?.locale ?? 'en-US') =>
  new Intl.NumberFormat(locale, { style: 'currency', currency }).format(Number(minor) / 100);
