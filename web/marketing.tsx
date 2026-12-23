import { useEffect, useState } from 'react';
import { api, errorText } from './api.js';
import type { MarketingCampaign, MarketingDetail, MarketingPreview, MarketingSegment, OutreachChannel } from './api.js';
import { Alert, Empty, formValues } from './ui.js';

const reasons: Record<string, string> = {
  deceased_patient: 'Deceased patient', no_marketing_consent: 'No marketing consent', missing_email: 'No email address',
  invalid_phone: 'Invalid mobile number', sms_opted_out: 'SMS opt-out', contact_changed: 'Contact changed', segment_changed: 'No longer in segment',
};
const base = 'marketing/';

export function Marketing() {
  const [channel, setChannel] = useState<OutreachChannel>('email');
  const [species, setSpecies] = useState('');
  const [recalls, setRecalls] = useState('');
  const [recent, setRecent] = useState('');
  const [overdue, setOverdue] = useState('');
  const [preview, setPreview] = useState<MarketingPreview>();
  const [previewError, setPreviewError] = useState('');
  const [campaigns, setCampaigns] = useState<MarketingCampaign[]>();
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<MarketingDetail>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const segment = (): MarketingSegment => ({
    species: species.trim() || undefined,
    has_open_recall: recalls === '' ? undefined : recalls === 'yes',
    visited_within_days: recent ? Number(recent) : undefined,
    not_visited_in_days: overdue ? Number(overdue) : undefined,
  });
  const filter = JSON.stringify(segment());
  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined); setPreviewError('');
    const timer = window.setTimeout(() => api<MarketingPreview>(base + 'preview', 'POST',
      { channel, segment_filter: JSON.parse(filter) }, { signal: controller.signal }).then(setPreview)
      .catch(e => { if (!controller.signal.aborted) setPreviewError(errorText(e)); }), 250);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [channel, filter]);
  useEffect(() => {
    const controller = new AbortController();
    api<MarketingCampaign[]>(base + 'campaigns', 'GET', undefined, { signal: controller.signal }).then(setCampaigns)
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    if (selected) api<MarketingDetail>(base + 'campaigns/' + selected, 'GET', undefined, { signal: controller.signal }).then(setDetail)
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [revision, selected]);
  async function perform(action: () => Promise<string>) {
    setBusy(true); setError(''); setNotice('');
    try { setNotice(await action()); }
    catch (e) { setError(errorText(e)); } finally { setRevision(n => n + 1); setBusy(false); }
  }
  const current = detail?.campaign.id === selected ? detail : undefined;
  return <>
    <header className="page-head"><div><div className="eyebrow">CLIENT OUTREACH</div><h1>Marketing</h1>
      <p>Build a client segment, preview eligibility, and track campaign delivery.</p></div></header>
    <Alert error={error} />{notice && <p role="status">{notice}</p>}
    <div className="outreach-columns">
      <section className="panel outreach-panel"><h2>Audience segment</h2>
        <p className="muted">Only clients opted into this channel with a matching living pet are eligible. Each client is counted once.</p>
        <div className="form-grid">
          <label>Channel<select value={channel} onChange={e => setChannel(e.target.value === 'sms' ? 'sms' : 'email')}>
            <option value="email">Email</option><option value="sms">SMS</option></select></label>
          <label>Species<input value={species} maxLength={50} placeholder="Any species" onChange={e => setSpecies(e.target.value)} /></label>
          <label>Open recall<select value={recalls} onChange={e => setRecalls(e.target.value)}>
            <option value="">Any</option><option value="yes">Has an open recall</option><option value="no">No open recalls</option></select></label>
          <label>Visited within days<input type="number" min={1} max={36500} value={recent} onChange={e => setRecent(e.target.value)} /></label>
          <label>Not visited in days<input type="number" min={1} max={36500} value={overdue} onChange={e => setOverdue(e.target.value)} /></label>
        </div>
        <Alert error={previewError} />
        {!preview && !previewError && <p role="status">Updating audience preview…</p>}
        {preview && <>
          <div className="outreach-stats" aria-live="polite">
            <span><strong>{preview.eligible_count}</strong> eligible</span><span><strong>{preview.suppressed_count}</strong> suppressed</span>
            <span><strong>{preview.deceased_count}</strong> deceased-pet only</span>
          </div>
          {preview.recipients.length ? <details><summary>View audience preview</summary>
            <div className="table-scroll outreach-preview"><table><thead><tr><th>Client</th><th>Pet</th><th>Eligibility</th></tr></thead>
              <tbody>{preview.recipients.map(row => <tr key={row.client_id}><td>{row.client_name}</td><td>{row.patient_name}</td>
                <td>{row.suppression_reason ? reasons[row.suppression_reason] ?? row.suppression_reason : 'Eligible'}</td></tr>)}</tbody></table></div>
          </details> : <p>No clients match this segment.</p>}
        </>}
      </section>
      <section className="panel outreach-panel"><h2>Campaign composer</h2>
        <p className="muted">Save as a draft first. Consent, pet status, and eligibility are rechecked before sending.</p>
        <form className="outreach-form" onSubmit={e => {
          const values = formValues(e);
          void perform(async () => {
            const campaign = await api<MarketingCampaign>(base + 'campaigns', 'POST', { ...values, channel, segment_filter: segment() });
            setSelected(campaign.id);
            return 'Campaign draft created.';
          });
        }}>
          <label>Campaign name<input name="name" maxLength={120} required /></label>
          {channel === 'email' && <label>Email subject<input name="subject" maxLength={160} required /></label>}
          <label>Message<textarea name="body" maxLength={1500} rows={5} required /></label>
          <p className="muted">{channel === 'email' ? 'An unsubscribe link will be added to each email.' : 'SMS messages include STOP instructions.'}</p>
          <button className="btn primary" disabled={busy || !preview}>Save campaign draft</button>
        </form>
      </section>
    </div>
    <div className="outreach-columns">
      <section className="panel outreach-panel"><h2>Campaigns</h2>
        {!campaigns && !error && <p role="status">Loading campaigns…</p>}
        {campaigns?.length === 0 && <Empty>No campaigns yet.</Empty>}
        <div className="sms-thread-list">{campaigns?.map(c => <button key={c.id} className="btn sms-thread"
          aria-pressed={c.id === selected} onClick={() => setSelected(c.id)}>
          <strong>{c.name}</strong><span className={c.status === 'sent' ? 'badge tone-green' : 'badge'}>{c.status}</span>
          <small>{c.channel}{c.status === 'sending' && ` · ${c.sent_count} sent`}</small>
        </button>)}</div>
      </section>
      <section className="panel outreach-panel"><h2>Campaign delivery</h2>
        {!selected && <Empty>Select a campaign to see its details.</Empty>}
        {selected && !current && !error && <p role="status">Loading campaign…</p>}
        {current && <>
          <h3>{current.campaign.name}</h3>
          <p className="muted">{current.campaign.channel} · {current.campaign.status}</p>
          {current.campaign.subject && <strong>{current.campaign.subject}</strong>}
          <p className="outreach-message">{current.campaign.body}</p>
          {(current.campaign.status === 'draft' || current.campaign.status === 'sending') && <button className="btn primary" disabled={busy} onClick={() => {
            if (!window.confirm('Send this campaign to currently eligible clients in its saved segment?')) return;
            void perform(async () => {
              await api(base + 'campaigns/' + selected + '/send', 'POST', {});
              return 'Campaign processed. Review its delivery log.';
            });
          }}>{current.campaign.status === 'sending' ? 'Resume campaign' : 'Send campaign'}</button>}
          {current.campaign.status !== 'draft' && <>
            {current.campaign.status === 'failed' && <Alert error="Sending stopped early. Review recorded deliveries before contacting anyone again." />}
            <div className="outreach-stats"><span><strong>{current.campaign.sent_count}</strong> sent</span>
              <span><strong>{current.campaign.suppressed_count}</strong> suppressed</span><span><strong>{current.campaign.failed_count}</strong> failed</span></div>
            {current.recipients.length ? <div className="table-scroll"><table><thead><tr><th>Client</th><th>Status</th><th>Details</th></tr></thead>
              <tbody>{current.recipients.map(row => <tr key={row.id}><td>{row.client_name ?? 'Merged client'}</td><td>{row.status}</td>
                <td>{row.delivery_error ?? (row.suppression_reason ? reasons[row.suppression_reason] ?? row.suppression_reason : row.contact_value)}</td>
              </tr>)}</tbody></table></div> : <Empty>No deliveries were recorded.</Empty>}
          </>}
        </>}
      </section>
    </div>
  </>;
}
