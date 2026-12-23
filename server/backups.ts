import { ConflictException, Controller, Get, Post, ServiceUnavailableException } from '@nestjs/common';
import type { BackupRun, BackupStatus, RecoveryDrill } from '../shared/backups.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, databaseConfig, pool } from './db.js';

type OperationOptions = { connection: string; scope: string[]; actor: string };
const load = (name: 'backup' | 'recovery-drill') => import(new URL('../../scripts/' + name + '.mjs', import.meta.url).href);

export async function recoveryHoldActive() {
  const { rows: [row] } = await pool.query<{ active: boolean }>(
    'SELECT EXISTS(SELECT FROM ops.recovery_fence WHERE released_at IS NULL) AS active');
  return row.active;
}

@Controller('backups')
export class BackupsController {
  @Get('status')
  @RequirePermission('compliance.read')
  async status(@CurrentUser() user: AuthUser): Promise<BackupStatus> {
    const key = [user.tenant_id, user.location_id];
    const [backups, drills, counts, hold, { targets }] = await Promise.all([
      pool.query<BackupRun>(`SELECT * FROM ops.backup_run WHERE (tenant_id,location_id)=($1,$2) ORDER BY started_at DESC,id DESC LIMIT 10`, key),
      pool.query<RecoveryDrill>(`SELECT * FROM ops.recovery_drill WHERE (tenant_id,location_id)=($1,$2) ORDER BY started_at DESC,id DESC LIMIT 10`, key),
      pool.query<BackupStatus['counts']>(`SELECT
        (SELECT count(*)::int FROM clinical.visit WHERE (tenant_id,location_id)=($1,$2)) AS visits,
        (SELECT count(*)::int FROM clinical.note WHERE (tenant_id,location_id)=($1,$2)) AS notes,
        (SELECT count(*)::int FROM audit.event WHERE (tenant_id,location_id)=($1,$2)) AS audit_events,
        (SELECT count(*)::int FROM billing.invoice WHERE (tenant_id,location_id)=($1,$2)) AS invoices,
        (SELECT count(*)::int FROM billing.payment WHERE (tenant_id,location_id)=($1,$2)) AS payments,
        a.attachments,a.attachment_bytes FROM (
          SELECT count(*)::int AS attachments,COALESCE(sum(size_bytes),0)::text AS attachment_bytes
          FROM clinical.attachment WHERE (tenant_id,location_id)=($1,$2)
        ) a`, key),
      recoveryHoldActive(),
      load('backup') as Promise<{ targets: Pick<BackupStatus, 'rpo_target_seconds' | 'rto_target_seconds'> }>,
    ]);
    return {
      ...targets, latest_backup: backups.rows[0] ?? null, recent_backups: backups.rows, latest_drill: drills.rows[0] ?? null,
      recent_drills: drills.rows, counts: counts.rows[0], recovery_hold: hold,
    };
  }

  @Post('runs')
  @RequirePermission('compliance.manage')
  async backup(@CurrentUser() user: AuthUser) {
    const { runBackup } = await load('backup') as { runBackup: (options: OperationOptions) => Promise<BackupRun> };
    return this.perform(user, 'ops.backup.run', 'backup_run', runBackup);
  }

  @Post('drills')
  @RequirePermission('compliance.manage')
  async drill(@CurrentUser() user: AuthUser) {
    const { runDrill } = await load('recovery-drill') as { runDrill: (options: OperationOptions) => Promise<RecoveryDrill> };
    return this.perform(user, 'ops.recovery.drill', 'recovery_drill', runDrill);
  }

  private async perform<T extends BackupRun | RecoveryDrill>(user: AuthUser, action: string, subjectType: string,
    run: (options: OperationOptions) => Promise<T>) {
    let row: T;
    try {
      row = await run({ connection: databaseConfig.connectionString, scope: [user.tenant_id, user.location_id], actor: user.id });
    } catch (error) {
      if (error instanceof Error && 'busy' in error && error.busy === true) {
        throw new ConflictException('Another backup or recovery drill is running.');
      }
      throw new ServiceUnavailableException('Could not start the backup or recovery drill. Check the deployment configuration.');
    }
    await audit(pool, user.id, action, row.id, { subjectType, outcome: row.status === 'failed' ? 'failure' : 'success' });
    return row;
  }
}
