import { useState, type FormEvent } from 'react';
import { importFields, type ImportFile, type ImportMapping, type ImportReport, type ImportRow } from '../shared/clinic-import.js';
import { api, errorText } from './api.js';
import { Alert } from './ui.js';

const files = [['clients', 'Clients'], ['patients', 'Pets']] as const;

export function ClinicImportScreen() {
  const [input, setInput] = useState<{ source: string; clients: string; patients: string; mapping: ImportMapping }>({
    source: '', clients: '', patients: '', mapping: {},
  });
  const [report, setReport] = useState<ImportReport>();
  const [applied, setApplied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
  return <div className="billing-stack">
    <section className="panel">
      <div className="panel-head"><div><h2>CSV clinic import</h2>
        <p>Preview client and pet records, resolve problems, then import them together without updating existing records.</p></div></div>
      <form onSubmit={preview}>
        <fieldset disabled={busy} className="invoice-fields">
          <label>Source name<input required maxLength={80} value={input.source} placeholder="e.g. Legacy clinic export"
            onChange={event => { clear(); setInput({ ...input, source: event.target.value }); }} /></label>
          <p className="muted">Reuse the same source name and IDs when rerunning a file. Each pet references its owner's client source ID.</p>
          {files.map(([kind, label]) => <div key={kind}>
            <label>{label} CSV<input type="file" accept=".csv,text/csv" onChange={event => void load(kind, event.target.files?.[0])} /></label>
            <details>
              <summary>{label} column mapping</summary>
              <p className="muted">Required: {importFields[kind].required.join(', ')}. Optional: {importFields[kind].optional.join(', ')}.
                Enter the CSV header for any field with a different column name.</p>
              <div className="form-grid">
                {[...importFields[kind].required, ...importFields[kind].optional].map(field => <label key={field}>{field.replaceAll('_', ' ')}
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
            </details>
          </div>)}
          <p className="muted">UTF-8 CSV, up to 1,000 data rows per file. Use YYYY-MM-DD for birth dates. Extra columns are ignored.</p>
          <div><button className="btn primary" disabled={!input.clients && !input.patients}>Preview import</button></div>
        </fieldset>
      </form>
      {error && <Alert error={error} />}
    </section>
    {report && <section className="panel">
      <div className="panel-head"><div><h2>{applied ? 'Import result' : 'Dry-run preview'}</h2>
        <p role="status">{applied ? `Created ${report.created.clients} clients and ${report.created.patients} pets.`
          : report.can_apply ? 'No records written. Review the counts before applying.' : 'No records written. Resolve the duplicate or rejected rows and preview again.'}</p>
        {report.batch_id && <p className="muted">Batch ID: {report.batch_id}</p>}</div>
        {!applied && report.can_apply && <button type="button" className="btn primary" onClick={() => void run(true)}>Apply import</button>}
      </div>
      {files.map(([kind, label]) => <ImportRows key={kind} label={label} rows={report[kind]} applied={applied} />)}
    </section>}
  </div>;
}

function ImportRows({ label, rows, applied }: { label: string; rows: ImportRow[]; applied: boolean }) {
  const count = (status: ImportRow['status']) => rows.filter(row => row.status === status).length;
  if (!rows.length) return null;
  return <div>
    <h3>{label} ({rows.length})</h3>
    <p className="muted">{count('ready')} {applied ? 'imported' : 'ready'} · {count('duplicate')} duplicate · {count('rejected')} rejected · {count('already imported')} already imported</p>
    <div className="table-scroll"><table>
      <thead><tr><th>Line</th><th>Source ID</th><th>Name</th><th>Status</th><th>Details</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.line}><td>{row.line}</td><td>{row.source_id}</td><td>{row.name}</td>
        <td>{applied && row.status === 'ready' ? 'imported' : row.status}</td><td>{row.messages.join(' ')}</td></tr>)}</tbody>
    </table></div>
  </div>;
}
