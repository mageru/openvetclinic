import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { RecoveryError, cli, databaseUrl, main, runPg, scratchUrl, sha256, sourceUrl, usingClient } from './backup.mjs';

export async function verifiedDump(input) {
  if (!input || !input.endsWith('.dump')) throw new RecoveryError('Supply a .dump file and its matching .manifest.json.');
  const path = resolve(input);
  try {
    const manifest = JSON.parse(await readFile(path.replace(/\.dump$/, '.manifest.json'), 'utf8'));
    if (manifest.backup_file !== basename(path) || manifest.size_bytes !== (await stat(path)).size ||
        !/^[0-9a-f]{64}$/.test(manifest.sha256) || manifest.sha256 !== await sha256(path)) throw new Error();
    return path;
  } catch {
    throw new RecoveryError('Backup manifest is missing or the dump does not match its size and checksum.');
  }
}

function targetIdentifier(name) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name ?? '') || ['postgres', 'template0', 'template1'].includes(name)) {
    throw new RecoveryError('Choose a non-system target database name starting with a lowercase letter.');
  }
  return '"' + name + '"';
}

export function dropTarget(adminConnection, name) {
  const target = targetIdentifier(name);
  return usingClient(adminConnection, db => db.query('DROP DATABASE IF EXISTS ' + target + ' WITH (FORCE)'));
}

export async function restoreToTarget({ adminConnection, name, dump, force = false }) {
  const target = targetIdentifier(name);
  const path = await verifiedDump(dump);
  await usingClient(adminConnection, async db => {
    const { rowCount } = await db.query('SELECT FROM pg_database WHERE datname=$1', [name]);
    if (rowCount && !force) throw new RecoveryError('Target database already exists. Restore to a new name unless replacement is intentional.');
    if (rowCount && force) {
      if ((await db.query('SELECT current_database() AS name')).rows[0].name === name) {
        throw new RecoveryError('Connect to a different maintenance database before replacing that target.');
      }
      await db.query('DROP DATABASE ' + target + ' WITH (FORCE)');
    }
    await db.query('CREATE DATABASE ' + target + ' TEMPLATE template0');
  });
  const connection = databaseUrl(adminConnection, name);
  try {
    await runPg('pg_restore', connection, ['--no-password', '--no-owner', '--no-privileges', '--single-transaction', '--exit-on-error'], { input: path });
    await usingClient(connection, db => db.query('SELECT ops.activate_recovery_fence($1)', ['Restored from ' + basename(path)]));
  } catch (error) {
    await dropTarget(adminConnection, name).catch(() => {});
    throw error;
  }
  return connection;
}

if (main(import.meta.url)) await cli(async () => {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'target-database': { type: 'string' }, force: { type: 'boolean' },
  }});
  if (positionals.length !== 1) throw new RecoveryError('Usage: npm run db:restore -- FILE.dump --target-database NAME [--force]');
  const source = sourceUrl();
  const target = scratchUrl(source);
  const name = values['target-database'];
  if (!values.force && decodeURIComponent(new URL(source).pathname.slice(1)) === name) {
    throw new RecoveryError('Refusing to restore over the primary database without --force.');
  }
  await restoreToTarget({ adminConnection: databaseUrl(target, 'postgres'), name, dump: positionals[0], force: values.force });
  console.log('Restore complete into ' + name + '. Recovery hold active; reconcile reminders and payments before reopening.');
});
