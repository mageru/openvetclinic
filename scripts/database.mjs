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
  await client.query('COMMIT');
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
