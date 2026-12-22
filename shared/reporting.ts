import type { Permission } from './rbac.js';

export const reportKinds = ['daily', 'financial', 'operational', 'clinical'] as const;
export type ReportKind = (typeof reportKinds)[number];
export const reportTitles: Record<ReportKind, string> = {
  daily: 'Daily clinic dashboard',
  financial: 'Financial report',
  operational: 'Operational report',
  clinical: 'Clinical & compliance report',
};
export const reportPermissions = {
  financial: 'reports.financial',
  operational: 'reports.operational',
  clinical: 'reports.clinical',
} as const;

export function canViewReport(permissions: readonly Permission[], kind: ReportKind) {
  return kind === 'daily' ? permissions.includes('appointments.read') || permissions.includes('reports.financial')
    : permissions.includes(reportPermissions[kind]);
}

export type ReportValue = string | number | null;
export type ReportColumn = { key: string; label: string; format?: 'money' | 'percent' | 'decimal' | 'date' };
export type ReportRow = Record<string, ReportValue>;
export type ReportSection = {
  title: string;
  description?: string;
  columns: ReportColumn[];
  rows: ReportRow[];
  email?: false;
};
export type Report = {
  kind: ReportKind;
  from: string;
  to: string;
  today: string;
  currency: string;
  time_zone: string;
  sections: ReportSection[];
};

export type ReportSchedule = {
  kind: ReportKind;
  send_at: string;
  next_on: string;
  last_status: 'sending' | 'sent' | 'failed' | 'skipped' | null;
};
