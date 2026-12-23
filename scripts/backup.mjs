import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';

export const defaultDatabaseUrl = 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic';
export const defaultScope = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
export const targets = { rpo_target_seconds: 900, rto_target_seconds: 14400 };
const repository = fileURLToPath(new URL('..', import.meta.url));
const kinds = ['scheduled_daily', 'manual', 'pre_upgrade', 'pitr_checkpoint'];
const dumpPattern = /^ovc-\d{8}T\d{9}Z-[0-9a-f-]{36}\.dump$/;

export class RecoveryError extends Error {
  constructor(message, busy = false) { super(message); this.busy = busy; }
}

export function sourceUrl() {
  return process.env.DATABASE_URL ?? defaultDatabaseUrl;
}

function composeDatabase(url) {
  const local = new URL(defaultDatabaseUrl);
  return ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === local.port &&
    url.username === local.username && url.password === local.password && !url.search;
}

export function scratchUrl(source) {
  const url = new URL(source);
  if (!process.env.OVC_RECOVERY_TARGET_URL && !composeDatabase(url)) {
    throw new RecoveryError('Configure OVC_RECOVERY_TARGET_URL for an isolated PostgreSQL recovery server.');
  }
  return process.env.OVC_RECOVERY_TARGET_URL ?? source;
}

export function databaseUrl(connection, name) {
  const url = new URL(connection);
  url.pathname = '/' + encodeURIComponent(name);
  return url.href;
}

export async function usingClient(connectionString, action) {
  const db = new pg.Client({ connectionString, connectionTimeoutMillis: 10000 });
  db.on('error', () => {});
  await db.connect();
  try { return await action(db); }
  finally { await db.end(); }
}

export function main(url) {
  return process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === url;
}

export function cli(action) {
  return action().catch(error => {
    console.error(error instanceof RecoveryError ? error.message : 'Database recovery operation failed; check PostgreSQL privileges and connectivity.');
    process.exitCode = 1;
  });
}

export async function withOperations(connection, action) {
  return usingClient(connection, async db => {
    const { rows: [row] } = await db.query('SELECT pg_try_advisory_lock(812907682) AS acquired');
    if (!row.acquired) throw new RecoveryError('Another backup or recovery drill is running.', true);
    return action(db);
  });
}

export async function inSnapshot(db, action) {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    return await action();
  }
  finally { await db.query('ROLLBACK'); }
}

export async function attachmentStats(db) {
  const { rows: [row] } = await db.query(`SELECT count(*)::int AS attachment_count,
    COALESCE(sum(size_bytes),0)::text AS attachment_bytes FROM clinical.attachment`);
  return row;
}

export async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function runPg(tool, connection, args, { input, output } = {}) {
  const url = new URL(connection);
  const env = { ...process.env };
  const password = decodeURIComponent(url.password);
  const sslPassword = url.searchParams.get('sslpassword');
  url.password = '';
  url.searchParams.delete('sslpassword');
  delete env.PGPASSWORD;
  delete env.PGSSLPASSWORD;
  if (password) env.PGPASSWORD = password;
  if (sslPassword) env.PGSSLPASSWORD = sslPassword;
  const localTool = await new Promise(resolveTool => execFile(tool, ['--version'], { timeout: 5000 }, error => resolveTool(!error)));
  const compose = !localTool && composeDatabase(new URL(connection));
  if (!localTool && !compose) throw new RecoveryError(`${tool} is required for this PostgreSQL connection.`);
  const connArgs = compose ? ['--username', decodeURIComponent(url.username), '--dbname', decodeURIComponent(url.pathname.slice(1))]
    : ['--dbname', url.href];
  const command = compose ? 'docker' : tool;
  const parameters = compose ? ['compose', 'exec', '-T', 'postgres', tool, ...connArgs, ...args] : [...connArgs, ...args];
  const child = spawn(command, parameters, {
    cwd: repository, env, stdio: [input ? 'pipe' : 'ignore', output ? 'pipe' : 'ignore', 'ignore'],
    timeout: targets.rto_target_seconds * 1000,
  });
  const exited = new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolveExit() : reject(new Error(tool)));
  });
  try {
    await Promise.all([exited, ...(input ? [pipeline(createReadStream(input), child.stdin)] : []),
      ...(output ? [pipeline(child.stdout, createWriteStream(output, { mode: 0o600, flags: 'wx' }))] : [])]);
  } catch {
    child.kill();
    await exited.catch(() => {});
    throw new RecoveryError(`${tool} failed; check client version, privileges and connectivity.`);
  }
}

function backupOptions(options) {
  const kind = options.kind ?? 'manual';
  const retentionDays = Number(options.retentionDays ?? process.env.OVC_BACKUP_RETENTION_DAYS ?? 30);
  if (!kinds.includes(kind) || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new RecoveryError('Choose a valid backup kind and retention of 1–3650 days.');
  }
  return { kind, retentionDays, directory: resolve(options.outDir ?? process.env.OVC_BACKUP_DIR ?? 'backups') };
}

async function prune(directory, days) {
  const cutoff = Date.now() - days * 86400000;
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (!file.isFile() || !dumpPattern.test(file.name)) continue;
    const path = join(directory, file.name);
    if ((await stat(path)).mtimeMs >= cutoff) continue;
    await rm(path, { force: true });
    await rm(path.replace(/\.dump$/, '.manifest.json'), { force: true });
  }
}

export async function backup(db, options, captureBaseline) {
  const { directory, retentionDays, kind } = backupOptions(options);
  const scope = options.scope ?? defaultScope;
  const { rows: [run] } = await db.query(`INSERT INTO ops.backup_run (tenant_id,location_id,kind,status,triggered_by)
    VALUES ($1,$2,$3,'running',$4) RETURNING id`, [...scope, kind, options.actor ?? null]);
  let dump, manifestFile, staging;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const name = 'ovc-' + new Date().toISOString().replaceAll(/[-:.]/g, '') + '-' + run.id + '.dump';
    dump = join(directory, name);
    manifestFile = dump.replace(/\.dump$/, '.manifest.json');
    staging = join(directory, '.pending-' + run.id);
    await mkdir(staging, { mode: 0o700 });
    const pendingDump = join(staging, name);
    const pendingManifest = join(staging, basename(manifestFile));
    const metadata = await inSnapshot(db, async () => {
      const { rows: [snapshot] } = await db.query(`SELECT pg_export_snapshot() AS snapshot, statement_timestamp() AS snapshot_at,
        pg_current_wal_lsn()::text AS wal_lsn, current_setting('server_version') AS pg_version`);
      const { snapshot: snapshotId, ...metadata } = snapshot;
      const attachments = await attachmentStats(db);
      await captureBaseline?.(db);
      await runPg('pg_dump', options.connection, ['--format=custom', '--no-password', '--snapshot=' + snapshotId], { output: pendingDump });
      return { ...metadata, ...attachments };
    });
    const size_bytes = (await stat(pendingDump)).size;
    const digest = await sha256(pendingDump);
    const manifest = { ...metadata, backup_file: name, backup_run_id: run.id, size_bytes, sha256: digest };
    await writeFile(pendingManifest, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(pendingDump, dump);
    await rename(pendingManifest, manifestFile);
    let notes = '';
    try { await prune(directory, retentionDays); }
    catch { notes = 'Backup succeeded; automatic retention cleanup did not complete.'; }
    const { rows: [row] } = await db.query(`UPDATE ops.backup_run SET status='succeeded',backup_path=$4,size_bytes=$5,
      sha256=$6,pg_version=$7,attachment_count=$8,attachment_bytes=$9,wal_lsn=$10,completed_at=clock_timestamp(),
      duration_ms=(EXTRACT(epoch FROM clock_timestamp()-started_at)*1000)::int,notes=$11
      WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`, [...scope, run.id, dump, size_bytes, digest,
      manifest.pg_version, manifest.attachment_count, manifest.attachment_bytes, manifest.wal_lsn, notes]);
    return { row, manifest };
  } catch (error) {
    await Promise.all([dump, manifestFile].filter(Boolean).map(path => rm(path, { force: true }).catch(() => {})));
    const { rows: [row] } = await db.query(`UPDATE ops.backup_run SET status='failed',notes=$4,completed_at=clock_timestamp(),
      duration_ms=(EXTRACT(epoch FROM clock_timestamp()-started_at)*1000)::int WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`,
    [...scope, run.id, error instanceof RecoveryError ? error.message : 'Could not produce the backup and manifest.']);
    return { row };
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export function runBackup(options = {}) {
  const connection = options.connection ?? sourceUrl();
  return withOperations(connection, db => backup(db, { ...options, connection })).then(result => result.row);
}

if (main(import.meta.url)) await cli(async () => {
  const { values } = parseArgs({ options: {
    'out-dir': { type: 'string' }, kind: { type: 'string' }, 'retention-days': { type: 'string' },
  }});
  const row = await runBackup({ outDir: values['out-dir'], kind: values.kind, retentionDays: values['retention-days'] });
  if (row.status !== 'succeeded') throw new RecoveryError('Backup failed: ' + row.notes);
  console.log(`Backup succeeded: ${row.backup_path} — ${row.size_bytes} bytes, ${row.duration_ms} ms, WAL ${row.wal_lsn}.`);
});
