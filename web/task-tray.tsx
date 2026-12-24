import { useState, type FormEvent } from 'react';
import { formatDateTime, formatRelativeTime } from './api.js';
import type { ParkedTask } from './drafts.js';
import { Alert, Dialog, formValues } from './ui.js';

export function ParkTaskDialog({ label, onPark, onClose }: {
  label: string; onPark: (note: string) => string; onClose: () => void;
}) {
  const [error, setError] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    setError(onPark(formValues(event).note.trim()));
  }
  return <Dialog title="Park task" hint={label} onClose={onClose}>
    <form onSubmit={submit} className="detail-form">
      <p>Save a shortcut back to this task. Existing drafts stay where they are.</p>
      <label>Note (optional)<textarea name="note" rows={2} maxLength={200} /></label>
      <Alert error={error} />
      <div className="dialog-actions"><button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary">Park task</button></div>
    </form>
  </Dialog>;
}

export function ParkedTasksTray({ tasks, onResume, onDismiss, onClose, error }: {
  tasks: ParkedTask[]; onResume: (task: ParkedTask) => void; onDismiss: (task: ParkedTask) => void;
  onClose: () => void; error: string;
}) {
  return <Dialog title={`Parked tasks (${tasks.length})`} onClose={onClose}>
    <Alert error={error} />
    {tasks.length ? <ul className="parked-tasks">{tasks.map(task => <li key={task.id}>
      <div><strong>{task.label}</strong>
        <time dateTime={task.parkedAt}>{formatDateTime(task.parkedAt)} · {formatRelativeTime(task.parkedAt)}</time>
        {task.note && <p>{task.note}</p>}
      </div>
      <div className="billing-inline">
        <button type="button" className="btn compact primary" aria-label={'Resume ' + task.label}
          onClick={() => onResume(task)}>Resume</button>
        <button type="button" className="btn compact" aria-label={'Dismiss ' + task.label}
          onClick={() => onDismiss(task)}>Dismiss</button>
      </div>
    </li>)}</ul> : <p>No tasks parked. Park a task to keep it handy when you switch work.</p>}
  </Dialog>;
}
