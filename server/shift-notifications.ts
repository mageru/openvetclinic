import type { PoolClient } from 'pg';
import { scope } from './db.js';

export async function notifyShift(
  db: PoolClient, actorId: string, staffId: string, shiftId: string | null, shiftDate: string,
  kind: string, title: string, body: string,
) {
  await db.query(`INSERT INTO scheduling.shift_notification
    (tenant_id, location_id, created_by, staff_id, shift_id, shift_date, kind, title, body)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...scope, actorId, staffId, shiftId, shiftDate, kind, title, body]);
}
