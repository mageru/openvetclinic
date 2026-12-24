import { useEffect, useState } from 'react';
import { api, can, errorText, formatDateTime, type AuditEvent, type AuthUser, type StaffMember } from './api.js';
import { Alert, Empty, formValues, RoleBadge } from './ui.js';

const pageSize = 25;
const outcomeColors = { success: 'badge-confirmed', denied: 'badge-cancelled', failure: 'badge-no_show' } as const;

export function AuditScreen({ user }: { user: AuthUser }) {
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{ total: number; items: AuditEvent[] }>();
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [error, setError] = useState('');
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const canListStaff = can(user, 'staff.read');

  useEffect(() => {
    if (!canListStaff) return;
    let current = true;
    api<StaffMember[]>('staff').then(rows => { if (current) setStaff(rows); }).catch(() => {});
    return () => { current = false; };
  }, [canListStaff]);

  useEffect(() => {
    let current = true;
    const query = new URLSearchParams(search);
    query.set('limit', String(pageSize));
    query.set('offset', String(offset));
    setPage(undefined); setError('');
    api<{ total: number; items: AuditEvent[] }>('audit?' + query).then(result => {
      if (current) setPage(result);
    }).catch(err => { if (current) setError(errorText(err)); });
    return () => { current = false; };
  }, [search, offset]);

  async function download() {
    setExporting(true); setExportError('');
    try {
      const response = await fetch('/api/v1/audit/export?' + search);
      if (!response.ok) throw new Error((await response.json()).message ?? 'Could not export the audit log.');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url; link.download = 'audit-log.csv';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { setExportError(errorText(err)); }
    finally { setExporting(false); }
  }

  return <div className="billing-stack">
    <header className="page-head"><div><div className="eyebrow">ADMINISTRATION</div><h1>Audit log</h1>
      <p>Review staff access, account changes, and clinical and financial activity.</p></div>
      {can(user, 'audit.export') && <button type="button" className="btn" onClick={() => void download()} disabled={exporting}>
        {exporting ? 'Exporting…' : 'Export CSV'}
      </button>}
    </header>
    <Alert error={exportError || error} />
    <section className="panel detail-panel">
      <form className="detail-form billing-stack" onSubmit={e => {
        const values = formValues(e);
        setOffset(0);
        setSearch(new URLSearchParams(Object.entries(values).map(([key, value]) => [key, value.trim()])
          .filter(([, value]) => value)).toString());
      }}>
        <div className="billing-fields">
          <label>Search<input name="q" placeholder="Actor, subject or detail" maxLength={200} /></label>
          <label>Action<input name="action" placeholder="e.g. clinical.read" maxLength={120} /></label>
          <label>Outcome<select name="outcome"><option value="">All outcomes</option>
            <option value="success">Success</option><option value="denied">Denied</option><option value="failure">Failure</option>
          </select></label>
          {canListStaff && staff.length > 0 ? <label>Actor<select name="actor_id"><option value="">All actors</option>
            {staff.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
          </select></label> : <label>Actor ID<input name="actor_id" placeholder="Staff UUID" /></label>}
        </div>
        <div className="billing-fields">
          <label>Subject ID<input name="subject_id" placeholder="Record UUID" /></label>
          <label>From (UTC)<input type="date" name="from" /></label>
          <label>Through (UTC)<input type="date" name="to" /></label>
        </div>
        <div className="billing-inline"><button className="btn primary">Apply filters</button>
          <button type="reset" className="btn" onClick={() => { setOffset(0); setSearch(''); }}>Clear filters</button></div>
      </form>
    </section>
    <section className="panel">
      <div className="panel-head"><div><h2>Audit events</h2>
        {page && <p>{page.total} matching {page.total === 1 ? 'event' : 'events'}</p>}</div></div>
      {!page && !error && <p className="detail-form muted" role="status">Loading audit events…</p>}
      {page && (page.items.length ? <div className="table-scroll"><table>
        <thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Outcome</th><th>Subject</th><th>Reason / details</th></tr></thead>
        <tbody>{page.items.map(event => <tr key={event.id}>
          <td><time dateTime={event.occurred_at}>{formatDateTime(event.occurred_at)}</time></td>
          <td><strong>{event.actor_name ?? 'Unauthenticated'}</strong>{event.actor_email && <small>{event.actor_email}</small>}
            {event.actor_role && <RoleBadge role={event.actor_role} />}</td>
          <td><code>{event.action}</code></td>
          <td><span className={'badge ' + outcomeColors[event.outcome]}>{event.outcome}</span></td>
          <td>{event.subject_type ?? 'Record'}<small><code>{event.subject_id}</code></small></td>
          <td>{event.reason}{Object.keys(event.metadata).length > 0 && <details><summary>Details</summary>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 180 }}>{JSON.stringify(event.metadata, null, 2)}</pre>
          </details>}</td>
        </tr>)}</tbody>
      </table></div> : <Empty>No audit events match these filters.</Empty>)}
      {page && (offset > 0 || page.total > pageSize) && <div className="detail-form billing-inline">
        <button type="button" className="btn compact" disabled={offset === 0} onClick={() => setOffset(offset - pageSize)}>Previous</button>
        <span>Page {Math.floor(offset / pageSize) + 1} of {Math.max(1, Math.ceil(page.total / pageSize))}</span>
        <button type="button" className="btn compact" disabled={offset + pageSize >= page.total}
          onClick={() => setOffset(offset + pageSize)}>Next</button>
      </div>}
    </section>
  </div>;
}
