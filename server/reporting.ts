import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { canViewReport, reportKinds, reportPermissions, reportTitles } from '../shared/reporting.js';
import type { Report, ReportColumn, ReportKind, ReportValue } from '../shared/reporting.js';
import type { Permission } from '../shared/rbac.js';
import { auditPermissionDenied } from './auth.js';
import type { AuthedRequest, AuthUser } from './auth.js';
import { clinicalMetrics, dailyMetrics, financialMetrics, operationalMetrics } from './report-metrics.js';
import { date, parse } from './validation.js';

export const reportKind = z.enum(reportKinds);
const reportDate = date.refine(value => value >= '0001-01-01', 'Enter a valid calendar date.');
const reportRange = z.object({ from: reportDate.optional(), to: reportDate.optional() });
type ReportRange = z.infer<typeof reportRange>;

export async function requireReport(user: AuthUser, kind: ReportKind, req: AuthedRequest, exporting: boolean) {
  const required: Permission | readonly Permission[] | undefined = !canViewReport(user.permissions, kind)
    ? kind === 'daily' ? ['appointments.read', 'reports.financial'] : reportPermissions[kind]
    : exporting && !user.permissions.includes('reports.export') ? 'reports.export' : undefined;
  if (required) {
    await auditPermissionDenied(user, required, req.method, req.path);
    throw new ForbiddenException('You do not have permission to perform this action.');
  }
}

export function parseReportRange(raw: unknown): ReportRange {
  return parse(reportRange, raw);
}

export async function resolveReportRange(db: PoolClient, scope: string[], range: ReportRange) {
  const { rows: [clinic] } = await db.query<Pick<Report, 'currency' | 'time_zone' | 'today'>>(`
    SELECT currency,time_zone,(now() AT TIME ZONE time_zone)::date::text AS today
    FROM identity.location WHERE (tenant_id,id)=($1,$2)`, scope);
  const from = range.from ?? range.to ?? clinic.today;
  const to = range.to ?? range.from ?? clinic.today;
  if (from > to || Date.parse(to) - Date.parse(from) > 365 * 86400000) {
    throw new BadRequestException('Choose a date range of up to 366 days, with the start on or before the end.');
  }
  return { ...clinic, from, to };
}

export async function buildReport(db: PoolClient, scope: string[], user: Pick<AuthUser, 'permissions'>,
  kind: ReportKind, range: ReportRange): Promise<Report> {
  const ctx = await resolveReportRange(db, scope, range);
  if (kind === 'daily' && ctx.from !== ctx.to) throw new BadRequestException('Choose a single day for the daily dashboard.');
  const sections = kind === 'daily' ? await dailyMetrics(db, scope, ctx, {
    appointments: user.permissions.includes('appointments.read'), revenue: user.permissions.includes('reports.financial'),
    tasks: user.permissions.includes('clinical.tasks'),
  }) : await ({ financial: financialMetrics, operational: operationalMetrics, clinical: clinicalMetrics })[kind](db, scope, ctx);
  return { ...ctx, kind, sections };
}

export function csvCell(value: ReportValue, numeric = false) {
  const text = String(value ?? '');
  const safe = !numeric && (/^[\s\uFEFF]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(text)) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function majorUnits(minor: ReportValue): string | null {
  if (minor === null) return null;
  const amount = BigInt(minor);
  const digits = (amount < 0n ? -amount : amount).toString().padStart(3, '0');
  return (amount < 0n ? '-' : '') + digits.slice(0, -2) + '.' + digits.slice(-2);
}

export function reportCsv(report: Report, email = false) {
  const lines = ['Report,From,To,Section,Row,Metric,Value,Unit'];
  for (const section of report.sections) {
    if (email && section.email === false) continue;
    const prefix = [reportTitles[report.kind], report.from, report.to, section.title].map(value => csvCell(value));
    if (!section.rows.length) {
      lines.push([...prefix, '""', '""', '""', '""'].join(','));
      continue;
    }
    section.rows.forEach((row, index) => {
      const title = row.metric ?? row.label ?? row.method ?? row.provider ?? row.patient ?? index + 1;
      const isLabel = (column: ReportColumn) => ['metric', 'label', 'method', 'provider', 'patient'].includes(column.key);
      for (const column of section.columns.filter(column => !isLabel(column))) {
        const value = row[column.key] ?? null;
        const numeric = column.format === 'money' || typeof value === 'number';
        const unit = column.format === 'money' ? report.currency : column.format === 'percent' ? '%' : '';
        lines.push([...prefix, csvCell(title), csvCell(row.metric ?? column.label),
          csvCell(column.format === 'money' ? majorUnits(value) : value, numeric), csvCell(unit)].join(','));
      }
    });
  }
  return lines.join('\r\n') + '\r\n';
}

export const reportFilename = (report: Report) =>
  `${report.kind}-report-${report.from}${report.to === report.from ? '' : '-to-' + report.to}.csv`;
