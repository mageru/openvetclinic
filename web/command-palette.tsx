import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { api, errorText, money } from './api.js';
import { Icon } from './ui.js';

type SearchResults = {
  clients: { id: string; name: string; phone: string; email: string }[];
  pets: { id: string; client_id: string; name: string; species: string; microchip: string; rabies_tag: string; client_name: string }[];
  invoices: { id: string; appointment_id: string; invoice_number: string; client_name: string; pet_name: string | null;
    currency: string; total_minor: string; status: string }[];
};

export type PaletteCommand = { id: string; label: string; hint?: string; run: () => void };

export function CommandPalette({ commands, canOpenChart, patientsOnly, initialQuery, onNavigate, onClose }: {
  commands: PaletteCommand[];
  canOpenChart: boolean;
  patientsOnly?: boolean;
  initialQuery?: string;
  onNavigate: (route: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(initialQuery ?? '');
  const [active, setActive] = useState<string>();
  const [search, setSearch] = useState<{ query: string; results?: SearchResults; error?: string }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const prefix = useId();
  const term = query.trim();

  useEffect(() => {
    const element = dialog.current!;
    const trigger = document.activeElement;
    element.showModal();
    input.current?.focus();
    return () => {
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  useEffect(() => {
    if (!term) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<SearchResults>('search?' + new URLSearchParams({ q: term }), 'GET', undefined,
        { signal: controller.signal, passive: true })
        .then(results => { if (!controller.signal.aborted) setSearch({ query: term, results }); })
        .catch(e => { if (!controller.signal.aborted) setSearch({ query: term, error: errorText(e) }); });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [term]);

  const current = search?.query === term ? search : undefined;
  const groups: [string, PaletteCommand[]][] = [
    ['Commands', commands.filter(command => term.toLowerCase().split(/\s+/).every(word =>
      (command.label + ' ' + (command.hint ?? '')).toLowerCase().includes(word)))],
    ['Clients', current?.results?.clients.map(client => ({
      id: 'client-' + client.id, label: client.name, hint: [client.phone, client.email].filter(Boolean).join(' · '),
      run: () => onNavigate('clients/' + client.id),
    })) ?? []],
    ['Pets', current?.results?.pets.map(pet => ({
      id: 'pet-' + pet.id, label: pet.name,
      hint: [pet.client_name, pet.species, pet.microchip && 'Microchip ' + pet.microchip, pet.rabies_tag && 'Rabies tag ' + pet.rabies_tag]
        .filter(Boolean).join(' · '),
      run: () => onNavigate(canOpenChart ? 'chart/' + pet.id : 'clients/' + pet.client_id),
    })) ?? []],
    ['Invoices', current?.results?.invoices.map(invoice => ({
      id: 'invoice-' + invoice.id, label: 'Invoice #' + invoice.invoice_number,
      hint: [invoice.client_name, invoice.pet_name, money(invoice.total_minor, invoice.currency), invoice.status].filter(Boolean).join(' · '),
      run: () => onNavigate('checkout/' + invoice.appointment_id),
    })) ?? []],
  ];
  if (patientsOnly) groups.splice(0, groups.length, ...groups.filter(([label]) => label === 'Pets'));
  const options = groups.flatMap(([, entries]) => entries);
  const index = Math.max(0, options.findIndex(entry => entry.id === active));
  const selected = options[index];
  const optionId = (id: string) => prefix + '-' + id;

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !selected) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      selected.run();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = options[(index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length];
      setActive(next.id);
      document.getElementById(optionId(next.id))?.scrollIntoView({ block: 'nearest' });
    }
  }

  return <dialog className="command-palette" ref={dialog} aria-labelledby={prefix + '-title'}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="palette-body">
      <div className="dialog-head"><h2 id={prefix + '-title'}>{patientsOnly ? 'Find a patient' : 'Search workspace'}</h2>
        <button type="button" className="btn icon-btn" aria-label="Close command palette" onClick={onClose}><Icon name="cross" /></button></div>
      <label className="search"><span className="sr-only">{patientsOnly ? 'Search patients' : 'Search records and commands'}</span><Icon name="search" />
        <input ref={input} type="text" role="combobox" aria-expanded={true} aria-autocomplete="list" aria-controls={prefix + '-results'}
          aria-activedescendant={selected && optionId(selected.id)} placeholder={patientsOnly ? 'Find a patient by name or ID…' : 'Find a client, pet, invoice or command…'}
          maxLength={100} value={query} onChange={e => { setQuery(e.target.value); setActive(undefined); }} onKeyDown={onKeyDown} /></label>
      <div id={prefix + '-results'} className="palette-results" role="listbox" aria-label="Search results">
        {groups.map(([label, entries]) => entries.length > 0 && <div role="group" aria-label={label} key={label}>
          <p className="eyebrow" aria-hidden="true">{label}</p>
          {entries.map(entry => <div role="option" id={optionId(entry.id)} key={entry.id} aria-selected={entry.id === selected?.id}
            onMouseDown={e => e.preventDefault()} onClick={entry.run}>
            <strong>{entry.label}</strong>{entry.hint && <span>{entry.hint}</span>}
          </div>)}
        </div>)}
      </div>
      {term && !current && <p className="muted" role="status">Searching records…</p>}
      {current?.error && <p className="error" role="alert">Search failed: {current.error}</p>}
      {current?.results && !options.length && <p className="muted" role="status">No results found.</p>}
      <p className="palette-keys"><kbd>↑</kbd> <kbd>↓</kbd> Move <kbd>Enter</kbd> Open <kbd>Esc</kbd> Close</p>
    </div>
  </dialog>;
}
