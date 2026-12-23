export const ROLES = [
  'admin',
  'manager',
  'veterinarian',
  'technician',
  'receptionist',
  'kennel',
  'accounting',
] as const;

export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'clients.read',
  'clients.write',
  'appointments.read',
  'appointments.book',
  'appointments.status',
  'schedules.read',
  'schedules.manage',
  'boarding.read',
  'boarding.manage',
  'clinical.read',
  'clinical.write',
  'clinical.sign',
  'clinical.templates.manage',
  'clinical.tasks',
  'clinical.export',
  'controlled.read',
  'controlled.record',
  'billing.read',
  'billing.write',
  'billing.override',
  'billing.refund',
  'billing.reconcile',
  'catalog.read',
  'catalog.manage',
  'estimate.read',
  'estimate.write',
  'estimate.decide',
  'charges.write',
  'staff.read',
  'staff.manage',
  'integrations.manage',
  'branding.manage',
  'reminders.manage',
  'audit.read',
  'audit.export',
  'compliance.read',
  'compliance.manage',
  'reports.financial',
  'reports.operational',
  'reports.clinical',
  'reports.export',
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export type PermissionGrant = { permission: Permission; effect: 'grant' | 'revoke'; reason?: string };

export const ROLE_META: Record<Role, { label: string; summary: string; permissions: readonly Permission[] }> = {
  admin: {
    label: 'Admin',
    summary: 'Full access to all clinical, operational, billing, staff, and branding features.',
    permissions: PERMISSIONS,
  },
  manager: {
    label: 'Practice Manager',
    summary: 'Clinic operations, scheduling, staff shifts, boarding, billing, non-admin staff, and branding.',
    permissions: [
      'clients.read',
      'clients.write',
      'appointments.read',
      'appointments.book',
      'appointments.status',
      'schedules.read',
      'schedules.manage',
      'boarding.read',
      'boarding.manage',
      'clinical.read',
      'clinical.tasks',
      'clinical.export',
      'controlled.read',
      'billing.read',
      'billing.write',
      'billing.override',
      'billing.refund',
      'billing.reconcile',
      'catalog.read',
      'catalog.manage',
      'estimate.read',
      'estimate.write',
      'estimate.decide',
      'charges.write',
      'staff.read',
      'staff.manage',
      'branding.manage',
      'compliance.read',
      'compliance.manage',
      'reports.financial',
      'reports.operational',
      'reports.clinical',
      'reports.export',
    ],
  },
  veterinarian: {
    label: 'Veterinarian (DVM)',
    summary: 'Patient care, SOAP charting, signing medical records, scheduling, viewing shifts/boarding, and receipts.',
    permissions: [
      'clients.read',
      'clients.write',
      'appointments.read',
      'appointments.book',
      'appointments.status',
      'schedules.read',
      'boarding.read',
      'clinical.read',
      'clinical.write',
      'clinical.sign',
      'clinical.tasks',
      'clinical.export',
      'controlled.read',
      'controlled.record',
      'billing.read',
      'catalog.read',
      'estimate.read',
      'estimate.write',
      'estimate.decide',
      'charges.write',
      'reports.clinical',
      'reports.export',
    ],
  },
  technician: {
    label: 'Veterinary Technician',
    summary: 'Triage, vitals, drafting SOAP notes (cannot sign), status board, viewing shifts/boarding, and client/pet records.',
    permissions: [
      'clients.read',
      'clients.write',
      'appointments.read',
      'appointments.status',
      'schedules.read',
      'boarding.read',
      'clinical.read',
      'clinical.write',
      'clinical.tasks',
      'controlled.read',
      'controlled.record',
      'catalog.read',
      'estimate.read',
      'estimate.write',
      'charges.write',
    ],
  },
  receptionist: {
    label: 'Receptionist / CSR',
    summary: 'Front desk: clients & pets, booking, boarding reservations, check-in/out, status updates, and checkout.',
    permissions: [
      'clients.read',
      'clients.write',
      'appointments.read',
      'appointments.book',
      'appointments.status',
      'schedules.read',
      'boarding.read',
      'boarding.manage',
      'clinical.tasks',
      'billing.read',
      'billing.write',
      'catalog.read',
      'estimate.read',
      'estimate.write',
      'estimate.decide',
      'charges.write',
    ],
  },
  kennel: {
    label: 'Kennel / Boarding Staff',
    summary: 'Boarding reservations, kennel blocks, feeding/medication care logs, pet lookup, and status board updates.',
    permissions: [
      'clients.read',
      'appointments.read',
      'appointments.status',
      'schedules.read',
      'boarding.read',
      'boarding.manage',
    ],
  },
  accounting: {
    label: 'Accounting / Read-Only',
    summary: 'Read-only access to client contacts, billing, the price catalog, and estimates.',
    permissions: ['clients.read', 'billing.read', 'catalog.read', 'estimate.read', 'reports.financial', 'reports.export'],
  },
};

export const PERMISSION_GROUPS: { group: string; items: { key: Permission; label: string }[] }[] = [
  {
    group: 'Clients & Pets',
    items: [
      { key: 'clients.read', label: 'View clients & pets' },
      { key: 'clients.write', label: 'Create & edit clients/pets' },
    ],
  },
  {
    group: 'Scheduling & Board',
    items: [
      { key: 'appointments.read', label: 'View schedule & status board' },
      { key: 'appointments.book', label: 'Book & reschedule appointments' },
      { key: 'appointments.status', label: 'Update visit status' },
      { key: 'schedules.read', label: 'View doctor & technician shifts' },
      { key: 'schedules.manage', label: 'Manage staff shifts & kennels' },
    ],
  },
  {
    group: 'Boarding & Kennels',
    items: [
      { key: 'boarding.read', label: 'View boarding calendar & stays' },
      { key: 'boarding.manage', label: 'Manage boarding stays, blocks & care logs' },
    ],
  },
  {
    group: 'Clinical Records',
    items: [
      { key: 'clinical.read', label: 'View visit & SOAP notes' },
      { key: 'clinical.write', label: 'Draft SOAP notes & weight' },
      { key: 'clinical.sign', label: 'Sign & lock SOAP notes' },
      { key: 'clinical.templates.manage', label: 'Manage clinical templates' },
      { key: 'clinical.tasks', label: 'Assign and complete staff tasks' },
      { key: 'clinical.export', label: 'Export clinical records for sharing' },
      { key: 'controlled.read', label: 'View controlled drug logs' },
      { key: 'controlled.record', label: 'Record and witness controlled drug activity' },
    ],
  },
  {
    group: 'Billing & Checkout',
    items: [
      { key: 'billing.read', label: 'View checkout & receipts' },
      { key: 'billing.write', label: 'Create invoices & record payments' },
      { key: 'billing.override', label: 'Override prices & add custom charges' },
      { key: 'billing.refund', label: 'Refund, void & issue credit notes' },
      { key: 'billing.reconcile', label: 'Reconcile payments' },
      { key: 'catalog.read', label: 'View catalog & fees' },
      { key: 'catalog.manage', label: 'Manage catalog & fee schedules' },
      { key: 'estimate.read', label: 'View estimates' },
      { key: 'estimate.write', label: 'Draft & revise estimates' },
      { key: 'estimate.decide', label: 'Record client decisions' },
      { key: 'charges.write', label: 'Record & correct draft charges' },
    ],
  },
  {
    group: 'Reporting',
    items: [
      { key: 'reports.financial', label: 'View financial reports' },
      { key: 'reports.operational', label: 'View operational reports' },
      { key: 'reports.clinical', label: 'View clinical reports' },
      { key: 'reports.export', label: 'Export or schedule accessible reports' },
    ],
  },
  {
    group: 'Administration',
    items: [
      { key: 'staff.read', label: 'View staff & roles' },
      { key: 'staff.manage', label: 'Manage staff accounts' },
      { key: 'integrations.manage', label: 'Manage API keys & webhooks' },
      { key: 'branding.manage', label: 'Customize logo & theme' },
      { key: 'reminders.manage', label: 'Configure appointment reminders' },
      { key: 'audit.read', label: 'Review audit log' },
      { key: 'audit.export', label: 'Export audit log' },
      { key: 'compliance.read', label: 'View compliance records' },
      { key: 'compliance.manage', label: 'Manage compliance and privacy requests' },
    ],
  },
];

export function resolvePermissions(role: Role, grants: readonly PermissionGrant[] = []): Permission[] {
  if (role === 'admin') return [...PERMISSIONS];
  const permissions = new Set(ROLE_META[role].permissions);
  for (const { permission, effect } of grants) {
    if (effect === 'grant') permissions.add(permission);
    else permissions.delete(permission);
  }
  return PERMISSIONS.filter(permission => permissions.has(permission));
}

export const patientRegistryPermissions = [
  'appointments.book', 'appointments.read', 'clinical.read', 'boarding.read', 'clients.write',
] as const satisfies readonly Permission[];

export function canManageStaffRole(actor: { role: Role; permissions: readonly Permission[] }, role: Role,
  grants?: readonly PermissionGrant[]) {
  return actor.role === 'admin' || (role !== 'admin' &&
    resolvePermissions(role, grants).every(permission => actor.permissions.includes(permission)));
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return role === 'admin' || ROLE_META[role].permissions.includes(permission);
}
