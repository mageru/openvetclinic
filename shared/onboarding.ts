import type { Permission, Role } from './rbac.js';

export interface TourStep {
  page: string;
  title: string;
  instruction: string;
  tip: string;
  fallbackPage?: string;
}
export interface RoleTour {
  id: string;
  role: Role;
  title: string;
  minutes: number;
  steps: readonly TourStep[];
}
export interface TourUpdate {
  status: 'in_progress' | 'completed' | 'dismissed';
  current_step_index: number;
  completed_steps: number[];
}
export interface TourProgress extends TourUpdate {
  tour_id: string;
  started_at: string;
  completed_at: string | null;
  updated_at: string;
}
interface PageHelp {
  title: string;
  summary: string;
  actions: readonly string[];
  recommendedTour: string;
}
export interface TourCatalog {
  tours: readonly RoleTour[];
  progress: TourProgress[];
  contextual_help: Record<string, PageHelp>;
}
export interface TeamOnboarding {
  summary: { staff_count: number; completed_count: number; in_progress_count: number; dismissed_count: number; not_started_count: number };
  staff: { id: string; name: string; role: Role; active: boolean; progress: TourProgress[] }[];
}

const step = (page: string, title: string, instruction: string, tip: string, fallbackPage?: string): TourStep =>
  ({ page, title, instruction, tip, fallbackPage });

const pagePermissions: Readonly<Record<string, readonly Permission[]>> = {
  schedule: ['appointments.book'],
  board: ['appointments.read'],
  clients: ['clients.read'],
  checkout: ['billing.write'],
  visit: ['clinical.read'],
  labs: ['clinical.read'],
  tasks: ['clinical.tasks'],
  team: ['staff.read'],
  compliance: ['compliance.read'],
  audit: ['audit.read'],
  backups: ['compliance.read'],
  boarding: ['boarding.read'],
  reports: ['billing.read', 'reports.financial'],
  catalog: ['catalog.read'],
};

export function canAccessTour(tour: RoleTour, permissions: readonly Permission[]) {
  const canAccess = (page: string) => page === 'overview' || pagePermissions[page]?.some(permission => permissions.includes(permission));
  return tour.steps.every(({ page, fallbackPage }) => canAccess(page) && (!fallbackPage || canAccess(fallbackPage)));
}

export const ROLE_TOURS: readonly RoleTour[] = [
  { id: 'receptionist-front-desk', role: 'receptionist', title: 'Front desk: check-in to checkout', minutes: 25, steps: [
    step('overview', 'Orient yourself', 'Review today’s appointments and patient statuses. Pick a fictional patient for this walkthrough.', 'Use a training clinic. Do not change real appointments or record a real payment for practice.'),
    step('schedule', 'Find or book the visit', 'Find the patient’s appointment or choose Book appointment. Select the patient, visit type, clinician and available time, then save.', 'Check the owner and patient names before saving. If you need a new record, add it in Clients & pets first.'),
    step('board', 'Check in the patient', 'Find the appointment on the Status board and choose Check in when the patient arrives. Confirm any early check-in prompt.', 'If you do not see the appointment, check the date on Schedule and verify that it is booked or confirmed.'),
    step('clients', 'Verify client and patient details', 'Search Clients & pets for the owner or patient. Verify contact details, the correct pet and any patient alerts.', 'Keep contact details private and confirm changes with the owner.'),
    step('checkout', 'Review, collect payment, and check out', 'On the Status board, find the same appointment and select Checkout when it is ready. Review charges and invoice totals, record the training payment, and complete checkout. Verify the receipt and the Checked out status.', 'If the visit is not ready, coordinate with the clinical team rather than skipping its workflow. Record external payments only after confirming they cleared.', 'board'),
  ] },
  { id: 'veterinarian-clinical-workflow', role: 'veterinarian', title: 'Veterinarian: visit to signed chart', minutes: 15, steps: [
    step('board', 'Find the next patient', 'Open the Status board and identify the next patient who is ready for care.', 'Check patient alerts and confirm the correct pet before opening a visit.'),
    step('visit', 'Document and sign the visit', 'Select Visit notes. Review prior context, complete the SOAP note, and use Sign when the record is ready.', 'Confirm the assessment and treatment plan before signing; use an amendment for corrections.', 'board'),
    step('labs', 'Review laboratory results', 'Open Lab results to review pending or completed work and act on results needing follow-up.', 'Verify patient and specimen details before acting.'),
  ] },
  { id: 'technician-triage', role: 'technician', title: 'Technician: triage and handoff', minutes: 15, steps: [
    step('board', 'Find patients awaiting triage', 'Use patient status and wait times to identify who needs triage.', 'Confirm the owner and patient before documenting.'),
    step('visit', 'Record vitals and observations', 'Open Visit notes from the board. Enter the patient’s vitals and observations and save your draft.', 'Flag abnormal readings for the veterinarian; only authorized staff can sign the SOAP note.', 'board'),
    step('tasks', 'Hand off work', 'Open Staff tasks and review assignments, due dates and completed items.', 'Update the task after handoff so the team can track it.'),
  ] },
  { id: 'manager-clinic-operations', role: 'manager', title: 'Manager: daily clinic operations', minutes: 15, steps: [
    step('overview', 'Review today’s workload', 'Check the day’s appointment and status summaries for pressure points.', 'Compare this view with the team’s roster and availability.'),
    step('team', 'Review staff access', 'Open Team & roles and review staff assignments and permissions.', 'Use Help & Tour here to check team onboarding progress.'),
    step('compliance', 'Review compliance readiness', 'Review the checklist and follow up on open items under Compliance & Privacy.', 'Record who verified an item and where the supporting evidence is kept.'),
  ] },
  { id: 'admin-practice-administration', role: 'admin', title: 'Admin: practice administration', minutes: 15, steps: [
    step('team', 'Check access', 'Review staff roles and individual permission grants in Team & roles.', 'Grant only the permissions needed for the job.'),
    step('audit', 'Inspect audit activity', 'Filter the Audit log by action or outcome to find a recent administrative change.', 'Review who acted, what changed, and the outcome.'),
    step('backups', 'Review recovery readiness', 'Open Backups & Recovery to check the latest backup, recovery timing, and integrity checks.', 'Run drills only against authorized environments and reconcile external delivery and payments before reopening a restored clinic.'),
  ] },
  { id: 'kennel-boarding-care', role: 'kennel', title: 'Kennel: boarding and daily care', minutes: 12, steps: [
    step('boarding', 'Find the reservation', 'Choose the relevant boarding date and locate the pet’s reservation and kennel assignment.', 'Check dates and species restrictions before changing an assignment.'),
    step('boarding', 'Review and document care', 'Open the reservation and review feeding, medication, belongings and care logs.', 'Use the reservation’s care instructions rather than relying on memory.'),
    step('clients', 'Confirm the pet and owner', 'Look up the pet and owner contact information in Clients & pets.', 'Use the documented emergency contact for boarding issues.'),
  ] },
  { id: 'accounting-financial-review', role: 'accounting', title: 'Accounting: financial review', minutes: 12, steps: [
    step('reports', 'Review receivables', 'Open Reports and review balances and aging to identify accounts that need follow-up.', 'Use the clinic’s approved reconciliation process; this tour does not post payments.'),
    step('catalog', 'Check the price catalog', 'Look up a service or product and confirm its current price.', 'Verify historical charges against their original invoices, not current catalog prices.'),
    step('clients', 'Verify billing contacts', 'Find the account holder in Clients & pets and verify the appropriate billing contact.', 'Confirm the intended recipient before sharing a statement.'),
  ] },
];

const help = (title: string, summary: string, actions: string[], recommendedTour: string): PageHelp =>
  ({ title, summary, actions, recommendedTour });

export const CONTEXTUAL_HELP: Record<string, PageHelp> = {
  overview: help('Clinic overview', 'Orient yourself before starting the day.', ['Review today’s workload', 'Open Schedule or Status board to act'], 'receptionist-front-desk'),
  schedule: help('Schedule', 'Find availability and manage appointments.', ['Choose a date', 'Book or review an appointment'], 'receptionist-front-desk'),
  board: help('Status board', 'Track patients from arrival to checkout.', ['Check in arriving patients', 'Open visit notes or checkout when available'], 'receptionist-front-desk'),
  clients: help('Clients & pets', 'Find owner and patient records.', ['Search by name or contact details', 'Confirm the correct pet and review alerts'], 'receptionist-front-desk'),
  chart: help('Patient chart', 'Review longitudinal clinical history.', ['Verify the patient', 'Review notes and attachments'], 'veterinarian-clinical-workflow'),
  visit: help('Visit notes', 'Document clinical care and handoff.', ['Review alerts and history', 'Save draft notes or sign if authorized'], 'veterinarian-clinical-workflow'),
  checkout: help('Checkout', 'Review invoices and complete the visit.', ['Verify charges and invoice totals', 'Record payment and confirm checkout'], 'receptionist-front-desk'),
  tasks: help('Staff tasks', 'Track clinical work and assignments.', ['Review assigned tasks', 'Update the task after handoff'], 'technician-triage'),
  labs: help('Lab results', 'Review and follow up on lab work.', ['Check pending work', 'Verify patient and specimen details'], 'veterinarian-clinical-workflow'),
  boarding: help('Boarding', 'Manage reservations and boarding care.', ['Review kennel assignments', 'Check and record care instructions'], 'kennel-boarding-care'),
  reports: help('Reports', 'Review the reports available to your role.', ['Choose a report', 'Confirm the period and filters'], 'accounting-financial-review'),
  catalog: help('Price catalog', 'Review services and products.', ['Search items', 'Verify prices and effective dates'], 'accounting-financial-review'),
  compliance: help('Compliance & Privacy', 'Review policy, legal holds and privacy incidents.', ['Check readiness evidence', 'Review open issues'], 'manager-clinic-operations'),
  team: help('Team & roles', 'Review clinic access and staff onboarding.', ['Review staff roles', 'Check onboarding completion'], 'admin-practice-administration'),
  audit: help('Audit log', 'Review recorded actions and outcomes.', ['Filter by outcome or action', 'Review the evidence for a change'], 'admin-practice-administration'),
  backups: help('Backups & Recovery', 'Review backup and drill evidence before reopening a restored clinic.', ['Check RPO and RTO', 'Review each integrity result'], 'admin-practice-administration'),
};
