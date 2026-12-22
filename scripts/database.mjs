import { randomBytes, scryptSync } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const database = new URL('../database/', import.meta.url);
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic',
});
await client.connect();
try {
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(3268501)');
  await client.query('CREATE TABLE IF NOT EXISTS public.schema_migration (name text PRIMARY KEY)');
  for (const name of (await readdir(database)).filter((name) => /^\d+.*\.sql$/.test(name)).sort()) {
    const { rowCount } = await client.query('SELECT name FROM public.schema_migration WHERE name=$1', [name]);
    if (rowCount) continue;
    await client.query(await readFile(new URL(name, database), 'utf8'));
    await client.query('INSERT INTO public.schema_migration VALUES ($1)', [name]);
    console.log('Applied', name);
  }
  if (process.argv.includes('--seed')) {
    await client.query(await readFile(new URL('demo.sql', database), 'utf8'));
    console.log('Demo clinic seeded');
  }
  const adminEmail = process.env.OVC_ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.OVC_ADMIN_PASSWORD;
  if (adminEmail && adminPassword) {
    if (adminPassword.length < 8) {
      throw new Error('OVC_ADMIN_PASSWORD must be at least 8 characters.');
    }
    const adminName = process.env.OVC_ADMIN_NAME?.trim() || 'Clinic Admin';
    const salt = randomBytes(16).toString('hex');
    const passwordHash = `scrypt$${salt}$${scryptSync(adminPassword, salt, 64).toString('hex')}`;
    const { rows: [loc] } = await client.query(
      'SELECT tenant_id, id AS location_id FROM identity.location ORDER BY id LIMIT 1',
    );
    if (loc) {
      const { rowCount } = await client.query(`
        UPDATE identity.staff
        SET name = $3, role = 'admin', active = true, password_hash = $4
        WHERE tenant_id = $1 AND location_id = $2 AND lower(email) = $5
      `, [loc.tenant_id, loc.location_id, adminName, passwordHash, adminEmail]);
      if (!rowCount) {
        await client.query(`
          INSERT INTO identity.staff (tenant_id, location_id, name, email, role, password_hash, active)
          VALUES ($1, $2, $3, $4, 'admin', $5, true)
        `, [loc.tenant_id, loc.location_id, adminName, adminEmail, passwordHash]);
      }
      console.log('Provisioned admin account:', adminEmail);
    }
  }
  await client.query('COMMIT');
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
