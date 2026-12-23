import { useEffect, useState, type FormEvent } from 'react';
import { claimTransitions, type InsuranceClaim, type InsurancePolicy, type InvoiceClaims } from '../shared/insurance.js';
import { api, can, errorText, formatDay, type AuthUser } from './api.js';
import { Alert, Dialog, formValues } from './ui.js';

type Patient = { id: string; name: string };
const policyPath = (patient: Patient) => 'patients/' + patient.id + '/insurance-policies';
const statusLabel = (status: string) => status[0].toUpperCase() + status.slice(1);

export function InsurancePoliciesDialog({ patient, user, close, changed }: {
  patient: Patient; user?: AuthUser; close: () => void; changed?: () => void;
}) {
  const [policies, setPolicies] = useState<InsurancePolicy[]>();
  const [editor, setEditor] = useState<InsurancePolicy | null>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = policyPath(patient);
  useEffect(() => {
    let current = true;
    api<InsurancePolicy[]>(path).then(value => { if (current) setPolicies(value); })
      .catch(cause => { if (current) setError(errorText(cause)); });
    return () => { current = false; };
  }, [path]);
  async function save(event: FormEvent<HTMLFormElement>) {
    const { insurer, policy_number, holder, starts_on, ends_on } = formValues(event);
    setError(''); setBusy(true);
    try {
      const row = await api<InsurancePolicy>(editor ? path + '/' + editor.id : path, editor ? 'PUT' : 'POST',
        { insurer, policy_number, holder, starts_on: starts_on || null, ends_on: ends_on || null, version: editor?.version });
      setPolicies(current => [...(current ?? []).filter(item => item.id !== row.id), row].sort((a, b) => a.insurer.localeCompare(b.insurer)));
      setEditor(undefined); changed?.();
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <Dialog title="Pet insurance policies" hint={patient.name} onClose={() => { if (!busy) close(); }}>
    <div className="billing-stack">
      <Alert error={error} />
      {policies?.length === 0 && <p>No policies recorded.</p>}
      {policies === undefined && !error && <p role="status">Loading policies…</p>}
      {policies?.map(policy => <section key={policy.id} className="billing-record">
        <header className="billing-record-head"><h3>{policy.insurer} · {policy.policy_number}</h3>
          {can(user, 'billing.write') && <button type="button" className="btn compact" disabled={busy}
            onClick={() => setEditor(policy)}>Edit policy</button>}
        </header>
        <dl className="billing-facts">
          {policy.holder && <div><dt>Policyholder</dt><dd>{policy.holder}</dd></div>}
          {policy.starts_on && <div><dt>Coverage starts</dt><dd>{formatDay(policy.starts_on)}</dd></div>}
          {policy.ends_on && <div><dt>Coverage ends</dt><dd>{formatDay(policy.ends_on)}</dd></div>}
        </dl>
        {!policy.starts_on && !policy.ends_on && <p className="muted">Coverage dates not recorded</p>}
      </section>)}
      {policies && can(user, 'billing.write') && editor === undefined &&
        <div><button type="button" className="btn primary" onClick={() => setEditor(null)}>Add policy</button></div>}
      {editor !== undefined && <form key={editor?.id ?? 'new'} onSubmit={save}>
        <fieldset className="billing-fields" disabled={busy}>
          <label>Insurer<input name="insurer" required maxLength={120} defaultValue={editor?.insurer} /></label>
          <label>Policy number<input name="policy_number" required maxLength={100} defaultValue={editor?.policy_number} /></label>
          <label>Policyholder<input name="holder" maxLength={100} defaultValue={editor?.holder} /></label>
          <label>Coverage starts<input type="date" name="starts_on" defaultValue={editor?.starts_on ?? ''} /></label>
          <label>Coverage ends<input type="date" name="ends_on" defaultValue={editor?.ends_on ?? ''} /></label>
        </fieldset>
        <div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={() => setEditor(undefined)}>Cancel</button>
          <button className="btn primary" disabled={busy}>Save policy</button></div>
      </form>}
    </div>
  </Dialog>;
}

export function InvoiceInsurance({ invoice, patientName, user, voided }: { invoice: string; patientName: string; user: AuthUser; voided: boolean }) {
  const [data, setData] = useState<InvoiceClaims>();
  const [revision, setRevision] = useState(0);
  const [showPolicies, setShowPolicies] = useState(false);
  const [editor, setEditor] = useState<InsuranceClaim>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = 'invoices/' + invoice + '/insurance-claims';
  const write = can(user, 'billing.write');
  const exportClaim = can(user, 'billing.read') && can(user, 'clinical.read') && can(user, 'clinical.export');
  useEffect(() => {
    let current = true;
    api<InvoiceClaims>(path).then(value => { if (current) { setData(value); setError(''); } })
      .catch(cause => { if (current) setError(errorText(cause)); });
    return () => { current = false; };
  }, [path, revision, voided]);
  const refresh = () => setRevision(current => current + 1);
  async function save(event: FormEvent<HTMLFormElement>, claim?: InsuranceClaim) {
    const values = formValues(event);
    setBusy(true); setError('');
    try {
      const row = claim
        ? await api<InsuranceClaim>(path + '/' + claim.id, 'PUT', { ...values, version: claim.version })
        : await api<InsuranceClaim>(path, 'POST', values);
      setData(current => current && ({ ...current, claims: claim ? current.claims.map(item => item.id === row.id ? row : item) : [...current.claims, row] }));
      setEditor(undefined);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const available = data?.policies.filter(policy => !data.claims.some(claim => claim.policy_id === policy.id)) ?? [];
  return <section className="detail-form billing-stack invoice-claims">
    <div className="billing-record-head"><div><h3>Pet insurance claims</h3>
      <p className="muted">Track external claims for this invoice. Claim status does not record payment on the invoice.</p></div>
      <button type="button" className="btn compact" disabled={!data} onClick={() => setShowPolicies(true)}>Pet insurance policies</button></div>
    <Alert error={error} />
    {data?.claims.length === 0 && <p className="muted">No claims recorded.</p>}
    {data?.claims.map(claim => <section key={claim.id} className="billing-record">
      <header className="billing-record-head">
        <div className="billing-inline"><h3>{claim.insurer} · {claim.policy_number}</h3>
          <span className="note-state">{statusLabel(claim.status)}</span></div>
        <div className="actions">
          {exportClaim && <a className="btn compact" href={'/api/v1/' + path + '/' + claim.id + '/form.pdf'}>Download claim form</a>}
          {write && <button type="button" className="btn compact" disabled={busy} onClick={() => setEditor(claim)}>Update claim</button>}
        </div>
      </header>
      {(claim.claim_reference || claim.notes) && <dl className="billing-facts">
        {claim.claim_reference && <div><dt>Claim reference</dt><dd>{claim.claim_reference}</dd></div>}
        {claim.notes && <div><dt>Notes</dt><dd className="clinical-body">{claim.notes}</dd></div>}
      </dl>}
    </section>)}
    {data && write && !voided && !data.voided && available.length > 0 && <form className="billing-inline invoice-claim-create" onSubmit={event => void save(event)}>
      <label>Policy for this visit<select name="policy_id" required defaultValue="">
        <option value="" disabled>Select a policy</option>{available.map(policy => <option key={policy.id} value={policy.id}>{policy.insurer} · {policy.policy_number}</option>)}
      </select></label>
      <button className="btn primary" disabled={busy}>Create claim</button>
    </form>}
    {write && data && !voided && !data.voided && !data.policies.length && <p className="muted">No policy covers the date of this visit.</p>}
    {editor && <Dialog title="Update insurance claim" hint={editor.insurer + ' · ' + editor.policy_number} onClose={() => { if (!busy) setEditor(undefined); }}>
      <Alert error={error} />
      <form onSubmit={event => void save(event, editor)}>
        <fieldset className="billing-fields" disabled={busy}>
          <label>Status<select name="status" defaultValue={editor.status}>
            {[editor.status, ...claimTransitions[editor.status]].map(status => <option key={status} value={status}>{statusLabel(status)}</option>)}
          </select></label>
          <label>Claim reference<input name="claim_reference" maxLength={120} defaultValue={editor.claim_reference} /></label>
          <label>Notes<textarea name="notes" maxLength={2000} defaultValue={editor.notes} /></label>
        </fieldset>
        <div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={() => setEditor(undefined)}>Cancel</button>
          <button className="btn primary" disabled={busy}>Save claim</button></div>
      </form>
    </Dialog>}
    {showPolicies && data && <InsurancePoliciesDialog patient={{ id: data.patient_id, name: patientName }}
      user={user} close={() => setShowPolicies(false)} changed={refresh} />}
  </section>;
}
