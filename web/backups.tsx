import { useEffect, useState } from 'react';
import type { BackupStatus, RecoveryDrill } from '../shared/backups.js';
import { backupsApi, can, errorText, formatDateTime, type AuthUser } from './api.js';
import { Alert, Empty, Icon } from './ui.js';

const checks = [
  ['chart_integrity_ok', 'Charts'], ['audit_integrity_ok', 'Audit'], ['billing_integrity_ok', 'Billing'],
  ['attachments_integrity_ok', 'Attachments'], ['duplicate_prevention_ok', 'Duplicate prevention'],
] as const;
const integer = new Intl.NumberFormat(undefined);
const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const timestamp = (value: string) => formatDateTime(value);
const seconds = (ms: number | null) => ms === null ? 'Not measured' : decimal.format(ms / 1000) + ' s';

function Badge({ label, tone }: { label: string; tone?: boolean }) {
  return <span className={'badge ' + (tone === undefined ? '' : tone ? 'badge-confirmed' : 'badge-cancelled')}>{label}</span>;
}
function Objectives({ drill, status }: { drill?: RecoveryDrill; status: BackupStatus }) {
  const rpo = drill?.measured_rpo_seconds ?? null;
  const rto = drill?.measured_rto_ms ?? null;
  const metrics = [
    { name: 'Recovery point (RPO)', target: '≤ 15 min', value: rpo === null ? 'Not measured' : integer.format(rpo) + ' s',
      met: rpo === null ? undefined : rpo <= status.rpo_target_seconds },
    { name: 'Recovery time (RTO)', target: '≤ 4 h', value: seconds(rto),
      met: rto === null ? undefined : rto <= status.rto_target_seconds * 1000 },
  ];
  return <div className="recovery-objectives">{metrics.map(metric => <article className="panel recovery-metric" key={metric.name}>
    <h2>{metric.name}</h2><p className="muted">Target {metric.target}</p>
    <strong>{metric.value}</strong> <Badge label={metric.met === undefined ? 'No result' : metric.met ? 'Within target' : 'Outside target'} tone={metric.met} />
  </article>)}</div>;
}

export function BackupsScreen({ user }: { user: AuthUser }) {
  const [status, setStatus] = useState<BackupStatus>();
  const [pending, setPending] = useState<'backup' | 'drill'>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void backupsApi.status(controller.signal).then(setStatus).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, []);

  async function run(kind: 'backup' | 'drill') {
    setPending(kind);
    setError('');
    setMessage('');
    try {
      const result = await (kind === 'backup' ? backupsApi.run() : backupsApi.drill());
      const label = kind === 'backup' ? 'Backup' : 'Recovery drill';
      if (result.status === 'failed') setError(label + ' failed: ' + result.notes);
      else setMessage(label + (kind === 'backup' ? ' completed.' : ' passed.'));
      setStatus(await backupsApi.status());
    } catch (e) { setError(errorText(e)); }
    finally { setPending(undefined); }
  }

  return <section className="backups-screen">
    <div className="outreach-title">
      <div><h1>Backups &amp; Recovery</h1><p>Review PostgreSQL backups and confirm clinic data can be recovered before reopening access.</p></div>
      {can(user, 'compliance.manage') && <div className="recovery-actions">
        <button type="button" className="btn" disabled={!!pending || !status || status.recovery_hold} onClick={() => void run('backup')}>
          <Icon name="shield" />{pending === 'backup' ? 'Running backup…' : 'Run Backup Now'}
        </button>
        <button type="button" className="btn primary" disabled={!!pending || !status || status.recovery_hold} onClick={() => void run('drill')}>
          {pending === 'drill' ? 'Running measured drill…' : 'Run Measured Recovery Drill'}
        </button>
      </div>}
    </div>
    <Alert error={error} />
    {message && <p role="status">{message}</p>}
    {!status && !error && <p role="status">Loading backup and recovery status…</p>}
    {status && <>
      {status.recovery_hold && <Alert error="Recovery hold is active. Reconcile delivery and payments before reopening the clinic." />}
      <Objectives status={status} drill={status.recent_drills.find(drill => drill.status !== 'running')} />
      <p className="muted">Live records: {integer.format(status.counts.visits)} visits · {integer.format(status.counts.notes)} SOAP notes · {integer.format(status.counts.audit_events)} audit events · {integer.format(status.counts.invoices)} invoices · {integer.format(status.counts.payments)} payments · {integer.format(status.counts.attachments)} attachments ({integer.format(BigInt(status.counts.attachment_bytes))} bytes)</p>
      <section className="panel recovery-metric">
        <h2>Recent Backup Runs</h2>
        {!status.recent_backups.length ? <Empty>No backups recorded yet.</Empty> : <div className="recovery-table">
          <table><thead><tr><th scope="col">Started</th><th scope="col">Kind</th><th scope="col">Status</th><th scope="col">Size</th><th scope="col">Duration</th></tr></thead>
            <tbody>{status.recent_backups.map(backup => <tr key={backup.id}>
              <td>{timestamp(backup.started_at)}</td><td>{backup.kind.replaceAll('_', ' ')}</td>
              <td><Badge label={backup.status} tone={backup.status === 'running' ? undefined : backup.status === 'succeeded'} />
                {backup.notes && <div>{backup.notes}</div>}</td>
              <td>{backup.status === 'succeeded' ? integer.format(BigInt(backup.size_bytes)) + ' bytes' : '—'}</td>
              <td>{backup.completed_at ? seconds(backup.duration_ms) : '—'}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </section>
      <section className="panel recovery-metric">
        <h2>Recent Recovery Drills</h2>
        {!status.recent_drills.length ? <Empty>No recovery drills recorded yet.</Empty> : <div className="recovery-table">
          <table><thead><tr><th scope="col">Started</th><th scope="col">Status</th><th scope="col">RPO</th><th scope="col">RTO</th>
            <th scope="col">Missing or older rows</th><th scope="col">Integrity checks</th></tr></thead>
            <tbody>{status.recent_drills.map(drill => <tr key={drill.id}>
              <td>{timestamp(drill.started_at)}</td>
              <td><Badge label={drill.status} tone={drill.status === 'running' ? undefined : drill.status === 'passed'} />
                {drill.notes && <div>{drill.notes}</div>}</td>
              <td>{drill.measured_rpo_seconds === null ? '—' : drill.measured_rpo_seconds + ' s'}</td>
              <td>{seconds(drill.measured_rto_ms)}</td><td>{drill.data_loss_rows ?? '—'}</td>
              <td><div className="recovery-checks">{checks.map(([field, title]) => {
                const result = drill.status === 'running' ? 'Pending' : drill[field] ? 'Passed' : 'Not verified';
                return <Badge key={field} label={title + ': ' + result} tone={drill.status === 'running' ? undefined : drill[field]} />;
              })}</div></td>
            </tr>)}</tbody>
          </table>
        </div>}
      </section>
    </>}
  </section>;
}
