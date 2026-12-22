import pg from 'pg';
import type { PoolClient } from 'pg';

export const tenant = '00000000-0000-4000-8000-000000000001';
export const location = '00000000-0000-4000-8000-000000000002';
export const actor = '00000000-0000-4000-8000-000000000003';
export const scope = [tenant, location];
export const databaseConfig = {
  connectionString: process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic',
};
export const pool = new pg.Pool(databaseConfig);
pool.on('error', (error) => console.error('Idle database connection lost:', error.message));

export async function transaction<T>(operation: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await operation(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function audit(db: PoolClient, action: string, id: string) {
  await db.query('INSERT INTO audit.event (tenant_id, location_id, actor_id, action, subject_id) VALUES ($1,$2,$3,$4,$5)',
    [...scope, actor, action, id]);
}
