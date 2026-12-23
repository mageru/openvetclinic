import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { agingBuckets, agingLabels, collectionsChannels, paymentPlanCadences, type CollectionsEntry, type LateFee, type LateFeePolicy,
  type PaymentPlan, type ReceivableClient, type Receivables } from '../shared/ar.js';
import { api, can, download, errorText, formatDay, money, type AuthUser, type Clinic } from './api.js';
import { ReportNavigation } from './reports.js';
import { Alert, Empty, formValues } from './ui.js';

const minor = (value: string) => Math.round(Number(value) * 100);

function FeePolicySettings({ policy, canWrite, currency, onSave }: {
  policy?: LateFeePolicy; canWrite: boolean; currency: string; onSave: (policy: LateFeePolicy) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [type, setType] = useState<LateFeePolicy['fee_type']>('flat');
  useEffect(() => { if (policy) setType(policy.fee_type); }, [policy]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    const fields = formValues(event);
    setBusy(true); setError(''); setStatus('');
    try {
      onSave(await api<LateFeePolicy>('ar/late-fee-policy', 'PUT', {
        enabled: Boolean(fields.enabled), grace_days: Number(fields.grace_days), fee_type: type,
        flat_fee_minor: type === 'flat' ? minor(fields.flat_amount) : Number(policy?.flat_fee_minor ?? 0),
        monthly_interest_bps: type === 'percent' ? minor(fields.monthly_rate) : policy?.monthly_interest_bps ?? 0,
      }));
      setStatus('Late fee policy saved.');
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  return <section className="panel" aria-label="Late Fee & Interest Policy">
    <div className="panel-head"><div><h2>Late Fee &amp; Interest Policy</h2>
      <p>Staff can apply the policy to open invoices past the grace period. Fees are not charged automatically.</p></div></div>
    <Alert error={error} />
    {status && <p className="workflow-body" role="status">{status}</p>}
    {policy && (canWrite ? <form className="detail-form" onSubmit={submit}>
      <div className="billing-inline">
        <label className="billing-check"><input name="enabled" type="checkbox" defaultChecked={policy.enabled} /> Enable policy</label>
        <label>Grace days<input name="grace_days" type="number" min="0" max="365" required defaultValue={policy.grace_days} /></label>
        <label>Fee type<select value={type} onChange={event => setType(event.target.value as LateFeePolicy['fee_type'])}>
          <option value="flat">Flat fee</option><option value="percent">Monthly interest</option>
        </select></label>
        {type === 'flat' ? <label>Flat amount ({currency})<input key="flat" name="flat_amount" type="number" step="0.01" min="0"
          max="100000000000" required defaultValue={Number(policy.flat_fee_minor) / 100} /></label>
          : <label>Monthly rate (%)<input key="percent" name="monthly_rate" type="number" step="0.01" min="0"
            max="100" required defaultValue={policy.monthly_interest_bps / 100} /></label>}
      </div>
      <div><button className="btn primary" disabled={busy}>Save late fee policy</button></div>
    </form> : <p className="workflow-body">{policy.enabled ? `${policy.grace_days}-day grace period · ${policy.fee_type === 'flat'
      ? money(policy.flat_fee_minor, currency) + ' flat fee' : policy.monthly_interest_bps / 100 + '% monthly interest'}` : 'Policy disabled.'}</p>)}
  </section>;
}

function InvoicePicker({ client }: { client: ReceivableClient }) {
  return <label>Link to invoice<select name="invoice_id">
    <option value="">Client balance (no specific invoice)</option>
    {client.open_invoices.map(invoice => <option key={invoice.id} value={invoice.id}>Invoice #{invoice.invoice_number}</option>)}
  </select></label>;
}

function ClientPaymentTerms({ client, path, canWrite, policy, today, currency, onChange }: {
  client: ReceivableClient; path: string; canWrite: boolean; policy?: LateFeePolicy; today: string; currency: string; onChange: () => void;
}) {
  const [plans, setPlans] = useState<PaymentPlan[]>();
  const [fees, setFees] = useState<LateFee[]>();
  const [paying, setPaying] = useState('');
  const [waiving, setWaiving] = useState('');
  const [feeSource, setFeeSource] = useState<'policy' | 'custom'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const format = (amount: string) => money(amount, currency);
  const source = feeSource ?? (policy?.enabled ? 'policy' : 'custom');

  useEffect(() => {
    let current = true;
    Promise.all([api<PaymentPlan[]>(path + '/payment-plans'), api<LateFee[]>(path + '/late-fees')])
      .then(([plans, fees]) => { if (current) { setPlans(plans); setFees(fees); } })
      .catch(err => { if (current) setError(errorText(err)); });
    return () => { current = false; };
  }, [path]);

  async function act(operation: () => Promise<void>, message: string) {
    setBusy(true); setError(''); setStatus('');
    try { await operation(); setStatus(message); onChange(); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  function showPlan(plan: PaymentPlan) {
    setPlans(list => list?.some(item => item.id === plan.id) ?
      list.map(item => item.id === plan.id ? plan : item) : [plan, ...(list ?? [])]);
  }

  function showFee(fee: LateFee) {
    setFees(list => list?.some(item => item.id === fee.id) ?
      list.map(item => item.id === fee.id ? fee : item) : [fee, ...(list ?? [])]);
  }

  return <>
    <Alert error={error} />
    {status && <p role="status">{status}</p>}
    <section className="panel" aria-label="Payment plans">
      <div className="panel-head"><div><h2>Payment plans</h2><p>Track installments for an invoice or the client balance.</p></div></div>
      {plans && canWrite && <form className="detail-form" onSubmit={event => {
        const form = event.currentTarget;
        const fields = formValues(event);
        void act(async () => {
          showPlan(await api<PaymentPlan>(path + '/payment-plans', 'POST', {
            title: fields.title || undefined, invoice_id: fields.invoice_id || null, total_minor: minor(fields.total),
            installment_count: Number(fields.count), cadence: fields.cadence, start_date: fields.start_date, notes: fields.notes,
          }));
          form.reset();
        }, 'Payment plan created.');
      }}>
        <div className="billing-inline">
          <label>Plan name<input name="title" maxLength={120} placeholder="Payment plan" /></label>
          <InvoicePicker client={client} />
          <label>Plan total ({currency})<input name="total" type="number" min="0.01" max="100000000000" step="0.01" required /></label>
          <label>Installments<input name="count" type="number" min="2" max="60" defaultValue="2" required /></label>
          <label>Cadence<select name="cadence" defaultValue="monthly">{paymentPlanCadences.map(cadence =>
            <option key={cadence} value={cadence}>{cadence[0].toUpperCase() + cadence.slice(1)}</option>)}</select></label>
          <label>First due date<input name="start_date" type="date" defaultValue={today} required /></label>
        </div>
        <label>Plan notes<textarea name="notes" maxLength={2000} /></label>
        <div><button className="btn primary" disabled={busy}>Create payment plan</button></div>
      </form>}
      {!plans && !error && <p className="workflow-body" role="status">Loading payment plans…</p>}
      {plans?.length === 0 && <Empty>No payment plans yet.</Empty>}
      {plans?.map(plan => <div key={plan.id}>
        <div className="panel-head"><div><h3>{plan.title} <span className="badge">{plan.status}</span></h3>
          <p>{format(plan.total_minor)} · {plan.installment_count} installments · {plan.cadence}
            {plan.invoice_id && ' · Linked invoice'}</p>{plan.notes && <p>{plan.notes}</p>}</div>
          {canWrite && plan.status === 'active' && <button className="btn" disabled={busy} onClick={() => {
            if (window.confirm('Cancel this payment plan? Already recorded installments will be kept.')) {
              void act(async () => showPlan(await api<PaymentPlan>('ar/payment-plans/' + plan.id + '/cancel', 'PATCH')), 'Payment plan canceled.');
            }
          }}>Cancel plan</button>}
        </div>
        <div className="table-scroll"><table aria-label={'Installments for ' + plan.title}>
          <thead><tr><th>#</th><th>Due date</th><th>Amount</th><th>Paid</th><th>Status</th>{canWrite && <th>Actions</th>}</tr></thead>
          <tbody>{plan.installments.map(item => {
            const remaining = BigInt(item.amount_minor) - BigInt(item.paid_minor);
            return <tr key={item.id}><td>{item.installment_number}</td><td>{formatDay(item.due_date)}</td>
              <td>{format(item.amount_minor)}</td><td>{format(item.paid_minor)}</td>
              <td>{!remaining ? 'Paid' : plan.status === 'canceled' ? 'Canceled' : item.due_date < today ? 'Overdue' :
                item.paid_minor !== '0' ? 'Partially paid' : 'Upcoming'}</td>
              {canWrite && <td>{remaining > 0n && plan.status === 'active' && (paying === item.id ? <form onSubmit={event => {
                const fields = formValues(event);
                void act(async () => {
                  showPlan(await api<PaymentPlan>(`ar/payment-plans/${plan.id}/installments/${item.id}/pay`, 'POST', {
                    amount_minor: minor(fields.amount), payment_reference: fields.reference,
                  }));
                  setPaying('');
                }, 'Installment payment recorded.');
              }}>
                <p className="muted">Record an existing payment; this does not charge the client or post to the invoice.</p>
                <label>Payment amount ({currency})<input name="amount" type="number" step="0.01" min="0.01"
                  max={Number(remaining) / 100} defaultValue={Number(remaining) / 100} required /></label>
                <label>Payment reference<input name="reference" maxLength={120} /></label>
                <div className="actions"><button className="btn primary" disabled={busy}>Record payment</button>
                  <button className="btn" type="button" disabled={busy} onClick={() => setPaying('')}>Cancel</button></div>
              </form> : <button className="btn compact" disabled={busy} aria-label={`Pay installment ${item.installment_number}`}
                onClick={() => setPaying(item.id)}>Pay</button>)}</td>}
            </tr>;
          })}</tbody>
        </table></div>
      </div>)}
    </section>
    <section className="panel" aria-label="Late fees and waivers">
      <div className="panel-head"><div><h2>Late fees &amp; waivers</h2><p>Outstanding: {format(client.late_fees_due_minor)}</p></div></div>
      {fees && canWrite && <form className="detail-form" onSubmit={event => {
        const form = event.currentTarget;
        const fields = formValues(event);
        void act(async () => {
          showFee(await api<LateFee>(path + '/late-fees', 'POST', {
            invoice_id: fields.invoice_id || null, reason: fields.reason,
            ...(source === 'custom' ? { amount_minor: minor(fields.amount), fee_type: fields.fee_type } : {}),
          }));
          form.reset();
        }, 'Late fee assessed.');
      }}>
        <div className="billing-inline">
          <label>Assessment source<select value={source} onChange={event => setFeeSource(event.target.value as typeof source)}>
            <option value="policy" disabled={!policy?.enabled}>Use configured policy</option><option value="custom">Custom amount</option>
          </select></label>
          <InvoicePicker client={client} />
          {source === 'custom' && <>
            <label>Custom fee type<select name="fee_type"><option value="flat">Flat fee</option><option value="percent">Interest</option></select></label>
            <label>Fee amount ({currency})<input name="amount" type="number" step="0.01" min="0.01" max="100000000000" required /></label>
          </>}
        </div>
        <label>Assessment reason<input name="reason" maxLength={2000} /></label>
        <div><button className="btn primary" disabled={busy || (source === 'policy' && !policy?.enabled)}>Assess late fee</button></div>
      </form>}
      {!fees && !error && <p className="workflow-body" role="status">Loading late fees…</p>}
      {fees && (fees.length ? <div className="table-scroll"><table>
        <thead><tr><th>Assessed</th><th>Type</th><th>Amount</th><th>Reason</th><th>Status</th><th>Waiver</th>{canWrite && <th>Actions</th>}</tr></thead>
        <tbody>{fees.map(fee => <tr key={fee.id}>
          <td>{formatDay(fee.assessed_on)}<small>{fee.assessed_by_name}</small></td>
          <td>{fee.fee_type === 'flat' ? 'Flat fee' : 'Interest'}</td><td>{format(fee.amount_minor)}</td>
          <td>{fee.reason || '—'}</td><td>{fee.status}</td>
          <td>{fee.waiver_reason || '—'}{fee.waived_at && <small>{fee.waived_by_name} · {new Date(fee.waived_at).toLocaleDateString()}</small>}</td>
          {canWrite && <td>{fee.status === 'assessed' && (waiving === fee.id ? <form onSubmit={event => {
            const { reason } = formValues(event);
            void act(async () => {
              showFee(await api<LateFee>('ar/late-fees/' + fee.id + '/waive', 'POST', { reason }));
              setWaiving('');
            }, 'Late fee waived.');
          }}>
            <label>Waiver reason<input name="reason" required maxLength={2000} /></label>
            <div className="actions"><button className="btn primary" disabled={busy}>Confirm waiver</button>
              <button className="btn" type="button" disabled={busy} onClick={() => setWaiving('')}>Cancel</button></div>
          </form> : <div className="actions">
            <button className="btn compact" disabled={busy} onClick={() => {
              if (window.confirm('Mark this fee as paid? This records an existing payment and does not charge the client.')) {
                void act(async () => showFee(await api<LateFee>('ar/late-fees/' + fee.id + '/pay', 'POST')), 'Late fee marked paid.');
              }
            }}>Mark paid</button>
            <button className="btn compact" disabled={busy} onClick={() => setWaiving(fee.id)}>Waive</button>
          </div>)}</td>}
        </tr>)}</tbody>
      </table></div> : <Empty>No late fees assessed yet.</Empty>)}
    </section>
  </>;
}

function ClientFollowUps({ client, user, path, onChange }: {
  client: ReceivableClient; user: AuthUser; path: string; onChange: () => void;
}) {
  const [entries, setEntries] = useState<CollectionsEntry[]>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    api<CollectionsEntry[]>(path + '/collections')
      .then(rows => { if (active) setEntries(rows); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [path]);
  return <section className="panel" aria-label="Collections follow-up log">
    <div className="panel-head"><div><h2>Collections follow-up log</h2><p>{client.name}</p></div></div>
    <Alert error={error} />
    {!entries && !error && <p role="status">Loading follow-ups…</p>}
    {entries && (entries.length ? <div className="table-scroll"><table>
      <thead><tr><th>Date</th><th>Staff</th><th>Channel</th><th>Outcome</th><th>Note</th><th>Next follow-up</th></tr></thead>
      <tbody>{entries.map(entry => <tr key={entry.id}>
        <td><time dateTime={entry.recorded_at}>{new Date(entry.recorded_at).toLocaleString()}</time></td>
        <td>{entry.actor_name}</td><td>{entry.channel}</td><td>{entry.outcome}</td><td>{entry.note}</td>
        <td>{entry.next_follow_up_on ? formatDay(entry.next_follow_up_on) : '—'}</td>
      </tr>)}</tbody>
    </table></div> : <Empty>No follow-ups logged yet.</Empty>)}
    {entries && can(user, 'billing.write') && <form className="detail-form" onSubmit={async event => {
      const form = event.currentTarget;
      const { channel, outcome, note, next_follow_up_on } = formValues(event);
      setSaving(true); setError('');
      try {
        const entry = await api<CollectionsEntry>(path + '/collections', 'POST', { channel, outcome, note, next_follow_up_on: next_follow_up_on || null });
        setEntries(list => [entry, ...(list ?? [])]); form.reset(); onChange();
      } catch (err) { setError(errorText(err)); }
      finally { setSaving(false); }
    }}>
      <div className="billing-inline">
        <label>Channel<select name="channel">{collectionsChannels.map(channel => <option key={channel}>{channel}</option>)}</select></label>
        <label>Outcome<input name="outcome" maxLength={120} required /></label>
        <label>Next follow-up<input name="next_follow_up_on" type="date" /></label>
      </div>
      <label>Note<textarea name="note" maxLength={2000} required /></label>
      <div><button className="btn primary" disabled={saving}>{saving ? 'Saving…' : 'Log follow-up'}</button></div>
    </form>}
  </section>;
}

export function ReceivablesScreen({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  const [bucket, setBucket] = useState('');
  const [collectionsOnly, setCollectionsOnly] = useState(false);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ path: string; data: Receivables }>();
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [status, setStatus] = useState('');
  const [policy, setPolicy] = useState<LateFeePolicy>();
  const [policyError, setPolicyError] = useState('');
  const refresh = () => setRevision(value => value + 1);
  const query = new URLSearchParams({ collections_only: String(collectionsOnly) });
  if (bucket) query.set('bucket', bucket);
  const path = 'ar/aging?' + query;
  const data = result?.path === path ? result.data : undefined;
  const client = data?.clients.find(row => row.id === selected);
  const clientPath = 'ar/clients/' + selected;
  const canWrite = can(user, 'billing.write');
  const canRead = can(user, 'billing.read');
  const formatAmount = (amount: string) => money(amount, data?.currency ?? clinic.currency);

  useEffect(() => {
    if (!canRead) return;
    let active = true;
    api<LateFeePolicy>('ar/late-fee-policy').then(value => { if (active) setPolicy(value); })
      .catch(err => { if (active) setPolicyError(errorText(err)); });
    return () => { active = false; };
  }, [canRead]);

  useEffect(() => {
    let active = true;
    setLoadError('');
    api<Receivables>(path).then(data => { if (active) setResult({ path, data }); })
      .catch(err => { if (active) setLoadError(errorText(err)); });
    return () => { active = false; };
  }, [path, revision]);

  async function act(operation: () => Promise<unknown>, success: string) {
    setBusy(true); setActionError(''); setStatus('');
    try { await operation(); setStatus(success); refresh(); }
    catch (err) { setActionError(errorText(err)); }
    finally { setBusy(false); }
  }

  return <div className="billing-stack reports-page">
    <header className="page-head"><div><div className="eyebrow">CLINIC REPORTING</div>
      <h1>Accounts Receivable</h1><p>Review open balances, send statements and track payment plans and collections.</p></div></header>
    <ReportNavigation active="ar" user={user} />
    <Alert error={loadError || actionError || policyError} />
    {status && <p role="status">{status}</p>}
    <section className="metrics dashboard-metrics" aria-label="Clinic-wide aging totals">
      {[...agingLabels, 'Total AR'].map((label, index) => <div className="panel metric" key={label}>
        <strong>{data ? formatAmount(index === agingBuckets.length ? data.total_due_minor : data.buckets_minor[index]) : '—'}</strong>
        <span>{label}</span>
      </div>)}
    </section>
    {canRead && <FeePolicySettings policy={policy} canWrite={canWrite} currency={clinic.currency} onSave={setPolicy} />}
    <section className="panel">
      <div className="panel-head"><div><h2>Client balances</h2>
        <p>Aged from the original invoice date{data && ' as of ' + formatDay(data.as_of_date)}.</p></div></div>
      <div className="detail-form billing-inline">
        <label>Age bucket<select value={bucket} onChange={event => { setBucket(event.target.value); setSelected(''); }}>
          <option value="">All buckets</option>
          {agingBuckets.map((key, index) => <option value={key} key={key}>{agingLabels[index]}</option>)}
        </select></label>
        <label className="billing-check"><input type="checkbox" checked={collectionsOnly}
          onChange={event => { setCollectionsOnly(event.target.checked); setSelected(''); }} /> Collections flagged only</label>
      </div>
      {!data && !loadError && <p role="status">Loading client balances…</p>}
      {data && (data.clients.length ? <div className="table-scroll"><table>
        <thead><tr><th>Client</th>{agingLabels.map(label => <th key={label}>{label}</th>)}<th>Open balance</th>
          <th>Available credit</th><th>Payment plans</th><th>Late fees due</th><th>Last statement</th><th>Next follow-up</th><th>Actions</th></tr></thead>
        <tbody>{data.clients.map(row => <tr key={row.id}>
          <td><strong>{row.name}</strong>{row.collections_flag && <div>Collections flagged</div>}</td>
          {row.buckets_minor.map((amount, index) => <td key={index}>{formatAmount(amount)}</td>)}
          <td>{formatAmount(row.total_due_minor)}</td><td>{formatAmount(row.available_credit_minor)}</td>
          <td>{row.active_plan_count || '—'}{row.next_installment_due_on && <small>Next due {formatDay(row.next_installment_due_on)}</small>}</td>
          <td>{formatAmount(row.late_fees_due_minor)}</td>
          <td>{row.last_statement_on ? formatDay(row.last_statement_on) : '—'}</td>
          <td>{row.next_follow_up_on ? formatDay(row.next_follow_up_on) : '—'}</td>
          <td><button className="btn" aria-label={'Account details for ' + row.name} aria-expanded={row.id === selected}
            onClick={() => { setSelected(row.id === selected ? '' : row.id); setActionError(''); setStatus(''); }}>Account details</button></td>
        </tr>)}</tbody>
      </table></div> : <Empty>No clients match these filters.</Empty>)}
    </section>
    {client && <>
      <section className="panel" aria-label="Client account details">
        <div className="panel-head"><div><h2>{client.name}</h2>
          <p>{[client.email, client.phone].filter(Boolean).join(' · ') || 'No contact details recorded'}</p></div>
          <div className="actions">
            <button className="btn" disabled={busy} onClick={() => void act(
              () => download(clientPath + '/statement.pdf', 'account-statement-' + data?.as_of_date + '.pdf'), 'Statement PDF downloaded.')}>Download Statement PDF</button>
            {canWrite && <><button className="btn" disabled={busy || !client.email} onClick={() => {
              if (window.confirm('Email the account statement to ' + client.email + '?')) {
                void act(() => api(clientPath + '/statement/email', 'POST', {}), 'Statement emailed.');
              }
            }}>Email Statement</button>
              <button className="btn" disabled={busy} onClick={() => void act(
                () => api(clientPath + '/collections-flag', 'PATCH', { collections_flag: !client.collections_flag }),
                client.collections_flag ? 'Collections flag removed.' : 'Collections flag added.')}>
                {client.collections_flag ? 'Remove collections flag' : 'Flag for collections'}</button></>}
          </div></div>
        {client.open_invoice_count ? <div className="table-scroll"><table aria-label="Open invoices">
          <thead><tr><th>Invoice</th><th>Posted</th><th>Invoiced</th><th>Paid</th><th>Balance due</th></tr></thead>
          <tbody>{client.open_invoices.map(invoice => <tr key={invoice.id}>
            <td>#{invoice.invoice_number}</td><td>{formatDay(invoice.posted_on)}</td><td>{formatAmount(invoice.total_minor)}</td>
            <td>{formatAmount(invoice.paid_minor)}</td><td>{formatAmount(invoice.balance_due_minor)}</td>
          </tr>)}</tbody>
        </table></div> : <Empty>No open invoices.</Empty>}
      </section>
      {canRead && <ClientPaymentTerms key={client.id} client={client} path={clientPath} canWrite={canWrite}
        policy={policy} today={data?.as_of_date ?? clinic.today} currency={clinic.currency} onChange={refresh} />}
      {canRead && <ClientFollowUps key={client.id} client={client} path={clientPath} user={user} onChange={refresh} />}
    </>}
  </div>;
}
