import { useState, type FormEvent } from 'react';
import { importFields, importFiles, type ImportFile, type ImportMapping, type ImportReport, type ImportRow } from '../shared/clinic-import.js';
import { api, download, errorText } from './api.js';
import { Alert, Icon } from './ui.js';

const labels: Record<ImportFile, string> = {
  clients: 'Clients', patients: 'Pets', catalog: 'Pricing catalog', opening_balances: 'Opening balances',
  appointments: 'Appointments', reminders: 'Reminders',
};
type ImportInput = { source: string; mapping: ImportMapping } & Partial<Record<ImportFile, string>>;

export function ClinicImportScreen() {
  const [input, setInput] = useState<ImportInput>({ source: '', mapping: {} });
  const [report, setReport] = useState<ImportReport>();
  const [applied, setApplied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<ImportFile>();
  const clear = () => { setReport(undefined); setApplied(false); setError(''); };
  const load = async (kind: ImportFile, file: File | undefined) => {
    clear();
    setInput(current => ({ ...current, [kind]: '' }));
    if (!file) return;
    setBusy(true);
    try {
      if (file.size > 500000) throw new Error('Choose a CSV file smaller than 500 KB.');
      const csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      setInput(current => ({ ...current, [kind]: csv }));
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  };
  const preview = (event: FormEvent) => { event.preventDefault(); void run(false); };
  async function run(apply: boolean) {
    clear();
    setBusy(true);
    try {
      setReport(await api<ImportReport>('clinic-import/' + (apply ? 'apply' : 'preview'), 'POST', input));
      setApplied(apply);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <div className="billing-stack clinic-import">
    <section className="panel detail-panel">
      <div className="panel-head"><div><h2>CSV clinic import</h2>
        <p>Preview up to six datasets, resolve problems, then import them together without updating existing records.</p></div></div>
      <form className="detail-form" onSubmit={preview}>
        <fieldset disabled={busy} className="invoice-fields billing-stack">
          <div className="import-source">
            <label htmlFor="import-source">Source name</label>
            <input id="import-source" required maxLength={80} value={input.source} placeholder="e.g. Legacy clinic export"
              aria-describedby="import-source-help"
              onChange={event => { clear(); setInput({ ...input, source: event.target.value }); }} />
            <p className="muted" id="import-source-help">Reuse the same source name and IDs on each run. Related records use source IDs to link clients, pets and appointments.</p>
          </div>
          <div className="import-columns">{importFiles.map(kind => <div key={kind} className="billing-record">
            <div className="billing-record-head">
              <label htmlFor={'import-file-' + kind}>{labels[kind]} CSV</label>
              <button className="btn compact" type="button" aria-expanded={expanded === kind} aria-controls={'import-map-' + kind}
                onClick={() => setExpanded(expanded === kind ? undefined : kind)}>{expanded === kind ? 'Hide' : 'Map'} {labels[kind].toLowerCase()} columns</button>
            </div>
            <input id={'import-file-' + kind} type="file" accept=".csv,text/csv" onChange={event => void load(kind, event.target.files?.[0])} />
          </div>)}</div>
          {importFiles.map(kind => <section key={kind} id={'import-map-' + kind} hidden={expanded !== kind} aria-labelledby={'import-map-title-' + kind}>
            {expanded === kind && <div className="billing-record">
              <h3 id={'import-map-title-' + kind}>{labels[kind]} column mapping</h3>
              <p className="muted">Enter the CSV header for fields with a different column name. A blank mapping uses the default header shown.</p>
              <div className="billing-fields">
                {[...importFields[kind].required, ...importFields[kind].optional].map(field => <label key={field}>
                  {field.replaceAll('_', ' ')}{(importFields[kind].required as readonly string[]).includes(field) ? ' (required)' : ''}
                  <input placeholder={field} maxLength={120} value={input.mapping[kind]?.[field] ?? ''}
                    onChange={event => {
                      clear();
                      const mapping = { ...input.mapping[kind] };
                      if (event.target.value) mapping[field] = event.target.value;
                      else delete mapping[field];
                      setInput({ ...input, mapping: { ...input.mapping, [kind]: mapping } });
                    }} />
                </label>)}
              </div>
            </div>}
          </section>)}
          <div className="import-form-actions">
            <p className="muted">UTF-8 CSV · Up to 1,000 rows per file · Dates: YYYY-MM-DD · Times: ISO 8601 with time zone</p>
            <button className="btn primary" disabled={!importFiles.some(kind => input[kind])}><Icon name="file" size={16} /> Preview import</button>
          </div>
        </fieldset>
        <Alert error={error} />
      </form>
    </section>
    {report && <section className="panel detail-panel">
      <div className="panel-head"><div><h2>{applied ? 'Import result' : 'Dry-run preview'}</h2>
        <p role="status">{applied ? 'Created: ' + importFiles.map(kind => report.created[kind] + ' ' + labels[kind].toLowerCase()).join(', ') + '.'
          : report.can_apply ? 'No records written. Review the counts before applying.' : 'No records written. Resolve the duplicate or rejected rows and preview again.'}</p>
        {report.batch_id && <p className="muted">Batch ID: {report.batch_id}</p>}</div>
        {!applied && report.can_apply && <button type="button" className="btn primary" onClick={() => void run(true)}>Apply import</button>}
      </div>
      {importFiles.map(kind => <ImportRows key={kind} label={labels[kind]} rows={report[kind]} applied={applied} />)}
    </section>}
    <ClinicExport />
  </div>;
}

function ClinicExport() {
  const [active, setActive] = useState<ImportFile>();
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  async function exportCsv(kind: ImportFile) {
    setActive(kind);
    setError('');
    setStatus('');
    try {
      await download('clinic-import/export/' + kind, 'clinic-' + kind + '-export.csv');
      setStatus(labels[kind] + ' CSV downloaded.');
    } catch (cause) { setError(errorText(cause)); }
    finally { setActive(undefined); }
  }
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Clinic CSV export</h2>
      <p>Download cutover CSVs for this clinic. Each export is recorded in the audit log.</p></div></div>
    <div className="import-columns">{importFiles.map(kind => <button key={kind} className="btn" type="button"
      disabled={active !== undefined} onClick={() => void exportCsv(kind)}><Icon name="file" size={16} />
      {active === kind ? 'Downloading ' + labels[kind].toLowerCase() + '…' : 'Download ' + labels[kind].toLowerCase() + ' CSV'}
    </button>)}</div>
    <p role="status">{status}</p>
    <Alert error={error} />
  </section>;
}

function ImportRows({ label, rows, applied }: { label: string; rows: ImportRow[]; applied: boolean }) {
  if (!rows.length) return null;
  const statusLabels = { ready: applied ? 'Imported' : 'Ready', duplicate: 'Duplicate', rejected: 'Rejected', 'already imported': 'Already imported' };
  const tones = { ready: ' badge-confirmed', duplicate: ' badge-checked_in', rejected: ' badge-cancelled', 'already imported': '' };
  return <section className="import-results">
    <header className="panel-head">
      <h3>{label} <span className="muted">({rows.length})</span></h3>
      <div className="billing-inline">{(['ready', 'duplicate', 'rejected', 'already imported'] as const).map(status => {
        const count = rows.filter(row => row.status === status).length;
        return count > 0 && <span key={status} className={'badge' + tones[status]}>{count} {statusLabels[status].toLowerCase()}</span>;
      })}</div>
    </header>
    <div className="table-scroll"><table aria-label={label + ' import rows'}>
      <thead><tr><th scope="col">Line</th><th scope="col">Source ID</th><th scope="col">Record</th><th scope="col">Status</th><th scope="col">Details</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.line}><td>{row.line}</td><td>{row.source_id}</td><td>{row.name}</td>
        <td><span className={'badge' + tones[row.status]}>{statusLabels[row.status]}</span></td><td>{row.messages.join(' ')}</td></tr>)}</tbody>
    </table></div>
  </section>;
}
