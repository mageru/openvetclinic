import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { Patient, Role, Status } from './api.js';
import { api, errorText, formatDay, getStaffLocale, labels } from './api.js';
import { formatWeight } from '../shared/weight.js';
import { entryKinds, type EntryKind } from '../shared/clinical.js';
import type { AlertTier, ClinicalAlert } from '../shared/clinical-alerts.js';
import { ROLE_META } from '../shared/rbac.js';
import { usePatientWorkspace } from './patient-context.js';

const icons = {
  home: 'M3 10.5 12 3l9 7.5V21H3z M9 21v-7h6v7',
  calendar: 'M5 5h14a2 2 0 0 1 2 2v13H3V7a2 2 0 0 1 2-2Z M7 3v4m10-4v4M3 10h18m-12 4h.01m3 0h.01m3 0h.01m-6 3h.01m3 0h.01',
  board: 'M3 4h18v16H3z M9 4v16m6-16v16M5 8h2m4 0h2m4 0h2M5 12h2m6 4h-2',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-4m-3-11a4 4 0 0 1 0 8 M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z',
  paw: 'M11 14c-2-1-3 2-5 3-2 2 0 5 3 4 2-1 4-1 6 0 3 1 5-2 3-4-2-1-3-4-5-3z M6 11a2 2.7-25 1 1-3-4 2 2.7-25 1 1 3 4Zm14 0a2 2.7 25 1 0 1-5 2 2.7 25 1 0-1 5ZM10 7a2 2.7 0 1 1-4 0 2 2.7 0 1 1 4 0Zm8 0a2 2.7 0 1 1-4 0 2 2.7 0 1 1 4 0Z',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
  check: 'm5 12 4 4L19 6',
  receipt: 'M5 3v18l3-2 4 2 4-2 3 2V3l-3 2-4-2-4 2z M9 9h6m-6 4h6',
  search: 'M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0Zm-2 4 6 6',
  cross: 'm6 6 12 12M6 18 18 6',
  file: 'M6 3h8l4 4v14H6z M14 3v5h4m-9 4h6m-6 4h6',
  back: 'M19 12H4m6-6-6 6 6 6',
  trash: 'M4 7h16m-13 0 1 13h8l1-13M9 7V4h6v3',
  shield: 'M12 3 4 6v6c0 5 3.4 8.5 8 9 4.6-.5 8-4 8-9V6l-8-3Z',
  palette: 'M12 3a9 9 0 0 0 0 18h1.5a2.5 2.5 0 0 0 0-5H13a1.5 1.5 0 0 1 0-3h4a4 4 0 0 0 4-4 6 6 0 0 0-9-6Z M8 10h.01M12 7h.01M16 10h.01',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9',
  lock: 'M5 11h14v10H5z M7 11V7a5 5 0 0 1 10 0v4',
  upload: 'M12 16V4m-5 5 5-5 5 5 M4 20h16',
  kennel: 'M3 10 12 4l9 6v10H3V10Z M9 20v-6a3 3 0 0 1 6 0v6',
  grip: 'M9 5.5v1M9 11.5v1M9 17.5v1M15 5.5v1M15 11.5v1M15 17.5v1',
  mic: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z M19 10v2a7 7 0 0 1-14 0v-2 M12 19v3m-4 0h8',
  sparkles: 'M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Z M19 14l.8 2.2L22 17l-2.2.8L19 20l-.8-2.2L16 17l2.2-.8L19 14Z',
};
export function Icon({ name, size = 19 }: { name: keyof typeof icons; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}
const statusCue: Record<Status, string> = {
  booked: '•', confirmed: '✓', checked_in: '!', in_room: '›', with_doctor: '›',
  ready_for_checkout: '!', checked_out: '✓', no_show: '×', cancelled: '×',
};

export function Badge({ status }: { status: Status }) {
  return <span className={`badge badge-${status}`}><span aria-hidden="true" className="badge-cue">{statusCue[status]}</span>{labels[status]}</span>;
}
export function RoleBadge({ role }: { role: Role }) {
  return <span className={`badge role-${role}`}><i />{ROLE_META[role].label}</span>;
}
export function PetIcon({ species }: { species: string }) {
  return <span className={`pet-icon pet-${species.toLowerCase()}`}><Icon name="paw" size={18} /></span>;
}
export function Alert({ error }: { error: string }) {
  return error ? <p className="error" role="alert">{error}</p> : null;
}
export const alertTierLabels: Record<AlertTier, string> = {
  hard_stop: 'Hard stop', interruptive_warning: 'Warning · reason required', passive_info: 'Information',
};
export function ClinicalAlertList({ alerts, onFix, overrideReason, onReasonChange, disabled }: {
  alerts: ClinicalAlert[]; onFix: (alert: ClinicalAlert) => void; overrideReason: string;
  onReasonChange?: (reason: string) => void; disabled: boolean;
}) {
  if (!alerts.length) return null;
  return <div aria-label="Clinical alerts" aria-live="polite">
    {alerts.map(alert => <div key={alert.code + alert.what} className={
      alert.tier === 'hard_stop' ? 'error' : alert.tier === 'interruptive_warning' ? 'reconnecting' : 'reconnecting clinical-alert-info'
    }>
      <strong>{alertTierLabels[alert.tier]} · {alert.title}</strong>
      <div>{alert.what}</div>
      <div><strong>Why it matters:</strong> {alert.why}</div>
      <div><strong>What to do:</strong> {alert.action}</div>
      {alert.fix && <button className="btn compact" type="button" disabled={disabled} onClick={() => onFix(alert)}>{alert.fix.label}</button>}
    </div>)}
    {onReasonChange && !alerts.some(alert => alert.tier === 'hard_stop') && alerts.some(alert => alert.tier === 'interruptive_warning') &&
      <label>Override reason<textarea value={overrideReason} onChange={event => onReasonChange(event.target.value)}
        required maxLength={1000} disabled={disabled} /></label>}
  </div>;
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty"><Icon name="calendar" size={24} /><p>{children}</p></div>;
}
export function LoadingSkeleton({ label }: { label: string }) {
  return <div className="loading-skeleton" role="status" aria-label={label}>
    <div aria-hidden="true"><i /><i /><i /></div>
  </div>;
}
export function Dialog({ title, hint, onClose, children }: { title: string; hint?: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const hintId = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} aria-labelledby={titleId} aria-describedby={hint ? hintId : undefined} onCancel={e => { e.preventDefault(); onClose(); }}>
    <div className="dialog-head"><div><h2 id={titleId}>{title}</h2>{hint && <p id={hintId}>{hint}</p>}</div>
      <button className="btn icon-btn" type="button" aria-label="Close dialog" onClick={onClose}><Icon name="cross" /></button></div>
    {children}
  </dialog>;
}
export function SkipLink() {
  return <a className="skip-link" href="#main-content" onClick={event => {
    event.preventDefault();
    const main = document.getElementById('main-content');
    main?.focus({ preventScroll: true });
    main?.scrollIntoView();
  }}>Skip to main content</a>;
}
export function formValues(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  return Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
}
export function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase() ?? '').join('') || 'OV';
}
export type WeightReading = { weight_kg: string; date: string };
export type PatientIdentity = Omit<Patient, 'insurer' | 'insurance_policy'> & {
  client: string; photo_data_url: string | null; latest_weight: WeightReading | null;
  safety: { id: string; title: string; kind: EntryKind }[];
};

function monthsSince(date: string) {
  const [year, month, day] = date.split('-').map(Number);
  const now = new Date();
  return Math.max(0, (now.getFullYear() - year) * 12 + now.getMonth() + 1 - month - Number(now.getDate() < day));
}

function patientAge(patient: PatientIdentity) {
  const months = patient.birth_date ? monthsSince(patient.birth_date)
    : patient.estimated_age_months !== null && patient.estimated_age_on
      ? patient.estimated_age_months + monthsSince(patient.estimated_age_on) : null;
  if (months === null) return 'Age unknown';
  const years = Math.floor(months / 12);
  return (patient.birth_date ? '' : 'Est. ') + (years ? `${years} yr ${months % 12} mo` : `${months} mo`);
}

export function PatientBanner({ id, name, species, status, revision = 0, onChart = false, chartLink = false, showDetails = true, inDialog = false, passive = false }: {
  id: string; name: string; species?: string; status?: Status; revision?: number; onChart?: boolean; chartLink?: boolean; showDetails?: boolean; inDialog?: boolean; passive?: boolean;
}) {
  const [identity, setIdentity] = useState<PatientIdentity>();
  const [error, setError] = useState('');
  const { charts, select } = usePatientWorkspace();
  const color = charts.length > 1 ? charts.find(chart => chart.id === id)?.color : undefined;
  useLayoutEffect(() => { if (!inDialog) select(id, name, onChart); }, [id, name, onChart, select, inDialog]);
  useEffect(() => {
    if (!showDetails) return;
    let current = true;
    api<PatientIdentity>('patients/' + id + '/identity', 'GET', undefined, { passive }).then(row => {
      if (current) { setIdentity(row); setError(''); }
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [id, revision, showDetails, passive]);
  const p = showDetails && identity?.id === id ? identity : undefined;
  const clinic = getStaffLocale();
  const patientSpecies = p?.species ?? species;
  return <section aria-label="Patient identity and safety" className={inDialog ? 'identity panel' : 'identity panel sticky-identity'} style={{ borderTopColor: color, borderTopWidth: color ? 5 : undefined }}>
    {p?.photo_data_url ? <img className="patient-photo" src={p.photo_data_url} alt={name} /> : patientSpecies && <PetIcon species={patientSpecies} />}
    <div className="patient-identity-details">
      <strong>{name}</strong> <span>{patientSpecies}{p?.breed && ' · ' + p.breed}</span>
      {p && <>
        <p>{patientAge(p)} · {p.sex} / {p.reproductive_status} · Owner: {p.client}</p>
        <p className="identity-weight">{p.latest_weight ? formatWeight(Number(p.latest_weight.weight_kg), clinic?.weight_unit ?? 'kg', clinic?.locale)
          + ' · ' + formatDay(p.latest_weight.date) : 'Weight not recorded'}</p>
        {p.deceased ? <p className="patient-alert">Deceased{p.deceased_on && ' · ' + formatDay(p.deceased_on)}
          {p.deceased_cause && ' · ' + p.deceased_cause}</p>
          : p.status !== 'active' && <p>{p.status === 'inactive' ? 'Inactive' : 'Transferred'}</p>}
        {p.alerts && <p className="patient-alert">Alert: {p.alerts}</p>}
        {!!p.safety.length && <ul className="safety-chips">{p.safety.map(item => <li key={item.id} className={item.kind === 'allergy' || item.kind === 'alert' ? 'critical' : ''}>
          <b>{entryKinds[item.kind]}:</b> {item.title}</li>)}</ul>}
      </>}
      {showDetails && error && <p className="patient-alert" role="alert">Patient safety details unavailable: {error}</p>}
      {showDetails && !p && !error && <p role="status">Loading patient safety details…</p>}
    </div>
    <div className="identity-actions">{status && <Badge status={status} />}
      {chartLink && <a className="btn compact" href={'#chart/' + id}>Patient chart</a>}</div>
  </section>;
}
