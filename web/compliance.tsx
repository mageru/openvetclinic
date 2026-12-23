import { useEffect, useState, type FormEvent } from 'react';
import { can, complianceApi, errorText, type AuthUser, type ComplianceCheck, type ComplianceHold,
  type ComplianceIncident, type ComplianceOverview, type ComplianceRequest, type RetentionPolicy } from './api.js';
import { Alert, Dialog, Empty, Icon, formValues } from './ui.js';

const sections = ['Checklist', 'Retention Policies', 'Legal Holds', 'Incident Log', 'Privacy Requests'] as const;
const categories = ['medical_retention', 'controlled_substances', 'consent', 'access_control', 'data_handling', 'incident_response'];
const checkStates = ['not_started', 'in_progress', 'complete', 'not_applicable'];
const incidentCategories = ['privacy', 'security', 'controlled_substance', 'clinical_record', 'other'];
const incidentStates = ['open', 'investigating', 'contained', 'resolved', 'closed'];
const severities = ['low', 'medium', 'high', 'critical'];
const words = (value: string) => ({ ccpa: 'CCPA', gdpr: 'GDPR' }[value] ??
  value.replaceAll('_', ' ').replace(/^./, char => char.toUpperCase()));
const day = (value: string) => new Date(value.length === 10 ? value + 'T00:00:00' : value).toLocaleDateString();
const localTimestamp = (value: string | null) => {
  if (!value) return '';
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

type Modal = { kind: 'check'; item?: ComplianceCheck } | { kind: 'place' } | { kind: 'release'; hold: ComplianceHold }
  | { kind: 'incident'; incident?: ComplianceIncident } | { kind: 'request' } | { kind: 'delete'; request: ComplianceRequest };

function Options({ values }: { values: readonly string[] }) {
  return <>{values.map(value => <option value={value} key={value}>{words(value)}</option>)}</>;
}

function StateBadge({ value }: { value: string }) {
  const tone = ['active', 'blocked', 'critical', 'high', 'denied'].includes(value) ? 'badge-cancelled'
    : ['complete', 'fulfilled', 'released', 'resolved', 'closed'].includes(value) ? 'badge-confirmed'
    : ['in_review', 'in_progress', 'investigating', 'partially_fulfilled', 'medium'].includes(value) ? 'badge-checked_in' : '';
  return <span className={`badge ${tone}`}>{words(value)}</span>;
}

function PolicyForm({ policy, edit, busy, onSave }: { policy: RetentionPolicy; edit: boolean; busy: boolean;
  onSave: (input: RetentionPolicy) => void }) {
  function submit(event: FormEvent<HTMLFormElement>) {
    const fields = formValues(event);
    onSave({ jurisdiction: fields.jurisdiction, notes: fields.notes,
      medical_record_retention_years: Number(fields.medical_record_retention_years),
      controlled_drug_retention_years: Number(fields.controlled_drug_retention_years),
      billing_retention_years: Number(fields.billing_retention_years) });
  }
  return <form className="outreach-form" onSubmit={submit}>
    <label>Clinic jurisdiction<input name="jurisdiction" required maxLength={100} placeholder="e.g. US-CA"
      readOnly={!edit} defaultValue={policy.jurisdiction} /></label>
    <div className="form-grid">
      <label>Medical record retention (years)<input type="number" name="medical_record_retention_years" min={3} max={25}
        required readOnly={!edit} defaultValue={policy.medical_record_retention_years} /><small>Measured from the patient’s last visit.</small></label>
      <label>Controlled-drug retention (years)<input type="number" name="controlled_drug_retention_years" min={2} max={25}
        required readOnly={!edit} defaultValue={policy.controlled_drug_retention_years} /><small>DEA minimum: 2 years.</small></label>
      <label>Billing retention (years)<input type="number" name="billing_retention_years" min={3} max={25}
        required readOnly={!edit} defaultValue={policy.billing_retention_years} /></label>
    </div>
    <label>Policy notes<textarea name="notes" rows={3} maxLength={3000} readOnly={!edit} defaultValue={policy.notes} /></label>
    {edit && <button className="btn primary" disabled={busy}>Save retention policy</button>}
  </form>;
}

function clientLabel(client: { id: string; name: string; email?: string; phone?: string }) {
  return [client.name, client.email, client.phone, 'ID ' + client.id.slice(0, 8)].filter(Boolean).join(' · ');
}

function requestClientLabel(request: ComplianceRequest, subjects: ComplianceOverview['subjects']) {
  return clientLabel(subjects.find(subject => subject.id === request.client_id) ??
    { id: request.client_id, name: request.client_name });
}

export function ComplianceDialog({ modal, subjects, busy, error, close, save }: { modal: Modal; subjects: ComplianceOverview['subjects'];
  busy: boolean; error: string; close: () => void; save: (action: () => Promise<unknown>, message: string) => void }) {
  const [scope, setScope] = useState('clinic');
  const [verified, setVerified] = useState(false);
  const incident = modal.kind === 'incident' ? modal.incident : undefined;
  const item = modal.kind === 'check' ? modal.item : undefined;
  const title = modal.kind === 'check' ? item ? 'Review checklist item' : 'Add checklist item'
    : modal.kind === 'place' ? 'Place legal hold' : modal.kind === 'release' ? 'Release legal hold'
    : modal.kind === 'incident' ? incident ? 'Review incident' : 'Report incident'
    : modal.kind === 'delete' ? 'Confirm anonymization' : 'New privacy request';
  const submitLabel = modal.kind === 'release' ? 'Release hold' : modal.kind === 'delete' ? 'Execute anonymization'
    : modal.kind === 'place' ? 'Place hold' : modal.kind === 'request' ? 'Create request' : 'Save';
  function submit(event: FormEvent<HTMLFormElement>) {
    const data = formValues(event);
    switch (modal.kind) {
      case 'check':
        return save(() => item ? complianceApi.reviewCheck(item.id, data) : complianceApi.addCheck(data), 'Checklist saved.');
      case 'place':
        return save(() => complianceApi.placeHold(data), 'Legal hold placed.');
      case 'release':
        return save(() => complianceApi.releaseHold(modal.hold.id, data.release_reason), 'Legal hold released.');
      case 'incident': {
        const timestamp = (value: string) => value ? new Date(value).toISOString() : null;
        return save(() => complianceApi.saveIncident({ ...data, discovered_at: timestamp(data.discovered_at) ?? undefined,
          regulatory_notification_required: data.regulatory_notification_required === 'on',
          regulatory_notified_at: timestamp(data.regulatory_notified_at) }, incident?.id), 'Incident saved.');
      }
      case 'request':
        return save(() => complianceApi.createRequest({ ...data, due_at: data.due_at || null }), 'Privacy request created.');
      case 'delete':
        return save(() => complianceApi.delete(modal.request.id), 'Anonymization completed.');
    }
  }
  return <Dialog title={title} onClose={close}>
    <form onSubmit={submit}>
      {modal.kind === 'check' && <>
        {item ? <>
          <p className="muted clinical-body">{item.title}: {item.description}</p>
          <label>Status<select name="status" defaultValue={item.status}><Options values={checkStates} /></select></label>
          <label>Evidence<textarea name="evidence" rows={3} defaultValue={item.evidence} maxLength={3000} /></label>
        </> : <>
          <label>Title<input name="title" required maxLength={150} /></label>
          <label>Category<select name="category"><Options values={categories} /></select></label>
          <label>Description<textarea name="description" required rows={3} maxLength={3000} /></label>
        </>}
        <label>Jurisdiction note<textarea name="jurisdiction_note" rows={2} defaultValue={item?.jurisdiction_note} maxLength={3000} /></label>
      </>}
      {modal.kind === 'place' && <>
        <label>Scope<select name="scope_type" value={scope} onChange={e => setScope(e.target.value)}>
          <option value="clinic">Entire clinic</option><option value="client">Client</option><option value="patient">Patient</option>
        </select></label>
        {scope === 'client' && <label>Client<select name="client_id" required defaultValue=""><option value="">Select a client</option>
          {subjects.map(subject => <option value={subject.id} key={subject.id}>{clientLabel(subject)}</option>)}
        </select></label>}
        {scope === 'patient' && <label>Patient<select name="patient_id" required defaultValue=""><option value="">Select a patient</option>
          {subjects.flatMap(subject => subject.patients.map(p => <option value={p.id} key={p.id}>{p.name} · {clientLabel(subject)}</option>))}
        </select></label>}
        <label>Case reference<input name="case_reference" required maxLength={120} /></label>
        <label>Reason<textarea name="reason" required rows={3} maxLength={3000} /></label>
      </>}
      {modal.kind === 'release' && <>
        <p className="muted clinical-body">Release {modal.hold.case_reference} for {modal.hold.subject_name}. Other active holds still apply.</p>
        <label>Release reason<textarea name="release_reason" required rows={3} maxLength={3000} /></label>
      </>}
      {modal.kind === 'incident' && <>
        <label>Title<input name="title" required defaultValue={incident?.title} maxLength={150} /></label>
        <div className="form-grid">
          <label>Category<select name="category" defaultValue={incident?.category}><Options values={incidentCategories} /></select></label>
          <label>Severity<select name="severity" defaultValue={incident?.severity ?? 'medium'}><Options values={severities} /></select></label>
          <label>Status<select name="status" defaultValue={incident?.status}><Options values={incidentStates} /></select></label>
          <label>Discovered at<input name="discovered_at" type="datetime-local" defaultValue={localTimestamp(incident?.discovered_at ?? null)} /></label>
        </div>
        <label>Summary<textarea name="summary" required rows={3} defaultValue={incident?.summary} maxLength={3000} /></label>
        <label>Affected scope<textarea name="affected_scope" rows={2} defaultValue={incident?.affected_scope} maxLength={3000} /></label>
        <label>Root cause<textarea name="root_cause" rows={2} defaultValue={incident?.root_cause} maxLength={3000} /></label>
        <label>Remediation<textarea name="remediation" rows={2} defaultValue={incident?.remediation} maxLength={3000} /></label>
        <div className="reminder-options"><label><input type="checkbox" name="regulatory_notification_required"
          defaultChecked={incident?.regulatory_notification_required} /> Regulatory notification required</label></div>
        <label>Regulatory notification sent at<input type="datetime-local" name="regulatory_notified_at"
          defaultValue={localTimestamp(incident?.regulatory_notified_at ?? null)} /></label>
      </>}
      {modal.kind === 'request' && <>
        <label>Client<select name="client_id" required defaultValue=""><option value="">Select a client</option>
          {subjects.map(subject => <option value={subject.id} key={subject.id}>{clientLabel(subject)}</option>)}
        </select></label>
        <div className="form-grid">
          <label>Request type<select name="request_type"><Options values={['export', 'deletion']} /></select></label>
          <label>Regulation<select name="regulation"><Options values={['ccpa', 'gdpr', 'other']} /></select></label>
          <label>Requester name<input name="requester_name" maxLength={150} /></label>
          <label>Requester email<input name="requester_email" type="email" maxLength={254} /></label>
        </div>
        <label>Due date<input name="due_at" type="date" /></label>
        <label>Notes<textarea name="notes" rows={3} maxLength={3000} /></label>
      </>}
      {modal.kind === 'delete' && <>
        <p className="clinical-body">Anonymize contact data for <strong>{requestClientLabel(modal.request, subjects)}</strong>? This cannot be undone.
          Active legal holds block the operation. Protected clinical, controlled-drug, and billing records are preserved.</p>
        <div className="reminder-options"><label><input type="checkbox" checked={verified}
          onChange={e => setVerified(e.target.checked)} required /> I verified the requester’s identity and authority.</label></div>
      </>}
      <Alert error={error} />
      <div className="dialog-actions">
        <button className="btn" type="button" onClick={close} disabled={busy}>Cancel</button>
        <button className={`btn ${modal.kind === 'delete' ? 'danger' : 'primary'}`} disabled={busy || (modal.kind === 'delete' && !verified)}>
          {submitLabel}</button>
      </div>
    </form>
  </Dialog>;
}

function downloadJson(id: string, data: Record<string, unknown>) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `subject-data-${id}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ComplianceScreen({ user }: { user: AuthUser }) {
  const [section, setSection] = useState<typeof sections[number]>('Checklist');
  const [data, setData] = useState<ComplianceOverview>();
  const [modal, setModal] = useState<Modal>();
  const [error, setError] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const edit = can(user, 'compliance.manage');
  useEffect(() => {
    const abort = new AbortController();
    complianceApi.overview(abort.signal).then(setData).catch(err => { if (!abort.signal.aborted) setError(errorText(err)); });
    return () => abort.abort();
  }, []);

  function open(next: Modal) {
    setDialogError('');
    setNotice('');
    setModal(next);
  }
  function close() { if (!busy) setModal(undefined); }
  async function save(action: () => Promise<unknown>, message: string) {
    setBusy(true); setError(''); setDialogError(''); setNotice('');
    try {
      await action();
      setModal(undefined);
      setNotice(message);
    } catch (err) {
      if (modal) setDialogError(errorText(err));
      else setError(errorText(err));
      if (modal?.kind !== 'delete') { setBusy(false); return; }
    }
    try { setData(await complianceApi.overview()); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  const policy = data?.retention_policy;
  const completed = data?.checklist_items.filter(item => item.status === 'complete' || item.status === 'not_applicable').length;
  return <section aria-label="Compliance & Privacy">
    <div className="page-head">
      <div><p className="eyebrow">ADMINISTRATION</p><h1>Compliance &amp; Privacy</h1>
        <p>Prepare for go-live, document compliance actions, and manage client data rights.</p></div>
      {policy && <span className="badge tone-green"><Icon name="shield" size={15} /> Jurisdiction: {policy.jurisdiction}</span>}
    </div>
    <nav className="chart-sections" aria-label="Compliance sections">
      {sections.map(value => <button type="button" key={value} className="btn" aria-current={section === value ? 'page' : undefined}
        disabled={busy} onClick={() => { setSection(value); setNotice(''); setError(''); }}>{value}</button>)}
    </nav>
    <Alert error={error} />
    {notice && <p className="muted" role="status">{notice}</p>}
    {!data && !error && <p className="muted" role="status">Loading compliance records…</p>}
    {data && section === 'Checklist' && <>
      <div className="panel outreach-panel">
        <div className="outreach-title"><div><h2>Pre-go-live checklist</h2>
          <p className="muted">{completed} of {data.checklist_items.length} items complete or not applicable.</p></div>
          {edit && <button className="btn primary" disabled={busy} onClick={() => open({ kind: 'check' })}>
            <Icon name="plus" size={16} /> Add checklist item</button>}</div>
        <progress className="compliance-progress" aria-label="Checklist progress" value={completed} max={data.checklist_items.length || 1} />
      </div>
      <div className="chart-summary-grid compliance-list">
        {data.checklist_items.map(item => <article className="panel chart-card outreach-form" key={item.id}>
          <div className="outreach-title"><span className="muted">{words(item.category)}</span><StateBadge value={item.status} /></div>
          <h2>{item.title}</h2><p className="clinical-body">{item.description}</p>
          {item.jurisdiction_note && <p className="muted clinical-body">Jurisdiction: {item.jurisdiction_note}</p>}
          {item.evidence && <p className="muted clinical-body">Evidence: {item.evidence}</p>}
          {item.reviewed_at && <p className="muted">Reviewed {day(item.reviewed_at)} by {item.reviewer_name}</p>}
          {edit && <button className="btn compact" disabled={busy} onClick={() => open({ kind: 'check', item })}>Review item</button>}
        </article>)}
      </div>
    </>}
    {data && policy && section === 'Retention Policies' && <div className="panel outreach-panel">
      <div><h2>Record retention</h2><p className="muted">Confirm these periods against local requirements before going live.
        Expiration does not automatically delete records or override legal holds or immutable record controls.</p></div>
      <div className="outreach-stats">
        <span>{data.retention_summary.clinical_visits} clinical visits</span>
        <span>{data.retention_summary.controlled_drug_entries} controlled-drug entries</span>
        <span>{data.retention_summary.invoices} invoices</span>
      </div>
      <PolicyForm key={JSON.stringify(policy)} policy={policy} edit={edit} busy={busy}
        onSave={input => void save(() => complianceApi.policy(input), 'Retention policy saved.')} />
    </div>}
    {data && section === 'Legal Holds' && <>
      <div className="panel outreach-panel"><div className="outreach-title"><div><h2>Legal hold register</h2>
        <p className="muted">{data.legal_holds.filter(hold => hold.status === 'active').length} active · Holds block anonymization for their scope.</p></div>
        {edit && <button className="btn primary" disabled={busy} onClick={() => open({ kind: 'place' })}>
          <Icon name="plus" size={16} /> Place legal hold</button>}</div></div>
      <div className="chart-summary compliance-list">
        {!data.legal_holds.length && <Empty>No legal holds recorded.</Empty>}
        {data.legal_holds.map(hold => <article className="panel chart-card outreach-form" key={hold.id}>
          <div className="outreach-title"><h2>{hold.case_reference} · {hold.subject_name}</h2><StateBadge value={hold.status} /></div>
          <p className="muted">{words(hold.scope_type)} hold · Placed {day(hold.placed_at)}</p><p className="clinical-body">{hold.reason}</p>
          {hold.released_at && <p className="clinical-body">Released {day(hold.released_at)}: {hold.release_reason}</p>}
          {edit && hold.status === 'active' && <button className="btn compact" disabled={busy}
            onClick={() => open({ kind: 'release', hold })}>Release hold</button>}
        </article>)}
      </div>
    </>}
    {data && section === 'Incident Log' && <>
      <div className="panel outreach-panel"><div className="outreach-title"><div><h2>Incident review log</h2>
        <p className="muted">Track investigation, remediation, and notification decisions.</p></div>
        {edit && <button className="btn primary" disabled={busy} onClick={() => open({ kind: 'incident' })}>
          <Icon name="plus" size={16} /> Report incident</button>}</div></div>
      <div className="chart-summary compliance-list">
        {!data.incidents.length && <Empty>No incidents reported.</Empty>}
        {data.incidents.map(incident => <article className="panel chart-card outreach-form" key={incident.id}>
          <div className="outreach-title"><h2>{incident.title}</h2><div className="actions">
            <StateBadge value={incident.severity} /><StateBadge value={incident.status} /></div></div>
          <p className="muted">{words(incident.category)} · Discovered {day(incident.discovered_at)} · Reported by {incident.reporter_name}</p>
          <p className="clinical-body">{incident.summary}</p>
          {incident.affected_scope && <p className="clinical-body">Affected scope: {incident.affected_scope}</p>}
          {incident.root_cause && <p className="clinical-body">Root cause: {incident.root_cause}</p>}
          {incident.remediation && <p className="clinical-body">Remediation: {incident.remediation}</p>}
          {incident.regulatory_notification_required && <p className="muted">Regulatory notification required
            {incident.regulatory_notified_at ? ` · Sent ${day(incident.regulatory_notified_at)}` : ' · Not yet recorded'}</p>}
          {incident.reviewed_at && <p className="muted">Reviewed {day(incident.reviewed_at)} by {incident.reviewer_name}</p>}
          {edit && <button className="btn compact" disabled={busy} onClick={() => open({ kind: 'incident', incident })}>Review incident</button>}
        </article>)}
      </div>
    </>}
    {data && section === 'Privacy Requests' && <>
      <div className="panel outreach-panel"><div className="outreach-title"><div><h2>Subject-data requests</h2>
        <p className="muted">Verify the requester’s identity and authority before generating or sharing an export, or executing anonymization.</p></div>
        {edit && <button className="btn primary" disabled={busy} onClick={() => open({ kind: 'request' })}>
          <Icon name="plus" size={16} /> New privacy request</button>}</div></div>
      <div className="chart-summary compliance-list">
        {!data.privacy_requests.length && <Empty>No privacy requests recorded.</Empty>}
        {data.privacy_requests.map(request => <article className="panel chart-card outreach-form" key={request.id}>
          <div className="outreach-title"><h2>{words(request.request_type)} · {request.client_name}</h2><StateBadge value={request.status} /></div>
          <p className="muted clinical-body">{requestClientLabel(request, data.subjects)}</p>
          <p className="muted">{words(request.regulation)} · Submitted {day(request.created_at)}
            {request.due_at && ` · Due ${day(request.due_at)}`}</p>
          {(request.requester_name || request.requester_email) && <p className="clinical-body">
            Requester: {[request.requester_name, request.requester_email].filter(Boolean).join(' · ')}</p>}
          {request.notes && <p className="clinical-body">{request.notes}</p>}
          {request.resolution_summary && <p className="clinical-body">{request.resolution_summary}</p>}
          {request.retained_exceptions.length > 0 && <div><strong>Retained exceptions</strong><ul>
            {request.retained_exceptions.map(exception => <li key={exception.category}>
              {words(exception.category)}: {exception.count} {exception.count === 1 ? 'record' : 'records'}
              {exception.retain_until && ` · Policy through ${day(exception.retain_until)}`}
              {exception.immutable_count > 0 && ` · ${exception.immutable_count} protected from changes`}
            </li>)}</ul></div>}
          {edit && request.request_type === 'export' && request.status !== 'denied' &&
            <button className="btn compact" disabled={busy} onClick={() => void save(async () => {
              downloadJson(request.id, await complianceApi.export(request.id));
            }, 'Subject-data export downloaded.')}>Download JSON export</button>}
          {edit && request.request_type === 'deletion' && ['submitted', 'in_review'].includes(request.status) &&
            <button className="btn compact" disabled={busy} onClick={() => open({ kind: 'delete', request })}>Execute anonymization</button>}
        </article>)}
      </div>
    </>}
    {modal && data && <ComplianceDialog modal={modal} subjects={data.subjects} busy={busy} error={dialogError} close={close} save={save} />}
  </section>;
}
