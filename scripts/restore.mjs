import { randomBytes } from 'node:crypto';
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

function temporaryName(name, purpose) {
  const suffix = '_restore_' + purpose + '_' + Date.now() + '_' + randomBytes(4).toString('hex');
  return name.slice(0, 63 - suffix.length) + suffix;
}

async function replaceTarget(db, target, name, oid, staging, previous) {
  await db.query('BEGIN');
  try {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['ovc_restore:' + name]);
    const { rows: [current] } = await db.query('SELECT oid FROM pg_database WHERE datname=$1', [name]);
    if (current?.oid !== oid) throw new RecoveryError('The target database changed during restore. No replacement was made.');
    await db.query('SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datid=$1', [oid]);
    await db.query('ALTER DATABASE ' + target + ' ALLOW_CONNECTIONS false');
    await db.query('ALTER DATABASE ' + target + ' RENAME TO ' + previous);
    await db.query('ALTER DATABASE ' + staging + ' RENAME TO ' + target);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function restoreToTarget({ adminConnection, name, dump, force = false }) {
  const target = targetIdentifier(name);
  const path = await verifiedDump(dump);
  return usingClient(adminConnection, async db => {
    const { rows: [existing] } = await db.query('SELECT oid,datname=current_database() AS maintenance FROM pg_database WHERE datname=$1', [name]);
    if (existing && !force) throw new RecoveryError('Target database already exists. Restore to a new name unless replacement is intentional.');
    if (existing?.maintenance) throw new RecoveryError('Connect to a different maintenance database before replacing that target.');

    const stageName = temporaryName(name, 'stage');
    const staging = targetIdentifier(stageName);
    await db.query('CREATE DATABASE ' + staging + ' TEMPLATE template0');
    try {
      const connection = databaseUrl(adminConnection, stageName);
      await runPg('pg_restore', connection, ['--no-password', '--no-owner', '--no-privileges', '--single-transaction', '--exit-on-error'], { input: path });
      await usingClient(connection, stage => stage.query('SELECT ops.activate_recovery_fence($1)', ['Restored from ' + basename(path)]));
      if (existing) {
        const previousName = temporaryName(name, 'previous');
        await replaceTarget(db, target, name, existing.oid, staging, targetIdentifier(previousName));
        try { await dropTarget(adminConnection, previousName); }
        catch { console.warn('Replacement succeeded; remove the offline previous database manually: ' + previousName); }
      } else {
        await db.query('ALTER DATABASE ' + staging + ' RENAME TO ' + target);
      }
      return databaseUrl(adminConnection, name);
    } catch (error) {
      await dropTarget(adminConnection, stageName).catch(() => {});
      throw error;
    }
  });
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
