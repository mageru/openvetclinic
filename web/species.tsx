import { useEffect, useState, type FormEvent } from 'react';
import { api, errorText } from './api.js';
import { Alert, formValues } from './ui.js';

type Breed = { id: string; name: string; active: boolean; sort_order: number };
export type Species = Breed & { category: string; breeds: Breed[] };

const categories = [
  ['companion', 'Companion'], ['avian', 'Avian'], ['reptile', 'Reptile'],
  ['small_mammal', 'Small mammal'], ['equine', 'Equine'], ['livestock', 'Livestock'], ['other', 'Other'],
];

function ListEntryForm({ label, entry, onSave }: {
  label: 'Species' | 'Breed'; entry?: Species | Breed; onSave: (values: object) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    const values = formValues(event);
    setBusy(true); setError('');
    try {
      await onSave({ name: values.name, sort_order: Number(values.sort_order), active: values.active === 'on',
        ...(label === 'Species' ? { category: values.category } : {}) });
      if (!entry) form.reset();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <form onSubmit={submit}>
    <Alert error={error} />
    <div className="form-grid">
      <label>{label} name<input name="name" required maxLength={label === 'Species' ? 50 : 80} defaultValue={entry?.name} /></label>
      {label === 'Species' && <label>Category<select name="category" defaultValue={entry && 'category' in entry ? entry.category : 'other'}>
        {categories.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>}
      <label>Display order<input name="sort_order" type="number" min={0} max={10000} required defaultValue={entry?.sort_order ?? 0} /></label>
      <label className="checkbox-label"><input name="active" type="checkbox" defaultChecked={entry?.active ?? true} /> Active</label>
    </div>
    <div className="actions"><button className="btn primary" disabled={busy}>{entry ? 'Save ' : 'Add '}{label.toLowerCase()}</button></div>
  </form>;
}

export function SpeciesSettings() {
  const [list, setList] = useState<Species[]>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api<Species[]>('species/manage', 'GET', undefined, { signal: controller.signal }).then(setList)
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, []);
  async function save(path: string, method: string, values: object, isSpecies = false) {
    const row = await api<Breed>(path, method, values);
    if (isSpecies) setSelected(row.id);
    setList(await api<Species[]>('species/manage'));
    setNotice('List updated.');
  }
  const entry = list?.find(row => row.id === selected);
  return <section id="species-settings" className="panel">
    <div className="panel-head"><div><h2>Species and breeds</h2>
      <p>Manage patient form suggestions. Inactive entries are hidden from suggestions; existing patient records keep their values.</p></div></div>
    <div className="detail-form workflow-stack">
      <Alert error={error} />
      {notice && <p role="status">{notice}</p>}
      {list && <>
      <label>Species to manage<select value={selected} onChange={e => { setSelected(e.target.value); setNotice(''); }}>
        <option value="">Add a species</option>
        {list.map(row => <option key={row.id} value={row.id}>{row.name}{row.active ? '' : ' (inactive)'}</option>)}
      </select></label>
      <ListEntryForm key={entry?.id ?? 'new'} label="Species" entry={entry} onSave={values =>
        save(entry ? 'species/' + entry.id : 'species', entry ? 'PATCH' : 'POST', values, true)} />
      {entry && <section className="workflow-stack" key={entry.id}>
        <h3>{entry.name} breeds</h3>
        {entry.breeds.map(breed => <details key={breed.id}>
          <summary>{breed.name}{breed.active ? '' : ' (inactive)'}</summary>
          <ListEntryForm label="Breed" entry={breed} onSave={values =>
            save(`species/${entry.id}/breeds/${breed.id}`, 'PATCH', values)} />
        </details>)}
        <h4>Add a breed</h4>
        <ListEntryForm label="Breed" onSave={values => save(`species/${entry.id}/breeds`, 'POST', values)} />
      </section>}
      </>}
    </div>
  </section>;
}
