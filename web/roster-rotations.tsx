import { useState } from 'react';
import { api, formatTime, type CoverageRule, type RotationSlot, type StaffRotation } from './api.js';
import { RosterDialog, StaffSelect, useRosterResource, useRosterStaff, reviewNotice, WEEKDAYS } from './roster-tools.js';
import { Alert, Empty } from './ui.js';

export function CoverageRules({ onClose, onChange }: { onClose: () => void; onChange: () => void }) {
  const rules = useRosterResource<{ rules: CoverageRule[] }>('coverage-rules');
  const [editing, setEditing] = useState<CoverageRule | 'new'>();
  function changed() { rules.refresh(); onChange(); }
  if (editing) return <CoverageEditor rule={editing === 'new' ? undefined : editing}
    onClose={() => setEditing(undefined)} onChange={changed} />;
  return <RosterDialog title="Coverage rules" hint="Set minimum staffing and skills by weekday." onClose={onClose}
    submitLabel="Done" onSubmit={async () => {}}>
    <Alert error={rules.error} />
    {!rules.data && !rules.error && <p role="status">Loading coverage rules…</p>}
    {rules.data?.rules.length === 0 && <Empty>No configured rules. Baseline DVM and technician warnings apply.</Empty>}
    {rules.data?.rules.map(rule => <article className="roster-detail-card" key={rule.id}>
      <div><h3>{rule.name}{!rule.active && ' (inactive)'}</h3>
        <p>{rule.min_doctors} DVM · {rule.min_technicians} tech · {rule.min_kennel} kennel</p>
        <p className="muted">{rule.weekdays.map(day => WEEKDAYS[day].slice(0, 3)).join(', ')}
          {rule.skill_requirements.map(item => ` · ${item.min_count} × ${item.skill}`)}</p>
      </div>
      <div><button type="button" className="btn" onClick={() => setEditing(rule)}>Edit rule</button></div>
    </article>)}
    <div><button type="button" className="btn" onClick={() => setEditing('new')}>New coverage rule</button></div>
  </RosterDialog>;
}

function CoverageEditor({ rule, onClose, onChange }: { rule?: CoverageRule; onClose: () => void; onChange: () => void }) {
  const [weekdays, setWeekdays] = useState(rule?.weekdays ?? WEEKDAYS.map((_, i) => i));
  const [skills, setSkills] = useState(rule?.skill_requirements ?? []);
  const path = rule ? `coverage-rules/${rule.id}` : 'coverage-rules';
  return <RosterDialog title={rule ? 'Edit coverage rule' : 'New coverage rule'} submitLabel="Save rule"
    onClose={onClose} onDelete={rule ? async () => { await api(path, 'DELETE'); onChange(); } : undefined}
    onSubmit={async values => {
      await api(path, rule ? 'PATCH' : 'POST', {
        name: values.name, weekdays, min_doctors: Number(values.min_doctors), min_technicians: Number(values.min_technicians),
        min_kennel: Number(values.min_kennel), skill_requirements: skills, active: Boolean(values.active),
      });
      onChange();
    }}>
    <label>Rule name<input name="name" defaultValue={rule?.name} maxLength={100} required /></label>
    <div className="roster-editor-grid">
      {([['min_doctors', 'Minimum DVMs'], ['min_technicians', 'Minimum technicians'], ['min_kennel', 'Minimum kennel staff']] as const)
        .map(([name, label]) => <label key={name}>{label}<input type="number" name={name} min={0} defaultValue={rule?.[name] ?? 0} required /></label>)}
    </div>
    <fieldset className="roster-subfields">
      <legend>Weekdays</legend>
      <div className="clinic-checks">{WEEKDAYS.map((day, i) => <label className="workflow-checkbox" key={day}>
        <input type="checkbox" checked={weekdays.includes(i)} onChange={e => setWeekdays(e.target.checked
          ? [...weekdays, i] : weekdays.filter(value => value !== i))} />{day}
      </label>)}</div>
    </fieldset>
    <fieldset className="roster-subfields">
      <legend>Skill minimums</legend>
      {skills.map((item, i) => <div className="roster-editor-grid" key={i}>
        <label>Skill<input value={item.skill} maxLength={60} required
          onChange={e => setSkills(skills.map((skill, j) => i === j ? { ...skill, skill: e.target.value } : skill))} /></label>
        <label>Minimum staff<input type="number" min={1} value={item.min_count} required
          onChange={e => setSkills(skills.map((skill, j) => i === j ? { ...skill, min_count: Number(e.target.value) } : skill))} /></label>
        <button className="btn" type="button" onClick={() => setSkills(skills.filter((_, j) => i !== j))}>Remove skill</button>
      </div>)}
      <div><button className="btn" type="button" onClick={() => setSkills([...skills, { skill: '', min_count: 1 }])}>Add skill</button></div>
    </fieldset>
    <label className="workflow-checkbox"><input name="active" type="checkbox" defaultChecked={rule?.active ?? true} />Active</label>
  </RosterDialog>;
}

export function ShiftRotations({ today, canManage }: { today: string; canManage: boolean }) {
  const data = useRosterResource<{ templates: StaffRotation[] }>('staff-rotations');
  const { staff, error } = useRosterStaff(today);
  const [editing, setEditing] = useState<StaffRotation | 'new'>();
  const [applying, setApplying] = useState<StaffRotation>();
  const [notice, setNotice] = useState('');
  return <section className="panel">
    <div className="panel-head"><div><h2>Multi-week shift rotations</h2><p>Define repeating weeks and apply them to a staff member.</p></div>
      {canManage && <button className="btn primary" type="button" onClick={() => setEditing('new')}>New rotation</button>}
    </div>
    <Alert error={data.error || error} />
    {notice && <p className="workflow-notice settings-notice" role="status">{notice}</p>}
    {!data.data && !data.error && <p className="workflow-body" role="status">Loading shift rotations…</p>}
    {data.data?.templates.length === 0 && <Empty>No multi-week shift rotations configured.</Empty>}
    <div className="roster-card-list">{data.data?.templates.map(template => <article className="roster-detail-card" key={template.id}>
      <div><h3>{template.name}{!template.active && ' (inactive)'}</h3>
        <p className="muted">{template.cycle_weeks} week cycle · {template.slots.length} slots</p></div>
      {template.notes && <p>{template.notes}</p>}
      <details><summary>Rotation slots</summary><ul>
        {template.slots.map(slot => <li key={`${slot.week_index}-${slot.weekday}-${slot.start_time}`}>
          Week {slot.week_index + 1} · {WEEKDAYS[slot.weekday]} · {formatTime(slot.start_time)}–{formatTime(slot.end_time)} · {slot.kind === 'shift' ? 'Shift' : 'On call'}
          {slot.notes ? ` · ${slot.notes}` : ''}
        </li>)}
      </ul></details>
      {canManage && <div className="actions">
        <button className="btn" type="button" onClick={() => setEditing(template)}>Edit rotation</button>
        {template.active && <button className="btn primary" type="button" onClick={() => setApplying(template)}>Apply rotation</button>}
      </div>}
    </article>)}</div>
    {editing && <RotationEditor template={editing === 'new' ? undefined : editing} onClose={() => setEditing(undefined)} onChange={data.refresh} />}
    {applying && <RosterDialog title={`Apply ${applying.name}`} submitLabel="Apply rotation" onClose={() => setApplying(undefined)}
      hint="The first seven days use week 1. Existing overlapping work or time off is skipped."
      onSubmit={async values => {
        const result = await api<{ created: number; skipped: number; flagged_appointments: unknown[] }>(
          `staff-rotations/${applying.id}/apply`, 'POST', { staff_id: values.staff_id, start_date: values.start_date, weeks: Number(values.weeks) });
        setNotice(`Rotation applied: ${result.created} added, ${result.skipped} skipped.${reviewNotice(result)}`);
      }}>
      <StaffSelect staff={staff} />
      <div className="roster-editor-grid">
        <label>Start date<input name="start_date" type="date" defaultValue={today} required /></label>
        <label>Weeks to schedule<input name="weeks" type="number" min={1} max={12} defaultValue={applying.cycle_weeks} required /></label>
      </div>
    </RosterDialog>}
  </section>;
}

const defaultSlot: RotationSlot = { week_index: 0, weekday: 0, start_time: '09:00', end_time: '17:00', kind: 'shift', notes: '' };

function RotationEditor({ template, onClose, onChange }: { template?: StaffRotation; onClose: () => void; onChange: () => void }) {
  const [cycle, setCycle] = useState(template?.cycle_weeks ?? 2);
  const [slots, setSlots] = useState(template?.slots ?? [defaultSlot]);
  const path = template ? `staff-rotations/${template.id}` : 'staff-rotations';
  function change(index: number, values: Partial<RotationSlot>) {
    setSlots(current => current.map((slot, i) => i === index ? { ...slot, ...values } : slot));
  }
  return <RosterDialog title={template ? 'Edit shift rotation' : 'New shift rotation'} submitLabel="Save rotation"
    onClose={onClose} onDelete={template ? async () => { await api(path, 'DELETE'); onChange(); } : undefined}
    onSubmit={async values => {
      await api(path, template ? 'PATCH' : 'POST', {
        name: values.name, cycle_weeks: cycle, notes: values.notes, active: Boolean(values.active), slots,
      });
      onChange();
    }}>
    <div className="roster-editor-grid">
      <label>Rotation name<input name="name" maxLength={100} defaultValue={template?.name} required /></label>
      <label>Weeks per cycle<input type="number" min={1} max={8} value={cycle} onChange={e => setCycle(Number(e.target.value))} required /></label>
    </div>
    <label>Notes<input name="notes" maxLength={300} defaultValue={template?.notes} /></label>
    <label className="workflow-checkbox"><input name="active" type="checkbox" defaultChecked={template?.active ?? true} />Active</label>
    {slots.map((slot, i) => <fieldset className="roster-subfields" key={i}>
      <legend>Slot {i + 1}</legend>
      <div className="roster-editor-grid">
        <label>Cycle week<input type="number" min={1} max={cycle} value={slot.week_index + 1}
          onChange={e => change(i, { week_index: Number(e.target.value) - 1 })} required /></label>
        <label>Weekday<select value={slot.weekday} onChange={e => change(i, { weekday: Number(e.target.value) })}>
          {WEEKDAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}
        </select></label>
        <label>Start time<input type="time" value={slot.start_time} onChange={e => change(i, { start_time: e.target.value })} required /></label>
        <label>End time<input type="time" value={slot.end_time} onChange={e => change(i, { end_time: e.target.value })} required /></label>
        <label>Shift type<select value={slot.kind} onChange={e => change(i, { kind: e.target.value === 'on_call' ? 'on_call' : 'shift' })}>
          <option value="shift">Shift</option><option value="on_call">On call</option>
        </select></label>
        <label>Slot notes<input value={slot.notes} maxLength={300} onChange={e => change(i, { notes: e.target.value })} /></label>
      </div>
      {slots.length > 1 && <div><button className="btn" type="button" onClick={() => setSlots(slots.filter((_, j) => j !== i))}>Remove slot</button></div>}
    </fieldset>)}
    <div><button className="btn" type="button" onClick={() => setSlots([...slots, defaultSlot])}>Add slot</button></div>
  </RosterDialog>;
}
