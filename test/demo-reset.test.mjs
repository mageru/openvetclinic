import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { defaultDatabaseUrl } from '../scripts/backup.mjs';

function run(script, env, ...args) {
  const result = spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], {
    env, encoding: 'utf8', timeout: 15000,
  });
  if (result.error) throw result.error;
  return result;
}

test('demo reset requires the exact opt-in before connecting to PostgreSQL', () => {
  const env = { ...process.env, DATABASE_URL: 'postgres://127.0.0.1:1/unused' };
  delete env.ALLOW_DEMO_RESET;
  for (const guard of [env, { ...env, ALLOW_DEMO_RESET: 'TRUE' }]) {
    const result = run('reset-demo', guard);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing to reset demo data: set ALLOW_DEMO_RESET=true/);
  }
});

test('demo startup seeds once and nightly reset atomically rebuilds the application', { timeout: 60000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? defaultDatabaseUrl);
  const admin = new pg.Client({ connectionString: url.href });
  const name = 'ovc_demo_reset_' + randomBytes(8).toString('hex');
  url.pathname = '/' + name;
  const env = { ...process.env, DATABASE_URL: url.href, ALLOW_DEMO_RESET: 'true' };
  delete env.OVC_ADMIN_EMAIL;
  delete env.OVC_ADMIN_PASSWORD;
  const db = new pg.Client({ connectionString: url.href });
  const tenantName = async () => (await db.query('SELECT name FROM identity.tenant')).rows[0]?.name;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + name);
    await db.connect();
    const boot = run('database', env, '--seed-if-empty');
    assert.equal(boot.status, 0, boot.stderr);
    assert.match(boot.stdout, /Demo clinic seeded/);
    assert.equal(await tenantName(), 'Willow Creek Veterinary');
    await db.query(`
      UPDATE identity.tenant SET name = 'Edited demo';
      CREATE SCHEMA outside_demo;
      CREATE TABLE outside_demo.keep_me (id int);
      INSERT INTO outside_demo.keep_me VALUES (42);
      INSERT INTO public.schema_migration VALUES ('test_marker.sql');
    `);
    const { rows: schemas } = await db.query(`
      SELECT nspname FROM pg_namespace
      WHERE nspname NOT IN ('public', 'information_schema', 'outside_demo') AND nspname !~ '^pg_'
    `);
    for (const { nspname } of schemas) {
      await db.query(`CREATE TABLE "${nspname}".demo_reset_marker (id int)`);
    }

    const restart = run('database', env, '--seed-if-empty');
    assert.equal(restart.status, 0, restart.stderr);
    assert.doesNotMatch(restart.stdout, /Demo clinic seeded/);
    assert.equal(await tenantName(), 'Edited demo');

    const failed = run('reset-demo', { ...env, OVC_ADMIN_EMAIL: 'admin@example.test', OVC_ADMIN_PASSWORD: 'short' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /OVC_ADMIN_PASSWORD must be between 8 and 200 characters/);
    assert.equal(await tenantName(), 'Edited demo');

    const reset = run('reset-demo', env);
    assert.equal(reset.status, 0, reset.stderr);
    assert.match(reset.stdout, /Applied 001_foundation.sql/);
    assert.match(reset.stdout, /Demo clinic seeded/);
    assert.match(reset.stdout, /Demo database reset complete/);
    assert.equal(await tenantName(), 'Willow Creek Veterinary');
    assert.equal((await db.query("SELECT 1 FROM pg_tables WHERE tablename = 'demo_reset_marker'")).rowCount, 0);
    assert.equal((await db.query("SELECT 1 FROM public.schema_migration WHERE name = 'test_marker.sql'")).rowCount, 0);
    assert.deepEqual((await db.query('SELECT id FROM outside_demo.keep_me')).rows, [{ id: 42 }]);
  } finally {
    await db.end();
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + name);
    } finally {
      await admin.end();
    }
  }
});
