import type { PoolClient } from 'pg';
import { canViewReport, reportTitles, type ReportKind } from '../shared/reporting.js';
import { resolvePermissions, type Role } from '../shared/rbac.js';
import { loadPermissionGrants } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { buildReport, reportCsv, reportFilename } from './reporting.js';

export type ReportEmail = (message: {
  to: string; clinic: string; subject: string; text: string; filename: string; csv: string;
}) => Promise<void>;

type Job = { staff_id: string; kind: ReportKind; attempted_on: string; previous_day: string };

async function finish(db: PoolClient, job: Job, status: 'sent' | 'failed' | 'skipped') {
  const { rowCount } = await db.query(`UPDATE reporting.subscription SET last_status=$6
    WHERE (tenant_id,location_id,staff_id,kind,last_attempt_on)=($1,$2,$3,$4,$5) AND last_status='sending'`,
  [...scope, job.staff_id, job.kind, job.attempted_on, status]);
  if (rowCount) await audit(db, job.staff_id, 'report.email_' + status, scope[1], {
    subjectType: 'report', outcome: status === 'sent' ? 'success' : status === 'failed' ? 'failure' : 'denied',
    metadata: { kind: job.kind, date: job.kind === 'daily' ? job.attempted_on : job.previous_day },
  });
}

export async function deliverNextReport(send: ReportEmail): Promise<boolean> {
  const job = await transaction(async db => {
    const { rows: interrupted } = await db.query<Job>(`SELECT staff_id,kind,last_attempt_on::text AS attempted_on,
        (last_attempt_on - 1)::text AS previous_day
      FROM reporting.subscription WHERE (tenant_id,location_id)=($1,$2)
        AND last_status='sending' AND claimed_at < clock_timestamp() - interval '2 minutes' FOR UPDATE SKIP LOCKED`, scope);
    for (const row of interrupted) await finish(db, row, 'failed');
    const { rows: [due] } = await db.query<Job>(`
      WITH due AS (
        SELECT s.staff_id,s.kind,d.today
        FROM reporting.subscription s JOIN identity.location l ON (l.tenant_id,l.id)=(s.tenant_id,s.location_id)
        CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE l.time_zone)::date AS today) d
        WHERE (s.tenant_id,s.location_id)=($1,$2) AND s.next_on<=d.today
          AND (s.last_status IS DISTINCT FROM 'sending')
          AND (d.today+s.send_at) AT TIME ZONE l.time_zone <= now()
        ORDER BY s.next_on,s.send_at,s.staff_id,s.kind LIMIT 1 FOR UPDATE OF s SKIP LOCKED
      )
      UPDATE reporting.subscription s SET next_on=due.today+1,last_attempt_on=due.today,
        last_status='sending',claimed_at=clock_timestamp()
      FROM due WHERE (s.tenant_id,s.location_id,s.staff_id,s.kind)=($1,$2,due.staff_id,due.kind)
      RETURNING s.staff_id,s.kind,due.today::text AS attempted_on,(due.today-1)::text AS previous_day`, scope);
    return due;
  });
  if (!job) return false;

  try {
    await transaction(async db => {
      const { rows: [staff] } = await db.query<{ role: Role; email: string; active: boolean; clinic: string }>(`
        SELECT s.role,s.email,s.active,t.name AS clinic
        FROM identity.staff s JOIN identity.tenant t ON t.id=s.tenant_id
        WHERE (s.tenant_id,s.location_id,s.id)=($1,$2,$3) FOR SHARE OF s`, [...scope, job.staff_id]);
      const { rowCount } = await db.query(`SELECT 1 FROM reporting.subscription
        WHERE (tenant_id,location_id,staff_id,kind,last_attempt_on)=($1,$2,$3,$4,$5) AND last_status='sending'
        FOR UPDATE`, [...scope, job.staff_id, job.kind, job.attempted_on]);
      if (!rowCount) return;
      const permissions = resolvePermissions(staff.role, await loadPermissionGrants(db, job.staff_id));
      if (!staff.active || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(staff.email) ||
          !permissions.includes('reports.export') || !canViewReport(permissions, job.kind)) {
        await finish(db, job, 'skipped');
        return;
      }
      const report = await buildReport(db, scope, { permissions }, job.kind, {
        from: job.kind === 'daily' ? job.attempted_on : job.previous_day,
      });
      await send({ to: staff.email, clinic: staff.clinic, subject: `${reportTitles[job.kind]} — ${report.from}`,
        text: 'Your scheduled report is attached. Sign in to the clinic workspace for current data and patient-level details.',
        filename: reportFilename(report), csv: reportCsv(report, true) });
      await finish(db, job, 'sent');
    });
  } catch {
    await transaction(db => finish(db, job, 'failed'));
  }
  return true;
}
