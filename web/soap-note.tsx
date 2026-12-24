import { useEffect, useState } from 'react';
import { AI_SCRIBE_PROVIDER_META, type AiSoapDraft, type VisitAiDraftsResponse } from '../shared/ai-scribe.js';
import { defaultExam, examSystems, examStatuses, hasExamExceptions, vitalsFields, type ExamStatus, type NoteAddendum, type SoapText, type VitalKey, type Vitals } from '../shared/clinical.js';
import { amountText, rectalTemperature } from '../shared/medication.js';
import { formatWeight, isWeightWarning, kgToLb, parseWeight, parseWeightInUnit, weightDeviation } from '../shared/weight.js';
import { api, ApiError, can, errorText, formatDay, formatDateTime, type Appointment, type AuthUser, type Clinic, type Note } from './api.js';
import { appendDictatedText, DictateButton } from './dictation.js';
import { draftKeys, readDraft, useNavigationWarning, writeDraft } from './drafts.js';
import { usePatientWorkspace } from './patient-context.js';
import { ScaleCapture } from './scale.js';
import { useSoapDraft } from './soap-draft.js';
import { localShortcut } from './shortcuts.js';
import { Alert, Dialog, Icon, type WeightReading } from './ui.js';

const sections = [
  ['subjective', 'Subjective', 'Owner’s concerns and history'],
  ['objective', 'Objective', 'Physical exam findings and observations'],
  ['assessment', 'Assessment', 'Clinical impression and working diagnosis'],
  ['plan', 'Plan', 'Treatment, follow-up and instructions'],
] as const;
const blank: Note = { version: 0, subjective: '', objective: '', assessment: '', plan: '', weight_kg: null, signed_at: null };
const examLabels: Record<ExamStatus, string> = { normal: 'Normal', abnormal: 'Abnormal', not_examined: 'Not examined' };
type VisitRecord = { note: Note | null; previous_weight?: WeightReading; addenda?: NoteAddendum[] };

export function SoapNote({ appointment, user, clinic, onSave, actionRevision, onActionReady }: {
  appointment: Appointment; user: AuthUser; clinic: Clinic; onSave: () => void;
  actionRevision: number; onActionReady: (ready: boolean) => void;
}) {
  const path = 'appointments/' + appointment.id + '/visit';
  const temperatureRange = rectalTemperature(appointment.species);
  const prefix = 'ovc:' + user.id + ':clinical:' + user.tenant_id + ':' + user.location_id + ':' + appointment.id + ':';
  const canWrite = can(user, 'clinical.write');
  const canSign = canWrite && can(user, 'clinical.sign');
  const canManageTemplates = can(user, 'clinical.templates.manage');
  const { recentlySwitched } = usePatientWorkspace();
  const [record, setRecord] = useState<VisitRecord>();
  const [loadError, setLoadError] = useState('');
  const [template, setTemplate] = useState<SoapText>();
  const [templateError, setTemplateError] = useState('');
  const [editingTemplate, setEditingTemplate] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [toolMessage, setToolMessage] = useState('');
  const [aiState, setAiState] = useState<VisitAiDraftsResponse>();
  const [aiTranscript, setAiTranscript] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiReviewText, setAiReviewText] = useState<SoapText>();
  const draft = useSoapDraft(path, prefix + 'soap:', 'ovc:soap:' + user.id + ':' + appointment.id, user.id, canWrite, confirm, onSave);
  const { load } = draft;
  useEffect(() => {
    let live = true;
    api<VisitRecord>(path).then(value => { if (live) setRecord(value); })
      .catch(e => { if (live) setLoadError(errorText(e)); });
    return () => { live = false; };
  }, [path, actionRevision]);
  useEffect(() => {
    if (record) load(record.note ?? blank);
  }, [load, record]);
  useEffect(() => {
    onActionReady(Boolean(draft.note && !draft.dirty && !draft.busy && !draft.signing));
  }, [draft.note, draft.dirty, draft.busy, draft.signing, onActionReady]);
  useEffect(() => {
    if (!canWrite && !canManageTemplates) return;
    let live = true;
    api<SoapText>(path + '/template', 'GET', undefined, { passive: true })
      .then(value => { if (live) setTemplate(value); })
      .catch(e => { if (live) setTemplateError(errorText(e)); });
    return () => { live = false; };
  }, [canManageTemplates, canWrite, path, appointment.type_id]);
  useEffect(() => {
    let live = true;
    api<VisitAiDraftsResponse>(path + '/ai-drafts', 'GET', undefined, { passive: true })
      .then(value => {
        if (!live) return;
        setAiState(value);
        const pending = value.drafts.find(item => item.status === 'pending_review');
        setAiReviewText(pending ? { ...pending.generated } : undefined);
      })
      .catch(() => { /* keep editor usable if AI draft status fails */ });
    return () => { live = false; };
  }, [path, actionRevision]);
  const pendingAiDraft = aiState?.drafts.find(item => item.status === 'pending_review');
  const acceptedAiDraft = aiState?.drafts.find(item => item.status === 'accepted');
  async function generateAiDraft() {
    if (!aiTranscript.trim() || aiBusy || editingLocked) return;
    setAiBusy(true);
    setAiError('');
    setToolMessage('');
    try {
      const created = await api<AiSoapDraft>(path + '/ai-drafts', 'POST', { transcript: aiTranscript.trim() });
      setAiState(prev => prev
        ? { ...prev, drafts: [created, ...prev.drafts.filter(item => item.id !== created.id)] }
        : { configured: true, enabled: true, provider: created.provider, model: created.model, drafts: [created] });
      setAiReviewText({ ...created.generated });
    } catch (e) {
      setAiError(errorText(e));
    } finally {
      setAiBusy(false);
    }
  }
  async function acceptAiDraft(mode: 'replace' | 'append') {
    if (!pendingAiDraft || !aiReviewText || aiBusy || editingLocked || draft.conflict) return;
    if (mode === 'append') {
      for (const [key] of sections) {
        const merged = (note![key] ? note![key] + '\n' : '') + aiReviewText[key];
        if (merged.length > 12000) {
          setAiError('Appending this draft would exceed the 12,000-character section limit. Shorten the section or replace instead.');
          return;
        }
      }
    }
    setAiBusy(true);
    setAiError('');
    try {
      let expectedVersion = note!.version;
      if (draft.dirty) {
        const savedVersion = await draft.save('manual');
        if (savedVersion === null) {
          setAiError('Save or fix your pending note edits before accepting this AI draft.');
          return;
        }
        expectedVersion = savedVersion;
      }
      const updated = await api<AiSoapDraft>(path + '/ai-drafts/' + pendingAiDraft.id + '/accept', 'POST', {
        ...aiReviewText,
        mode,
        expected_note_version: expectedVersion,
      });
      setAiState(prev => prev ? { ...prev, drafts: prev.drafts.map(item => item.id === updated.id ? updated : item) } : prev);
      setAiReviewText(undefined);
      const fresh = await api<VisitRecord>(path);
      draft.openSaved(fresh.note ?? blank);
      setRecord(fresh);
      onSave();
      setToolMessage('Reviewed AI SOAP draft accepted and saved to the note. Review and sign when ready.');
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        try {
          const fresh = await api<VisitRecord>(path);
          draft.openSaved(fresh.note ?? blank);
          setRecord(fresh);
          setAiError('The SOAP note changed in another session and has been refreshed below. Review the updated note, then click Accept again to apply your edited AI draft.');
          return;
        } catch { /* fall through to default error text */ }
      }
      setAiError(errorText(e));
    } finally {
      setAiBusy(false);
    }
  }
  async function discardAiDraft() {
    if (!pendingAiDraft || aiBusy || editingLocked) return;
    setAiBusy(true);
    setAiError('');
    try {
      const updated = await api<AiSoapDraft>(path + '/ai-drafts/' + pendingAiDraft.id + '/discard', 'POST');
      setAiState(prev => prev ? { ...prev, drafts: prev.drafts.map(item => item.id === updated.id ? updated : item) } : prev);
      setAiReviewText(undefined);
      setToolMessage('AI SOAP draft discarded.');
    } catch (e) {
      setAiError(errorText(e));
    } finally {
      setAiBusy(false);
    }
  }
  async function openSaved() {
    if (!window.confirm('Discard this local draft and open the saved note?')) return;
    try {
      const fresh = await api<VisitRecord>(path);
      draft.openSaved(fresh.note ?? blank);
      setRecord(fresh);
    } catch (e) { setLoadError(errorText(e)); }
  }
  const { note } = draft;
  if (!note) return loadError ? <Alert error={loadError} /> : <p role="status">Loading note…</p>;
  const locked = Boolean(note.signed_at) || !canWrite;
  const editingLocked = locked || draft.busy || draft.signing || aiBusy;
  const currentExam = note.exam ?? (locked ? null : defaultExam);
  const hasClinicalContent = sections.some(([key]) => note[key].trim()) || hasExamExceptions(currentExam);
  const previousWeight = record?.previous_weight;
  const unit = clinic.weight_unit ?? 'kg';
  const weight = note.weight_kg ? parseWeight(note.weight_kg) : null;
  const rawWeight = note.weight_input?.unit === unit ? note.weight_input.value
    : unit === 'lb' && weight !== null ? String(Number(kgToLb(weight).toFixed(3))) : note.weight_kg ?? '';
  const displayWeight = (kg: number) => formatWeight(kg, unit, clinic.locale);
  const priorKg = previousWeight ? Number(previousWeight.weight_kg) : null;
  const warn = weight !== null && priorKg !== null && isWeightWarning(weight, priorKg);
  function edit(next: Note) {
    if (editingLocked) return;
    setToolMessage('');
    draft.edit({ ...next, exam: next.exam ?? defaultExam });
  }
  function editVital(key: keyof Vitals, value: string) {
    const vitals = { ...note!.vitals };
    if (!value) delete vitals[key];
    else if (key === 'mucous_membranes') vitals.mucous_membranes = value;
    else vitals[key] = Number(value);
    edit({ ...note!, vitals });
  }
  function append(text: Partial<SoapText>) {
    const next = { ...note! };
    for (const [key] of sections) {
      if (text[key]) next[key] += (next[key] ? '\n' : '') + text[key];
      if (next[key].length > 12000) { setToolMessage('This text would exceed the section limit. Shorten the section before inserting it.'); return; }
    }
    edit(next);
  }
  function insertVitals() {
    const values = weight === null ? [] : ['Weight: ' + displayWeight(weight)];
    for (const key of Object.keys(vitalsFields) as VitalKey[]) {
      const value = note?.vitals?.[key];
      if (value != null) values.push(vitalsFields[key].label + ': ' + value);
    }
    if (note?.vitals?.mucous_membranes) values.push('Mucous membranes: ' + note.vitals.mucous_membranes);
    if (values.length) append({ objective: values.join('; ') + '.' });
    else setToolMessage('Record weight or vitals before inserting them.');
  }
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>SOAP note</h2><p>Clinical observations, assessment and plan</p></div>
      <span className={'note-state' + (note.signed_at ? ' signed' : '')}>{note.signed_at ? 'Signed · locked' : note.version ? 'Draft' : 'New draft'}</span></div>
    <form className={'detail-form' + (note.signed_at ? ' signed-note' : '')} onSubmit={e => { e.preventDefault(); void draft.save('manual'); }}>
      {!canWrite && <p className="reconnecting" role="status">Read-only view. Your role can review clinical notes but cannot edit them.</p>}
      {canWrite && !canSign && !note.signed_at && <p className="reconnecting" role="status">You can save drafts and vitals, but do not have permission to sign SOAP notes.</p>}
      {(note.signed_at || !locked || canManageTemplates) && <div className="billing-inline note-toolbar">
        {note.signed_at && <p className="note-signature"><Icon name="lock" size={16} />
          <span>Signed by <strong>{note.signer_name ?? 'Unknown clinician'}</strong> · <RecordTime value={note.signed_at} clinic={clinic} />. The original record cannot be edited.</span>
        </p>}
        {!locked && <button type="button" className="btn" disabled={!template || editingLocked}
          onClick={() => { if (template) append(template); }}>Insert {appointment.type} template</button>}
        {canManageTemplates && <button type="button" className="btn" disabled={!template}
          onClick={() => setEditingTemplate(true)}>Manage template</button>}
      </div>}
      <Alert error={templateError} />
      <fieldset className="visit-vitals"><legend>Vitals</legend>
        <div className="billing-fields">
          <div className="weight-capture"><label>Weight ({unit})<input type="text" inputMode="decimal" maxLength={12}
            value={rawWeight} readOnly={editingLocked} className={warn ? 'weight-warning' : undefined}
            aria-describedby={warn ? 'weight-deviation' : undefined}
            onChange={e => {
              const value = e.target.value;
              const kg = parseWeightInUnit(value, unit);
              edit({ ...note, weight_input: { unit, value }, weight_kg: kg === null ? null : String(kg) });
            }} />
            {weight !== null && <small>{displayWeight(weight)}</small>}</label>
            <ScaleCapture key={appointment.id} locked={editingLocked} onWeight={readingKg => {
              const weightKg = parseWeight(readingKg.toFixed(3));
              if (weightKg === null) return false;
              const value = String(Number((unit === 'lb' ? kgToLb(readingKg) : weightKg).toFixed(3)));
              if (parseWeightInUnit(value, unit) === null) return false;
              edit({ ...note, weight_input: { unit, value }, weight_kg: String(weightKg) });
              return true;
            }} />
          </div>
          {(Object.keys(vitalsFields) as VitalKey[]).map(key => {
            const { label, min, max, step } = vitalsFields[key];
            const measured = note.vitals?.[key];
            const range = key === 'temperature_c' ? temperatureRange : undefined;
            const outside = range && measured !== undefined && (measured < range[0] || measured > range[1]);
            return <label key={key}>{label}<input type="number" min={min} max={max} step={step}
              value={measured ?? ''} readOnly={editingLocked} aria-describedby={range ? 'normal-temperature' : undefined}
              onChange={e => editVital(key, e.target.value)} />
              {range && <small id="normal-temperature" className={outside ? 'reconnecting' : 'muted'} role={outside ? 'alert' : undefined}>
                {outside ? 'Outside normal rectal range: ' : 'Normal rectal range: '}
                {amountText(range[0], '°C')} to {amountText(range[1], '°C')}</small>}</label>;
          })}
          <label>Mucous membranes<input maxLength={100} value={note.vitals?.mucous_membranes ?? ''} readOnly={editingLocked}
            onChange={e => editVital('mucous_membranes', e.target.value)} /></label>
        </div>
        {warn && previousWeight && <p className="reconnecting" id="weight-deviation" role="alert">
          Weight changed by {weightDeviation(weight, priorKg).toFixed(1)}% from {displayWeight(priorKg)} on {formatDay(previousWeight.date)}. Verify the weight and units.
        </p>}
      </fieldset>
      <fieldset className="visit-vitals"><legend>Body-system exam</legend>
        {!locked && <p className="muted">Systems default to normal. Record exceptions or mark any systems not examined.</p>}
        {currentExam ? <div className="billing-fields">
          {(Object.keys(examSystems) as (keyof typeof examSystems)[]).map(key => <label key={key}>{examSystems[key]}
            <select value={currentExam[key]} disabled={editingLocked}
              onChange={e => edit({ ...note, exam: { ...currentExam, [key]: e.target.value as ExamStatus } })}>
              {examStatuses.map(status => <option key={status} value={status}>{examLabels[status]}</option>)}
            </select></label>)}
        </div> : <p className="muted">No structured exam was recorded.</p>}
      </fieldset>
      {!locked && <fieldset className="visit-vitals ai-scribe-panel">
        <legend><Icon name="sparkles" size={15} /> Dictation &amp; AI SOAP draft</legend>
        <div className="ai-scribe-head">
          <p className="muted">Dictate directly into any SOAP section below, or dictate/paste encounter notes here to generate a clinician-reviewed AI SOAP draft. Browser dictation uses your browser&apos;s speech recognition service, which may transmit audio to the browser vendor.</p>
          {aiState?.enabled && aiState.provider && (
            <span className="badge badge-confirmed"><i />{AI_SCRIBE_PROVIDER_META[aiState.provider].label} · {aiState.model}</span>
          )}
        </div>
        {aiState && !aiState.enabled && (
          <p className="reconnecting" role="status">
            AI SOAP drafting is not configured. Browser dictation works without an AI key; an administrator can add a BYO LLM API key under{' '}
            {can(user, 'integrations.manage') ? <a href="#integrations">Integrations</a> : 'Integrations'}.
          </p>
        )}
        <label>
          <span className="soap-field-head">
            <span>Visit dictation / transcript</span>
            <DictateButton
              label="Dictate transcript"
              ariaLabel="Dictate visit transcript"
              lang={clinic.locale}
              disabled={editingLocked || aiBusy}
              onTranscript={text => setAiTranscript(prev => appendDictatedText(prev, text, 24000))}
            />
          </span>
          <textarea
            rows={3}
            maxLength={24000}
            value={aiTranscript}
            readOnly={editingLocked || aiBusy}
            placeholder="Dictate or paste clinical findings, owner history, assessment, and plan…"
            onChange={e => setAiTranscript(e.target.value)}
          />
        </label>
        <div className="billing-inline">
          <button
            type="button"
            className="btn"
            disabled={editingLocked || aiBusy || !aiState?.enabled || !aiTranscript.trim()}
            onClick={() => void generateAiDraft()}
          >
            <Icon name="sparkles" size={15} /> {aiBusy ? 'Generating AI draft…' : 'Generate AI SOAP draft'}
          </button>
          {aiTranscript && !aiBusy && (
            <button type="button" className="btn compact" disabled={editingLocked} onClick={() => setAiTranscript('')}>Clear transcript</button>
          )}
        </div>
        <Alert error={aiError} />
        {pendingAiDraft && aiReviewText && (
          <div className="ai-draft-card" role="region" aria-label="Unreviewed AI-generated SOAP draft">
            <div className="ai-draft-head">
              <div>
                <span className="ai-draft-badge"><Icon name="sparkles" size={13} /> AI-GENERATED DRAFT · UNREVIEWED</span>
                <small className="muted"> Generated with {AI_SCRIBE_PROVIDER_META[pendingAiDraft.provider].label} ({pendingAiDraft.model})</small>
              </div>
              <button type="button" className="btn compact" disabled={aiBusy || editingLocked} onClick={() => void discardAiDraft()}>
                Discard draft
              </button>
            </div>
            <p className="reconnecting" role="status">
              AI-generated content is visually marked until accepted. Review and edit every section before accepting into the SOAP note. Signing is locked until you accept or discard this draft.
            </p>
            <div className="soap-grid">
              {sections.map(([key, label]) => (
                <label key={key}>
                  <span>{label} <span className="ai-draft-pill">AI draft</span></span>
                  <textarea
                    rows={3}
                    maxLength={12000}
                    readOnly={aiBusy || editingLocked}
                    value={aiReviewText[key]}
                    onChange={e => setAiReviewText(prev => prev ? { ...prev, [key]: e.target.value } : prev)}
                  />
                </label>
              ))}
            </div>
            <div className="billing-inline">
              <button type="button" className="btn primary" disabled={aiBusy || editingLocked} onClick={() => void acceptAiDraft('replace')}>
                <Icon name="check" size={15} /> Accept &amp; replace SOAP
              </button>
              <button type="button" className="btn" disabled={aiBusy || editingLocked} onClick={() => void acceptAiDraft('append')}>
                Accept &amp; append to SOAP
              </button>
            </div>
          </div>
        )}
      </fieldset>}
      {acceptedAiDraft && (
        <p className="ai-draft-provenance muted" role="status">
          <Icon name="sparkles" size={14} /> AI draft reviewed and accepted by <strong>{acceptedAiDraft.reviewer_name ?? 'clinician'}</strong>
          {acceptedAiDraft.reviewed_at && <> · <RecordTime value={acceptedAiDraft.reviewed_at} clinic={clinic} /></>}
          {' '}({acceptedAiDraft.edited_before_accept ? 'edited before accepting' : 'accepted after review'}).
        </p>
      )}
      {!locked && <div className="billing-inline">
        <span className="muted">Quick text</span>
        <button type="button" className="btn compact" disabled={editingLocked} onClick={() =>
          append({ subjective: [appointment.patient, appointment.species, appointment.breed].filter(Boolean).join(' · ') + '.' })}>Patient details → Subjective</button>
        <button type="button" className="btn compact" disabled={editingLocked} onClick={insertVitals}>Recorded vitals → Objective</button>
        <button type="button" className="btn compact" disabled={editingLocked} onClick={() => append({ plan: 'Follow-up date:\nReturn precautions:' })}>Follow-up prompts → Plan</button>
      </div>}
      {toolMessage && <p role="status" className="reconnecting">{toolMessage}</p>}
      <div className="soap-grid">{sections.map(([key, label, hint]) => <label key={key}>
        <span className="soap-field-head">
          <span>{label}</span>
          {!locked && <DictateButton
            ariaLabel={`Dictate ${label}`}
            lang={clinic.locale}
            disabled={editingLocked}
            onTranscript={text => edit({ ...note, [key]: appendDictatedText(note[key], text, 12000) })}
          />}
        </span>
        <small>{hint}</small>
        <textarea rows={4} maxLength={12000} value={note[key]} readOnly={editingLocked}
          onChange={e => edit({ ...note, [key]: e.target.value })} /></label>)}</div>
      <Alert error={draft.conflict || draft.error || loadError} />
      {draft.message && !draft.dirty && <p className="success" role="status">{draft.message}</p>}
      {draft.dirty && !draft.conflict && <p className="reconnecting" role="status">{draft.saving ? 'Saving draft…' : draft.storageError
        ? 'This browser could not keep these changes. Save before leaving.'
        : 'Unsaved edits are kept in this browser until they can sync.'}</p>}
      {draft.conflict && <button className="btn" type="button" disabled={aiBusy} onClick={openSaved}>Open saved note</button>}
      {draft.otherKeys.length > 0 && <div className="billing-inline">{draft.otherKeys.map((key, index) => <button type="button"
        className="btn" key={key} disabled={draft.saving || aiBusy} onClick={() => draft.chooseKey(key)}>Open recovered draft {index + 1}</button>)}</div>}
      {pendingAiDraft && canSign && !locked && (
        <p className="reconnecting" role="status">Review and accept or discard the pending AI SOAP draft before signing.</p>
      )}
      {!locked && <div className="detail-actions"><button className="btn" {...localShortcut('s', 'Save SOAP draft')}
        disabled={draft.saving || Boolean(draft.conflict)}>Save draft</button>
        {canSign && <button className="btn primary" type="button" disabled={draft.saving || draft.signing || Boolean(draft.conflict) || !hasClinicalContent || Boolean(pendingAiDraft)}
          onClick={e => { if (e.currentTarget.form?.reportValidity()) setConfirm(true); }}><Icon name="check" /> Sign note</button>}</div>}
    </form>
    {confirm && <Dialog title={'Sign ' + appointment.patient + '’s note?'}
      hint={(recentlySwitched(appointment.patient_id) ? 'You switched patients within the last 60 seconds. Confirm this is the correct patient. ' : '')
        + 'Review the exam defaults before signing. Signing locks the note; corrections are recorded as addenda.'}
      onClose={() => { if (!draft.busy) setConfirm(false); }}><div className="dialog-actions">
        <button className="btn" disabled={draft.busy} onClick={() => setConfirm(false)}>Keep draft</button>
        <button className="btn primary" disabled={draft.saving} onClick={async () => { await draft.save('sign'); setConfirm(false); }}>Sign and lock</button>
      </div></Dialog>}
    {editingTemplate && template && <TemplateDialog path={path} type={appointment.type} template={template}
      onClose={() => setEditingTemplate(false)} onSaved={value => { setTemplate(value); setEditingTemplate(false); setToolMessage('Clinic SOAP template saved.'); }} />}
    {note.signed_at && <Addenda path={path} draftKey={prefix + 'addendum'} clinic={clinic} appointment={appointment}
      initial={record?.addenda ?? []} authorId={user.id} canSign={canSign} />}
  </section>;
}

function RecordTime({ value, clinic }: { value: string; clinic: Clinic }) {
  return <time dateTime={value}>{formatDateTime(value, clinic)}</time>;
}

function TemplateDialog({ path, type, template, onClose, onSaved }: {
  path: string; type: string; template: SoapText; onClose: () => void; onSaved: (value: SoapText) => void;
}) {
  const [value, setValue] = useState(template);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Dialog title={type + ' SOAP template'}
    hint="This template is available to the clinic for this visit type. Changes do not alter existing notes."
    onClose={() => { if (!busy) onClose(); }}>
    <form className="billing-stack" onSubmit={async e => {
      e.preventDefault(); setBusy(true); setError('');
      try { onSaved(await api<SoapText>(path + '/template', 'PUT', value)); }
      catch (e) { setError(errorText(e)); } finally { setBusy(false); }
    }}>
      <div className="soap-grid">{sections.map(([key, label]) => <label key={key}>{label}
        <textarea rows={3} maxLength={12000} readOnly={busy} value={value[key]} onChange={e => setValue({ ...value, [key]: e.target.value })} />
      </label>)}</div>
      <Alert error={error} />
      <div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy}>Save clinic template</button></div>
    </form>
  </Dialog>;
}

type AddendumDraft = { id: string; body: string; submitted?: boolean };

function Addenda({ path, draftKey, clinic, appointment, initial, authorId, canSign }: {
  path: string; draftKey: string; clinic: Clinic; appointment: Appointment; initial: NoteAddendum[]; authorId: string; canSign: boolean;
}) {
  const [posted, setPosted] = useState<NoteAddendum[]>([]);
  const addenda = [...initial, ...posted.filter(item => !initial.some(entry => entry.id === item.id))];
  const [editor, setEditor] = useState<{ key: string; draft: AddendumDraft }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [storageError, setStorageError] = useState(false);
  useNavigationWarning(storageError, 'Your addendum could not be kept in this browser. Leave and lose it?');
  const recovered = canSign ? [...draftKeys(draftKey + ':', true), draftKey].flatMap(key => {
    const draft = readDraft<AddendumDraft>(key, true);
    return draft?.body && !addenda.some(entry => entry.id === draft.id) ? [{ key, draft }] : [];
  }) : [];
  function newDraft(body = '') {
    const id = crypto.randomUUID();
    return { key: draftKey + ':' + id, draft: { id, body } };
  }
  function open(value: { key: string; draft: AddendumDraft }) {
    setError('');
    setEditor(value);
  }
  return <div className="detail-form billing-stack">
    <h3>Legal addenda</h3>
    {addenda.length ? addenda.map(entry => <article className="visit-vitals" key={entry.id}>
      <strong>{entry.author_name}</strong> · <RecordTime value={entry.signed_at} clinic={clinic} />
      <p className="addendum-body">{entry.body}</p>
    </article>) : <p className="muted">No addenda have been signed.</p>}
    {canSign && <div className="billing-inline">
      <button className="btn" onClick={() => open(newDraft())}>Add addendum</button>
      {recovered.map((value, index) => <button className="btn" key={value.key} onClick={() => open(value)}>
        Resume addendum draft{recovered.length > 1 && ' ' + (index + 1)}
      </button>)}
    </div>}
    {editor && <Dialog title={'Amend ' + appointment.patient + '’s signed note?'}
      hint="Signing appends this correction to the legal record without changing the original note."
      onClose={() => { if (!busy && !storageError) setEditor(undefined); }}>
      <form className="billing-stack" onSubmit={async e => {
        e.preventDefault(); setBusy(true); setError('');
        const stored = readDraft<AddendumDraft>(editor.key, true);
        const selected = !editor.draft.submitted && stored && stored.body !== editor.draft.body
          ? newDraft(editor.draft.body) : editor;
        const submission = { ...selected, draft: { ...selected.draft, submitted: true } };
        setEditor(submission);
        if (selected !== editor || !stored || stored.body === submission.draft.body) {
          setStorageError(!writeDraft(submission.key, submission.draft, true));
        }
        try {
          const entry = await api<NoteAddendum>(path + '/addenda', 'POST', {
            id: submission.draft.id, body: submission.draft.body, expected_author_id: authorId,
          }, { signal: AbortSignal.timeout(12000) });
          setPosted(all => [...all, entry]);
          if (readDraft<AddendumDraft>(submission.key, true)?.body === submission.draft.body) {
            writeDraft(submission.key, undefined, true);
          }
          setEditor(undefined); setStorageError(false);
        } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
      }}>
        <label>
          <span className="soap-field-head">
            <span>Addendum</span>
            <DictateButton
              ariaLabel="Dictate addendum"
              lang={clinic.locale}
              disabled={busy}
              onTranscript={text => {
                const body = appendDictatedText(editor.draft.body, text, 12000);
                const next = { ...editor, draft: { ...editor.draft, body, submitted: false } };
                setEditor(next);
                setStorageError(!writeDraft(next.key, next.draft, true));
              }}
            />
          </span>
          <textarea rows={5} required maxLength={12000} readOnly={busy} value={editor.draft.body}
          onChange={e => {
            const body = e.target.value;
            const stored = readDraft<AddendumDraft>(editor.key, true);
            const next = editor.draft.submitted || stored?.submitted || (stored?.body ?? '') !== editor.draft.body
              ? newDraft(body) : { ...editor, draft: { ...editor.draft, body } };
            setEditor(next); setStorageError(!writeDraft(next.key, body ? next.draft : undefined, true) && Boolean(body));
          }} /></label>
        <Alert error={error || (storageError ? 'This browser could not keep the addendum draft.' : '')} />
        <div className="dialog-actions"><button type="button" className="btn" disabled={busy || storageError} onClick={() => setEditor(undefined)}>Close</button>
          <button className="btn primary" disabled={busy || !editor.draft.body.trim()}>Sign addendum</button></div>
      </form>
    </Dialog>}
  </div>;
}
