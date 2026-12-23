import { useEffect, useState } from 'react';
import { api, errorText } from './api.js';
import type { SurveyEncounter, SurveySettings, SurveySummary, VisitSurvey } from './api.js';
import { Alert, Empty, formValues } from './ui.js';

export function Surveys({ canManage }: { canManage: boolean }) {
  const [config, setConfig] = useState<SurveySettings>();
  const [summary, setSummary] = useState<SurveySummary>();
  const [rows, setRows] = useState<VisitSurvey[]>();
  const [encounters, setEncounters] = useState<SurveyEncounter[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = <T,>(path: string) => api<T>('surveys' + path, 'GET', undefined, { signal: controller.signal });
    Promise.all([load<SurveySettings>('/settings'), load<SurveySummary>('/summary'), load<VisitSurvey[]>('')])
      .then(([settings, feedback, surveys]) => { setConfig(settings); setSummary(feedback); setRows(surveys); })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [revision]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => api<SurveyEncounter[]>('surveys/encounters?' + new URLSearchParams({ q: query }),
      'GET', undefined, { signal: controller.signal }).then(setEncounters)
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); }), 150);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [query]);
  async function perform(action: () => Promise<string>) {
    setBusy(true); setError(''); setNotice('');
    try { setNotice(await action()); setRevision(n => n + 1); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <>
    <header className="page-head"><div><div className="eyebrow">CLIENT FEEDBACK</div><h1>Surveys</h1>
      <p>Collect post-visit feedback and manage Google review invitations.</p></div>
      <button className="btn" onClick={() => setRevision(n => n + 1)}>Refresh feedback</button></header>
    <Alert error={error} />{notice && <p role="status">{notice}</p>}
    {!summary && !error && <p role="status">Loading clinic feedback…</p>}
    {summary && <>
      <div className="metrics dashboard-metrics">{[
        ['Surveys sent', summary.sent_count], ['Responses', summary.response_count], ['Response rate', summary.response_rate + '%'],
        ['Average rating', summary.average_rating == null ? '—' : summary.average_rating + ' / 5'],
        ['Average recommendation', summary.average_nps == null ? '—' : summary.average_nps + ' / 10'],
        ['Review prompts', summary.review_prompts_count],
      ].map(([label, value]) => <div className="panel metric" key={label}><strong>{value}</strong><span>{label}</span></div>)}</div>
      <div className="outreach-columns">
        <section className="panel outreach-panel"><h2>Rating distribution</h2>
          <div className="survey-ratings">{[5, 4, 3, 2, 1].map(rating => <div key={rating}>
            <span>{rating} {rating === 1 ? 'star' : 'stars'}</span>
            <meter aria-label={rating + '-star responses'} min={0} max={Math.max(1, summary.response_count)}
              value={summary.rating_breakdown[rating]} />
            <strong>{summary.rating_breakdown[rating]}</strong>
          </div>)}</div>
        </section>
        <section className="panel outreach-panel"><h2>Recent comments</h2>
          {!summary.recent_comments.length && <Empty>No feedback comments yet.</Empty>}
          {summary.recent_comments.map(row => <article className="survey-comment" key={row.id}>
            <small className="muted">{row.rating} / 5 · {new Date(row.submitted_at).toLocaleDateString()}</small><p>{row.comment}</p>
          </article>)}
        </section>
      </div>
    </>}
    {config && <div className="outreach-columns">
      <section className="panel outreach-panel"><h2>Send a survey</h2>
        <p className="muted">Choose a checked-out appointment. SMS and email require the client’s appointment messaging permission.</p>
        {!config.enabled && <p>Survey creation is disabled in clinic settings.</p>}
        <form className="outreach-form" onSubmit={e => {
          const { appointment_id, channel, expires_hours } = formValues(e);
          void perform(async () => {
            const result = await api<VisitSurvey>('surveys', 'POST', { appointment_id, channel, expires_hours: Number(expires_hours) });
            return result.delivery_error ?? (channel === 'link' ? 'Survey created. Copy its link from the list below.' : 'Survey sent.');
          });
        }}>
          <label>Find completed appointments<input placeholder="Pet or client name" maxLength={120} value={query}
            onChange={e => setQuery(e.target.value)} /></label>
          <label>Appointment<select name="appointment_id" key={query} defaultValue="" required>
            <option value="" disabled>{encounters.length ? 'Select an appointment' : 'No completed appointments found'}</option>
            {encounters.map(row => <option key={row.id} value={row.id}>{row.patient_name} · {row.client_name} · {new Date(row.starts_at).toLocaleDateString()}</option>)}
          </select></label>
          <div className="form-grid"><label>Delivery channel<select name="channel"><option value="link">Copy link</option>
            <option value="email">Email</option><option value="sms">SMS</option></select></label>
            <label>Link lifetime (hours)<input name="expires_hours" type="number" min={1} max={720} required defaultValue={168} /></label></div>
          <button className="btn primary" disabled={busy || !config.enabled || !encounters.length}>Create survey</button>
        </form>
      </section>
      {canManage && <section className="panel outreach-panel"><h2>Google review settings</h2>
        <p className="muted">Offer a review link on the thank-you page when feedback meets your rating threshold.</p>
        <form key={JSON.stringify(config)} className="outreach-form" onSubmit={e => {
          const values = formValues(e);
          void perform(async () => {
            await api('surveys/settings', 'PUT', { ...values, enabled: values.enabled === 'on',
              min_rating_for_review: Number(values.min_rating_for_review) });
            return 'Survey settings saved.';
          });
        }}>
          <label className="billing-check"><input name="enabled" type="checkbox" defaultChecked={config.enabled} /> Enable post-visit surveys</label>
          <label>Google review URL<input name="google_review_url" type="url" maxLength={2048} placeholder="https://g.page/…"
            defaultValue={config.google_review_url ?? ''} /></label>
          <label>Minimum rating for review prompt<input name="min_rating_for_review" type="number" min={1} max={5}
            defaultValue={config.min_rating_for_review} required /></label>
          <label>Default invitation message<textarea name="default_message" rows={3} maxLength={650} required defaultValue={config.default_message} /></label>
          <button className="btn" disabled={busy}>Save survey settings</button>
        </form>
      </section>}
    </div>}
    <section className="panel outreach-panel"><h2>Survey history</h2>
      {rows?.length === 0 && <Empty>No surveys have been created.</Empty>}
      {!!rows?.length && <div className="table-scroll"><table><thead><tr>
        <th>Pet &amp; client</th><th>Delivery</th><th>Status</th><th>Rating</th><th>Actions</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}><td><strong>{row.patient_name}</strong> · {row.client_name}</td>
          <td>{row.sent_channel} · {new Date(row.sent_at).toLocaleDateString()}</td><td>{row.status}</td><td>{row.rating ?? '—'}</td>
          <td>{row.link && <div className="actions">
            <a className="btn compact" href={row.link} target="_blank" rel="noreferrer">Open link</a>
            <button className="btn compact" onClick={() => {
              void navigator.clipboard.writeText(row.link ?? '').then(() => setNotice('Survey link copied.')).catch(e => setError(errorText(e)));
            }}>Copy link</button>
            <button className="btn compact" disabled={busy} onClick={() => void perform(async () => {
              await api('surveys/' + row.id + '/revoke', 'POST', {});
              return 'Survey revoked.';
            })}>Revoke</button></div>}</td></tr>)}</tbody></table></div>}
    </section>
  </>;
}
