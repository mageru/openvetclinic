import { randomBytes, scryptSync } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const database = new URL('../database/', import.meta.url);

async function migrateAndSeed(client, { seed, seedIfEmpty, resetAdmin }) {
  await client.query('CREATE TABLE IF NOT EXISTS public.schema_migration (name text PRIMARY KEY)');
  for (const name of (await readdir(database)).filter((name) => /^\d+.*\.sql$/.test(name)).sort()) {
    const { rowCount } = await client.query('SELECT name FROM public.schema_migration WHERE name=$1', [name]);
    if (rowCount) continue;
    await client.query(await readFile(new URL(name, database), 'utf8'));
    await client.query('INSERT INTO public.schema_migration VALUES ($1)', [name]);
    console.log('Applied', name);
  }
  const { rows: [existingAdmin] } = await client.query(
    "SELECT 1 FROM identity.staff WHERE role='admin' AND active=true AND password_hash <> '' LIMIT 1",
  );
  const hadActiveAdmin = Boolean(existingAdmin);
  if (seed || (seedIfEmpty && !(await client.query('SELECT 1 FROM identity.tenant LIMIT 1')).rowCount)) {
    await client.query(await readFile(new URL('demo.sql', database), 'utf8'));
    console.log('Demo clinic seeded');
  }
  const adminEmail = process.env.OVC_ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.OVC_ADMIN_PASSWORD;
  if (adminEmail && adminPassword) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail) || adminEmail.length > 254) {
      throw new Error('OVC_ADMIN_EMAIL must be a valid email address (max 254 characters).');
    }
    if (adminPassword.length < 8 || adminPassword.length > 200) {
      throw new Error('OVC_ADMIN_PASSWORD must be between 8 and 200 characters.');
    }
    const adminName = (process.env.OVC_ADMIN_NAME?.trim() || 'Clinic Admin').slice(0, 100);
    const { rows: [loc] } = await client.query(
      'SELECT tenant_id, id AS location_id FROM identity.location ORDER BY id LIMIT 1',
    );
    if (loc && (!hadActiveAdmin || resetAdmin)) {
      const salt = randomBytes(16).toString('hex');
      const passwordHash = `scrypt$${salt}$${scryptSync(adminPassword, salt, 64).toString('hex')}`;
      const { rows: [updated] } = await client.query(`
        UPDATE identity.staff
        SET name = $3, role = 'admin', active = true, password_hash = $4
        WHERE tenant_id = $1 AND location_id = $2 AND lower(email) = $5
        RETURNING id
      `, [loc.tenant_id, loc.location_id, adminName, passwordHash, adminEmail]);
      if (updated) {
        await client.query(
          'UPDATE identity.session SET revoked_at = now() WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND revoked_at IS NULL',
          [loc.tenant_id, loc.location_id, updated.id],
        );
        await client.query(
          'UPDATE identity.staff_token SET used_at=now() WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND used_at IS NULL',
          [loc.tenant_id, loc.location_id, updated.id],
        );
      } else {
        await client.query(`
          INSERT INTO identity.staff (tenant_id, location_id, name, email, role, password_hash, active)
          VALUES ($1, $2, $3, $4, 'admin', $5, true)
        `, [loc.tenant_id, loc.location_id, adminName, adminEmail, passwordHash]);
      }
      console.log('Provisioned admin account:', adminEmail);
    }
  }
}

export async function runDatabase({ beforeMigrate, ...options } = {}) {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic',
  });
  try {
    await client.connect();
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(3268501)');
      if (beforeMigrate) await beforeMigrate(client);
      await migrateAndSeed(client, options);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runDatabase({
    seed: process.argv.includes('--seed'),
    seedIfEmpty: process.argv.includes('--seed-if-empty'),
    resetAdmin: process.argv.includes('--reset-admin'),
  });
}
