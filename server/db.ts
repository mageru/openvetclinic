import pg from 'pg';
import type { PoolClient } from 'pg';

export const tenant = '00000000-0000-4000-8000-000000000001';
export const location = '00000000-0000-4000-8000-000000000002';
export const scope = [tenant, location];
export const databaseConfig = {
  connectionString: process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic',
};
export const pool = new pg.Pool(databaseConfig);
pool.on('error', (error) => console.error('Idle database connection lost:', error.message));

export async function transaction<T>(operation: (db: PoolClient) => Promise<T>, connection?: PoolClient) {
  const db = connection ?? await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await operation(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    if (!connection) db.release();
  }
}

export async function audit(db: PoolClient | pg.Pool, actorId: string | null, action: string, subjectId: string, details: {
  outcome?: 'success' | 'denied' | 'failure'; subjectType?: string; reason?: string; metadata?: Record<string, unknown>;
  actor?: { name: string; email: string; role: string };
} = {}) {
  const { rows: [{ id }] } = await db.query<{ id: string }>(`INSERT INTO audit.event
    (tenant_id, location_id, actor_id, action, subject_id, outcome, subject_type, reason, metadata,
      actor_name, actor_email, actor_role)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,
      COALESCE($10,s.name),COALESCE($11,s.email),COALESCE($12,s.role)
    FROM (VALUES (1)) AS event_row(n)
    LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=($1,$2,$3)
    RETURNING id`,
  [...scope, actorId, action, subjectId, details.outcome ?? 'success',
    details.subjectType ?? null, details.reason ?? null, details.metadata ?? {},
    actorId ? details.actor?.name ?? null : null, actorId ? details.actor?.email ?? null : null,
    actorId ? details.actor?.role ?? null : null]);
  return id;
}
