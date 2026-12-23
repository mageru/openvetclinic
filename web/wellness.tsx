import { useEffect, useState, type FormEvent } from 'react';
import { depositMethods, type CatalogItem } from '../shared/billing.js';
import type { WellnessEnrollment, WellnessPlan } from '../shared/wellness.js';
import { api, can, errorText, formatDay, methods, money, positiveMinor, type AuthUser, type Clinic, type Patient } from './api.js';
import { Alert, Dialog, formValues } from './ui.js';

export function WellnessPlansScreen({ user, clinic }: { user: AuthUser; clinic: Clinic }) {
  const [plans, setPlans] = useState<WellnessPlan[]>();
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [editing, setEditing] = useState(false);
  const [services, setServices] = useState([1]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const manage = can(user, 'catalog.manage') && can(user, 'catalog.read');
  useEffect(() => {
    let current = true;
    Promise.all([api<WellnessPlan[]>('wellness-plans'), manage ? api<CatalogItem[]>('catalog') : Promise.resolve([])])
      .then(([tiers, items]) => { if (current) { setPlans(tiers); setCatalog(items.filter(item => item.active && item.kind === 'service')); } })
      .catch(cause => { if (current) setError(errorText(cause)); });
    return () => { current = false; };
  }, [manage]);
  async function save(event: FormEvent<HTMLFormElement>) {
    const { name, price, term_days, species, renewal_terms, cancellation_terms, ...fields } = formValues(event);
    const price_minor = /^(0+)(\.0{1,2})?$/.test(price) ? 0 : positiveMinor(price);
    if (price_minor === null) { setError('Enter a price with up to two decimal places.'); return; }
    setBusy(true); setError('');
    try {
      const plan = await api<WellnessPlan>('wellness-plans', 'POST', { name, price_minor, term_days: Number(term_days), species,
        renewal_terms, cancellation_terms, services: services.map(key => ({ item_id: fields['service_' + key], quantity: Number(fields['quantity_' + key]) })) });
      setPlans(current => [...(current ?? []), plan]); setEditing(false);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  async function archive(plan: WellnessPlan) {
    setBusy(true); setError('');
    try {
      await api('wellness-plans/' + plan.id + '/archive', 'PUT');
      setPlans(current => current?.map(row => row.id === plan.id ? { ...row, active: false } : row));
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <div className="billing-stack">
    <section className="panel">
      <div className="panel-head"><div><h2>Wellness plan tiers</h2>
        <p>Clinic memberships cover included services for a fixed term. They are not pet insurance.</p></div>
        {manage && <button type="button" className="btn primary" disabled={!catalog.length || busy} onClick={() => { setServices([1]); setError(''); setEditing(true); }}>Add plan tier</button>}
      </div>
      <Alert error={editing ? '' : error} />
      {manage && plans && !catalog.length && <p>Add an active service to the price catalog before creating a plan.</p>}
      {plans?.length === 0 && <p>No wellness plans have been configured.</p>}
      {plans && plans.length > 0 && <div className="table-scroll"><table>
        <thead><tr><th>Tier</th><th>Price &amp; term</th><th>Included services</th><th>Renewal &amp; cancellation</th>{manage && <th>Actions</th>}</tr></thead>
        <tbody>{plans.map(plan => <tr key={plan.id}><td><strong>{plan.name}</strong><small className="price-source">{plan.active ? 'Active' : 'Archived'} · {plan.species || 'All species'}</small></td>
          <td>{money(plan.price_minor, clinic.currency)} / {plan.term_days} days</td>
          <td>{plan.services.map(service => <div key={service.item_id}>{service.quantity} × {service.description}</div>)}</td>
          <td><strong>Renewal:</strong> {plan.renewal_terms}<br /><strong>Cancellation:</strong> {plan.cancellation_terms}</td>
          {manage && <td>{plan.active && <button type="button" className="btn compact" disabled={busy} onClick={() => void archive(plan)}>Archive tier</button>}</td>}</tr>)}</tbody>
      </table></div>}
    </section>
    {editing && <Dialog title="Add wellness plan tier" hint="Archiving a tier stops new enrollment without changing existing memberships."
      onClose={() => { if (!busy) setEditing(false); }}>
      <Alert error={error} />
      <form className="billing-stack" onSubmit={save}>
        <fieldset className="billing-fields" disabled={busy}>
          <label>Tier name<input name="name" required maxLength={80} /></label>
          <label>Price ({clinic.currency})<input name="price" inputMode="decimal" required /></label>
          <label>Term in days<input name="term_days" type="number" min="1" max="3650" required /></label>
          <label>Eligible species (optional)<input name="species" maxLength={50} placeholder="All species" /></label>
          <label>Renewal terms<textarea name="renewal_terms" required maxLength={500} /></label>
          <label>Cancellation terms<textarea name="cancellation_terms" required maxLength={500} /></label>
        </fieldset>
        <fieldset className="billing-stack" disabled={busy}><legend>Included services</legend>
          {services.map((key, index) => <div className="billing-inline" key={key}>
            <label>Service {index + 1}<select name={'service_' + key} required defaultValue="">
              <option value="" disabled>Choose a service</option>
              {catalog.map(item => <option key={item.id} value={item.id}>{item.code} · {item.description}</option>)}
            </select></label>
            <label>Included units {index + 1}<input name={'quantity_' + key} type="number" min="1" max="999" defaultValue="1" required /></label>
            {services.length > 1 && <button type="button" className="btn compact"
              onClick={() => setServices(current => current.filter(row => row !== key))}>Remove service {index + 1}</button>}
          </div>)}
          <div><button type="button" className="btn" disabled={services.length >= Math.min(50, catalog.length)}
            onClick={() => setServices(current => [...current, Math.max(...current) + 1])}>Add another service</button></div>
        </fieldset>
        <div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
          <button className="btn primary" disabled={busy}>Save plan tier</button></div>
      </form>
    </Dialog>}
  </div>;
}

export function WellnessEnrollmentDialog({ patient, owner, clinic, user, close }: {
  patient: Patient; owner: { id: string; name: string }; clinic: Clinic; user?: AuthUser; close: () => void;
}) {
  const [data, setData] = useState<WellnessEnrollment[]>();
  const [plans, setPlans] = useState<WellnessPlan[]>([]);
  const [planId, setPlanId] = useState('');
  const [editor, setEditor] = useState<{ enrollment: WellnessEnrollment; action: 'cancel' | 'payment' | 'refund' }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = 'patients/' + patient.id + '/wellness-enrollments';
  const write = can(user, 'billing.write');
  useEffect(() => {
    let current = true;
    Promise.all([api<WellnessEnrollment[]>(path), write ? api<WellnessPlan[]>('wellness-plans') : Promise.resolve([])])
      .then(([rows, tiers]) => { if (current) { setData(rows); setPlans(tiers); } })
      .catch(cause => { if (current) setError(errorText(cause)); });
    return () => { current = false; };
  }, [path, write]);
  async function update(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    setBusy(true); setError('');
    try {
      if (!editor) {
        await api(path, 'POST', { plan_id: planId, owner_id: owner.id, consent_name: values.consent_name,
          owner_consented: values.owner_consented === 'on' });
      } else if (editor.action === 'cancel') {
        await api(path + '/' + editor.enrollment.id + '/cancel', 'PUT', { reason: values.reason });
      } else {
        const amount_minor = positiveMinor(values.amount);
        if (amount_minor === null) throw new Error('Enter a positive amount with up to two decimal places.');
        await api(path + '/' + editor.enrollment.id + '/transactions', 'POST',
          { kind: editor.action, amount_minor, method: values.method, reference: values.reference });
      }
      setEditor(undefined); setPlanId('');
      setData(await api<WellnessEnrollment[]>(path));
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const eligible = plans.filter(plan => plan.active && (!plan.species || plan.species.toLowerCase() === patient.species.toLowerCase()));
  const selected = eligible.find(plan => plan.id === planId);
  return <Dialog title="Wellness plan enrollment" hint={patient.name + ' · ' + owner.name} onClose={() => { if (!busy) close(); }}>
    <div className="billing-stack">
      <Alert error={error} />
      {data === undefined && !error && <p role="status">Loading enrollments…</p>}
      {data?.length === 0 && <p>No wellness plan enrollments.</p>}
      {data?.map(row => {
        const net = row.transactions.reduce((sum, entry) => sum + (entry.kind === 'payment' ? entry.amount_minor : -entry.amount_minor), 0);
        return <section key={row.id} className="billing-record">
          <header className="billing-record-head"><h3>{row.plan.name}</h3>
            <span className={row.status === 'active' ? 'badge badge-confirmed' : 'badge'}>{row.status === 'active' ? 'Active' : row.status === 'expired' ? 'Expired' : 'Cancelled'}</span></header>
          <dl className="billing-facts">
            <div><dt>Starts</dt><dd>{formatDay(row.starts_on)}</dd></div>
            <div><dt>Expires</dt><dd>{formatDay(row.ends_on)}</dd></div>
            <div><dt>Owner consent</dt><dd>{row.consent_name}</dd></div>
            {row.cancellation_reason && <div className="billing-facts-wide"><dt>Cancellation reason</dt><dd>{row.cancellation_reason}</dd></div>}
          </dl>
          {row.client_id !== owner.id && <p className="muted">Previous owner’s enrollment; benefits do not transfer.</p>}
          <div className="billing-record-section">
            <h3>Included services</h3>
            <dl className="billing-facts benefit-balances">{row.services.map(service => <div key={service.item_id}>
              <dt>{service.description}</dt><dd>{service.remaining} of {service.quantity} remaining</dd>
            </div>)}</dl>
          </div>
          <div className="billing-record-section">
            <h3>Plan payments</h3>
            <dl className="billing-facts">
              <div><dt>Plan price</dt><dd>{money(row.plan.price_minor, clinic.currency)}</dd></div>
              <div><dt>Net plan payments</dt><dd>{money(net, clinic.currency)}</dd></div>
            </dl>
            {row.transactions.length > 0 && <div className="table-scroll"><table className="billing-record-table" aria-label="Plan payment history">
              <thead><tr><th scope="col">Transaction</th><th scope="col">Amount</th><th scope="col">Reference</th></tr></thead>
              <tbody>{row.transactions.map(entry => <tr key={entry.id}>
                <td><strong>{entry.kind === 'payment' ? 'Payment' : 'Refund'}</strong><small>{methods[entry.method as keyof typeof methods]}</small></td>
                <td>{money(entry.amount_minor, clinic.currency)}</td><td>{entry.reference}</td>
              </tr>)}</tbody>
            </table></div>}
          </div>
          {write && <div className="billing-inline">
            {row.status !== 'cancelled' && net < row.plan.price_minor && <button type="button" className="btn compact" disabled={busy}
              onClick={() => setEditor({ enrollment: row, action: 'payment' })}>Record plan payment</button>}
            {can(user, 'billing.refund') && net > 0 && <button type="button" className="btn compact" disabled={busy}
              onClick={() => setEditor({ enrollment: row, action: 'refund' })}>Record plan refund</button>}
            {row.status === 'active' && <button type="button" className="btn compact" disabled={busy}
              onClick={() => setEditor({ enrollment: row, action: 'cancel' })}>Cancel enrollment</button>}
          </div>}
          {editor?.enrollment.id === row.id && <form key={editor.action} onSubmit={update}>
            <fieldset className="billing-fields" disabled={busy}>
              {editor.action === 'cancel' ? <label>Cancellation reason<textarea name="reason" required maxLength={500} /></label> : <>
                <label>Amount ({clinic.currency})<input name="amount" inputMode="decimal" required /></label>
                <label>Method<select name="method">{depositMethods.map(method => <option key={method} value={method}>{methods[method]}</option>)}</select></label>
                <label>Receipt reference or reason<input name="reference" required maxLength={160} /></label>
              </>}
            </fieldset>
            <div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={() => setEditor(undefined)}>Back</button>
              <button className="btn primary" disabled={busy}>{editor.action === 'cancel' ? 'Confirm cancellation' : 'Save ' + editor.action}</button></div>
          </form>}
        </section>;
      })}
      {write && !editor && data && patient.status === 'active' && !data.some(row => row.status === 'active' && row.client_id === owner.id) && <>
        {eligible.length ? <form className="billing-stack" onSubmit={update}>
          <fieldset className="billing-stack" disabled={busy}>
            <label>Plan tier<select value={planId} onChange={event => setPlanId(event.target.value)} required>
              <option value="">Choose a plan</option>{eligible.map(plan => <option key={plan.id} value={plan.id}>{plan.name} · {money(plan.price_minor, clinic.currency)}</option>)}
            </select></label>
            {selected && <>
              <dl className="billing-facts">
                <div><dt>Term</dt><dd>{selected.term_days} days</dd></div>
                <div className="billing-facts-wide"><dt>Renewal</dt><dd>{selected.renewal_terms}</dd></div>
                <div className="billing-facts-wide"><dt>Cancellation</dt><dd>{selected.cancellation_terms}</dd></div>
              </dl>
              <label>Consenting owner name<input name="consent_name" defaultValue={owner.name} maxLength={100} required /></label>
              <label className="billing-check"><input type="checkbox" name="owner_consented" required /> Owner agreed to the plan and its terms.</label>
              <div><button className="btn primary">Enroll patient</button></div>
            </>}
          </fieldset>
        </form> : <p className="muted">No active tier covers this species.</p>}
      </>}
    </div>
  </Dialog>;
}
