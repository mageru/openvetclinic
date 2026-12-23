import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, errorText, type ClinicStaffOption, type RosterResponse } from './api.js';
import { Alert, Dialog, formValues } from './ui.js';

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export function useRosterResource<T>(path: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    api<T>(path).then(value => { if (active) { setData(value); setError(''); } })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [path, revision]);
  return { data, error, refresh: () => setRevision(v => v + 1) };
}

export function useRosterStaff(today: string) {
  const { data, error } = useRosterResource<RosterResponse>(`staff-shifts?start=${today}&end=${today}&all_staff=true`);
  return { staff: data?.staff ?? [], error };
}

export function StaffSelect({ staff, label = 'Staff member', exclude, value, onChange }: {
  staff: ClinicStaffOption[]; label?: string; exclude?: string; value?: string; onChange?: (value: string) => void;
}) {
  return <label>{label}<select name="staff_id" required value={value} defaultValue={value === undefined ? '' : undefined}
    onChange={onChange ? e => onChange(e.target.value) : undefined}>
    <option value="">Choose staff member</option>
    {staff.filter(member => member.id !== exclude).map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
  </select></label>;
}

export function RosterDialog({ title, hint, onClose, onSubmit, submitLabel, children, onDelete }: {
  title: string; hint?: string; onClose: () => void; submitLabel: string; children?: ReactNode;
  onSubmit: (values: Record<string, string>) => Promise<void>; onDelete?: () => Promise<void>;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function run(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); onClose(); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    void run(() => onSubmit(values));
  }
  return <Dialog title={title} hint={hint} onClose={() => { if (!busy) onClose(); }}>
    <form className="roster-editor" onSubmit={save}>
      <Alert error={error} />
      <fieldset className="roster-fields" disabled={busy}>
        {children}
        <div className="actions">
          {onDelete && <button type="button" className="btn" onClick={() => {
            if (window.confirm(`Delete this configuration? Existing shifts will not be removed.`)) void run(onDelete);
          }}>Delete</button>}
          <button className="btn primary" type="submit">{submitLabel}</button>
        </div>
      </fieldset>
    </form>
  </Dialog>;
}

export function reviewNotice(result: { flagged_appointments?: unknown[] }) {
  const count = result.flagged_appointments?.length ?? 0;
  return count ? ` ${count} booked appointment${count === 1 ? '' : 's'} flagged for scheduling review.` : '';
}
