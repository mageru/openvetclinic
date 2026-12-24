import { useEffect, useId, useState, type FormEvent } from 'react';
import { amount, catalogKinds, clinicalOrderTypes, defaultDispenseUnit, dispenseUnitsByKind, estimateLineCharged, estimateLines, feeLevels, isDispenseUnitForKind, paymentMethods, range, taxCategories, type CatalogItem, type Charge, type ChargeReconciliation, type ClinicalOrder, type Estimate, type FeeLevel, type MissedCharge, type Price } from '../shared/billing.js';
import type { ClinicalBillingOptions } from '../shared/dental-anesthesia.js';
import { patientRegistryPermissions } from '../shared/rbac.js';
import { api, can, errorText, money, methods, formatDate, formatDateTime, type Appointment, type AuthUser, type Clinic, type Reconciliation } from './api.js';
import { estimateDraftKey, readDraft, useNavigationWarning, writeDraft } from './drafts.js';
import { useConfirmPatient } from './patient-context.js';
import { Alert, Dialog, PatientBanner } from './ui.js';

const levelLabel = (level: FeeLevel) => ({ standard: 'Standard', after_hours: 'After hours', staff: 'Staff', shelter: 'Shelter / rescue' })[level];
const taxLabels = { standard: 'Standard', medical_exempt: 'Medical exempt', retail: 'Retail', reduced: 'Reduced' };
const cents = (input: FormData, key: string) => Math.round(Number(input.get(key)) * 100);
const formData = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault();
  return new FormData(event.currentTarget);
};

function LevelSelect({ value, onChange }: { value: FeeLevel; onChange: (next: FeeLevel) => void }) {
  return <label>Fee level<select name="level" value={value} onChange={e => onChange(e.target.value as FeeLevel)}>
    {feeLevels.map(level => <option key={level} value={level}>{levelLabel(level)}</option>)}
  </select></label>;
}

function PriceSource({ price }: { price: Price }) {
  return <small className="price-source">{price.code} · {levelLabel(price.level)} · {formatDate(price.effective_on)}
    {price.override_reason && ' · Override: ' + price.override_reason}</small>;
}

function Adjustment({ price, quantity, currency, taxExempt }: { price: Price; quantity: number; currency: string; taxExempt?: boolean }) {
  const { fee_minor, discount_minor, tax_minor } = amount(price, quantity, { taxExempt });
  return <small className="price-source">
    Fee {money(fee_minor, currency)} · Discount {money(discount_minor, currency)} · Tax {money(tax_minor, currency)}
    {taxExempt ? ' (client exempt)' : price.tax_category === 'medical_exempt' ? ' (medical exempt)' : ''}
  </small>;
}

function effective(item: CatalogItem, level: FeeLevel, today: string) {
  return item.fees.find(fee => fee.level === level && fee.effective_on <= today);
}

function markupUnitPrice(cost: number, units: number, markup: number) {
  return Math.floor((cost * (10000 + markup) + 5000 * units) / (10000 * units));
}

function catalogPrice(item: CatalogItem, items: CatalogItem[], level: FeeLevel, today: string): Price | undefined {
  if (!item.active) return;
  const base = { id: item.id, level, effective_on: today, unit_price_minor: 0,
    minimum_minor: 0, dispensing_minor: 0, discount_bps: 0, tax_bps: 0 };
  const details = { code: item.code, description: item.description, tax_category: item.tax_category };
  if (item.kind === 'bundle' && item.components.length) {
    const components = item.components.flatMap(part => {
      const row = items.find(row => row.id === part.item_id && row.kind !== 'bundle');
      const price = row && catalogPrice(row, items, level, today);
      return price ? [{ ...part, price }] : [];
    });
    if (components.length && components.length === item.components.length) return { ...base, ...details, components };
    return;
  }
  const fee = effective(item, level, today);
  if (fee) return { ...fee, ...details };
  if (level === 'standard' && item.kind === 'product' && item.markup_bps !== null) {
    return { ...base, ...details, unit_price_minor: markupUnitPrice(item.purchase_cost_minor, item.units_per_purchase, item.markup_bps) };
  }
}

function Options({ items, level, clinic }: { items: CatalogItem[]; level: FeeLevel; clinic: Clinic }) {
  return <><option value="">Select an item</option>{items.map(item => {
    const price = catalogPrice(item, items, level, clinic.today);
    return price && <option key={item.id} value={item.id}>{item.code} · {item.description} · {price.components
      ? 'Bundle' : money(price.unit_price_minor, clinic.currency)}</option>;
  })}</>;
}

const kindLabels = { service: 'Service', product: 'Product', bundle: 'Bundle' };

export function CatalogScreen({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('all');
  const [status, setStatus] = useState('active');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const item = items.find(row => row.id === selected);
  const manage = can(user, 'catalog.manage');
  const load = async () => setItems(await api<CatalogItem[]>('catalog'));
  useEffect(() => { void load().catch(e => setError(errorText(e))); }, []);
  const query = search.trim().toLowerCase();
  const matching = items.filter(row => (kind === 'all' || row.kind === kind)
    && (status === 'all' || row.active === (status === 'active'))
    && [row.code, row.description, row.category, row.barcode].some(value => value?.toLowerCase().includes(query)));

  const open = (id: string) => { setNotice(''); setSelected(id); };
  return <div className="billing-stack">
    <header className="page-head"><div><div className="eyebrow">BILLING ADMINISTRATION</div><h1>Price catalog</h1>
      <p>Find services, products, and bundles. Set prices or schedule changes in advance.</p></div>
      {can(user, 'billing.reconcile') && <a className="btn" href="#reconciliation">End-of-day reconciliation</a>}</header>
    <Alert error={error} />{notice && <p role="status" className="reconnecting">{notice}</p>}
    <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Catalog items</h2><p>Select an item to see its pricing and details.</p></div>
        {manage && <button className="btn primary" onClick={() => open('new')}>New item</button>}</div>
      <div className="catalog-toolbar">
        <label>Search catalog<input type="search" placeholder="Code, description, category or barcode" value={search}
          onChange={e => setSearch(e.target.value)} /></label>
        <label>Item kind<select value={kind} onChange={e => setKind(e.target.value)}><option value="all">All kinds</option>
          {catalogKinds.map(value => <option key={value} value={value}>{kindLabels[value]}s</option>)}</select></label>
        <label>Status<select value={status} onChange={e => setStatus(e.target.value)}>
          <option value="active">Active</option><option value="all">All statuses</option><option value="retired">Retired</option>
        </select></label>
      </div>
      <div className="table-scroll"><table><thead><tr><th>Code</th><th>Item</th><th>Category</th><th>Standard fee</th><th>Status</th><th>Details</th></tr></thead>
        <tbody>{matching.map(row => {
          const price = catalogPrice({ ...row, active: true }, items, 'standard', clinic.today);
          return <tr className="catalog-row" key={row.id} onClick={() => open(row.id)}>
            <td>{row.code}</td><td>{row.description}<small className="price-source">{kindLabels[row.kind]} · {row.unit}</small></td>
            <td>{row.category}<small className="price-source">{taxLabels[row.tax_category]} tax</small></td>
            <td>{price ? money(price.components ? amount(price, 1).total_minor : price.unit_price_minor, clinic.currency) : 'No price set'}
              {price && row.kind === 'bundle' && <small className="price-source">Bundle</small>}
              {price && row.kind === 'product' && !effective(row, 'standard', clinic.today) && <small className="price-source">Markup</small>}</td>
            <td>{row.active ? 'Active' : 'Retired'}</td><td><button className="btn compact"
              aria-label={(manage ? 'Manage ' : 'View ') + row.code}>{manage ? 'Manage' : 'View'}</button></td></tr>;
        })}</tbody></table></div>
      {!matching.length && <p className="detail-form muted">{items.length ? 'No items match these filters.' : 'No catalog items yet.'}</p>}
    </section>
    {(item || selected === 'new') && <CatalogDialog key={selected} item={item} items={items} clinic={clinic} manage={manage}
      onClose={() => setSelected(null)} onSave={async message => { await load(); setNotice(message); }} />}
  </div>;
}

function CatalogDialog({ item, items, clinic, manage, onClose, onSave }: {
  item?: CatalogItem; items: CatalogItem[]; clinic: Clinic; manage: boolean;
  onClose: () => void; onSave: (message: string) => Promise<void>;
}) {
  const [tab, setTab] = useState<'pricing' | 'details'>('pricing');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function save(work: () => Promise<unknown>, message: string, close = false) {
    setBusy(true); setError(''); setNotice('');
    try {
      await work(); await onSave(message);
      if (close) onClose(); else setNotice(message);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const isPricing = item && (tab === 'pricing' || !manage);
  return <Dialog title={item?.description ?? 'New catalog item'} hint={item
    ? [item.code, kindLabels[item.kind], item.active ? 'Active' : 'Retired'].join(' · ')
    : 'Add a service, product, or bundle to your price catalog.'} onClose={() => { if (!busy) onClose(); }}>
    <div className="catalog-dialog billing-stack">
      {item && manage && <nav aria-label="Manage catalog item" className="billing-inline catalog-tabs">
        <button type="button" className="btn compact" aria-pressed={tab === 'pricing'} disabled={busy}
          onClick={() => { setTab('pricing'); setError(''); setNotice(''); }}>Pricing</button>
        <button type="button" className="btn compact" aria-pressed={tab === 'details'} disabled={busy}
          onClick={() => { setTab('details'); setError(''); setNotice(''); }}>Item details</button>
      </nav>}
      <Alert error={error} />{notice && <p className="reconnecting" role="status">{notice}</p>}
      {isPricing ? <CatalogPricing item={item} items={items} clinic={clinic} manage={manage} busy={busy}
        onSchedule={fee => save(() => api('catalog/' + item.id + '/fees', 'POST', fee), 'Price change saved.')} />
      : <CatalogItemForm item={item} items={items} clinic={clinic} busy={busy} onCancel={onClose}
        onSubmit={body => item
          ? save(() => api('catalog/' + item.id, 'PUT', { ...body, active: item.active }), 'Item details saved.')
          : save(() => api('catalog', 'POST', body), 'Catalog item created.', true)}
        onToggleActive={item && (() => save(() => api('catalog/' + item.id, 'PUT', {
          ...item, components: undefined, active: !item.active,
        }), item.active ? 'Catalog item retired.' : 'Catalog item reactivated.'))} />}
    </div>
  </Dialog>;
}

const feeFields = [
  ['minimum', 'Minimum'],
  ['dispensing', 'Dispensing fee'],
  ['discount', 'Discount %'],
  ['tax', 'Tax %'],
] as const;
const feeInputs = (data: FormData, level: FeeLevel) => ({
  level, effective_on: data.get('effective_on'), unit_price_minor: cents(data, 'price'), minimum_minor: cents(data, 'minimum'),
  dispensing_minor: cents(data, 'dispensing'), discount_bps: cents(data, 'discount'), tax_bps: cents(data, 'tax'),
});

function FeeAdjustments({ values, onChange }: {
  values?: readonly (string | number)[]; onChange?: (index: number, value: string) => void;
}) {
  return <div className="catalog-fields">{feeFields.map(([key, label], index) => <label key={key}>{label}
    <input type="number" name={key} min="0" max={index < 2 ? 100000 : 100} step=".01"
      {...(onChange ? { value: values?.[index], onChange: e => onChange(index, e.target.value) } : { defaultValue: 0 })} />
  </label>)}</div>;
}

function CatalogItemForm({ item, items, clinic, busy, onCancel, onSubmit, onToggleActive }: {
  item?: CatalogItem; items: CatalogItem[]; clinic: Clinic; busy: boolean; onCancel: () => void;
  onSubmit: (body: object) => void; onToggleActive?: () => void;
}) {
  const [kind, setKind] = useState(item?.kind ?? 'service');
  const [unit, setUnit] = useState(item?.unit ?? defaultDispenseUnit(kind));
  const unitId = useId();
  const unitHelpId = useId();
  const legacyUnit = item?.kind === kind && !isDispenseUnitForKind(kind, item.unit) ? item.unit : undefined;
  const [components, setComponents] = useState(item?.components ?? []);
  const [units, setUnits] = useState(String(item?.units_per_purchase ?? 1));
  const [cost, setCost] = useState(item ? String(item.purchase_cost_minor / 100) : '');
  const [markup, setMarkup] = useState(item?.markup_bps == null ? '' : String(item.markup_bps / 100));
  const [fixedPrice, setFixedPrice] = useState('');
  const markupPrice = kind === 'product' && markup !== '' && cost !== '' && Number(units) >= 1
    ? markupUnitPrice(Math.round(Number(cost) * 100), Number(units), Math.round(Number(markup) * 100)) : undefined;
  const initialFee = !item && kind !== 'bundle';
  const categories = [...new Set(items.map(row => row.category))].sort();
  const updatePart = (index: number, fields: Partial<CatalogItem['components'][number]>) =>
    setComponents(rows => rows.map((part, i) => i === index ? { ...part, ...fields } : part));
  return <form className="billing-stack" onSubmit={e => {
    const data = formData(e);
    const nextComponents = kind === 'bundle' ? components : [];
    onSubmit({
      code: data.get('code') ?? undefined, description: data.get('description'), kind, category: data.get('category'),
      unit, tax_category: data.get('tax_category'), barcode: data.get('barcode') || null,
      purchase_unit: data.get('purchase_unit') || null, units_per_purchase: kind === 'product' ? Number(units) : 1,
      purchase_cost_minor: kind === 'product' ? cents(data, 'purchase_cost') : 0,
      markup_bps: kind === 'product' && markup !== '' ? cents(data, 'markup') : null,
      track_stock: data.has('track_stock'),
      components: JSON.stringify(item?.components) === JSON.stringify(nextComponents) ? undefined : nextComponents,
      initial_fee: initialFee && fixedPrice !== '' ? feeInputs(data, 'standard') : undefined,
    });
  }}>
    <div className="catalog-fields">
      <label>Kind<select name="kind" value={kind} onChange={e => {
        const next = e.target.value as CatalogItem['kind'];
        if (!isDispenseUnitForKind(next, unit)) setUnit(defaultDispenseUnit(next));
        setKind(next);
      }}>{catalogKinds.map(value => <option key={value} value={value}>{kindLabels[value]}</option>)}</select></label>
      <label>Code<input name="code" defaultValue={item?.code} disabled={!!item} required maxLength={32} /></label>
      <label className="catalog-wide">Description<input name="description" defaultValue={item?.description} required maxLength={160} /></label>
      <label>Category<input name="category" list="catalog-categories" defaultValue={item?.category} required maxLength={60} /></label>
      <datalist id="catalog-categories">{categories.map(category => <option key={category} value={category} />)}</datalist>
      <div className="catalog-unit-field">
        <div className="catalog-unit-heading">
          <label htmlFor={unitId}>Dispense unit</label>
          <span className="catalog-unit-help">
            <button type="button" aria-label="About dispense units" aria-describedby={unitHelpId} onKeyDown={e => {
              if (e.key !== 'Escape') return;
              e.preventDefault();
              e.stopPropagation();
              e.currentTarget.blur();
            }}>?</button>
            <span id={unitHelpId} role="tooltip">The unit used to bill clients, such as a visit, test, or dose.
              For tracked products, stock is also counted in this unit. For example, a box can contain 10 doses.</span>
          </span>
        </div>
        <select id={unitId} name="unit" value={unit} onChange={e => setUnit(e.target.value)} required>
          {legacyUnit && <option value={legacyUnit}>{legacyUnit} (existing unit)</option>}
          {dispenseUnitsByKind[kind].map(value => <option key={value} value={value}>{value}</option>)}
        </select>
      </div>
      <label>Tax category<select name="tax_category" defaultValue={item?.tax_category ?? 'standard'}>
        {taxCategories.map(value => <option value={value} key={value}>{taxLabels[value]}</option>)}</select></label>
      <label><span>Barcode <span className="muted">(optional)</span></span><input name="barcode" defaultValue={item?.barcode ?? ''} maxLength={80} /></label>
    </div>
    {initialFee && <section className="catalog-section">
      <h3>Standard pricing</h3>
      <div className="catalog-fields">
        <label>Unit price ({clinic.currency}, optional)<input type="number" name="price" min="0" max="100000" step=".01"
          value={fixedPrice} onChange={e => setFixedPrice(e.target.value)} placeholder="0.00" /></label>
      </div>
      <p className="muted">{kind === 'product'
        ? 'Leave blank to use configured markup or set prices only at other levels later.'
        : 'Leave blank to set prices only at other levels, such as Staff or Shelter / rescue, later.'}</p>
      {fixedPrice !== '' ? <details className="catalog-adjustments"><summary>Advanced pricing</summary>
        <div className="catalog-fields"><label>Effective date<input type="date" name="effective_on" defaultValue={clinic.today}
          required /></label></div>
        <FeeAdjustments />
      </details> : <p className="muted">Advanced pricing adjustments are available once you enter a Standard unit price.</p>}
    </section>}
    {kind === 'product' && <section className="catalog-section">
      <h3>Inventory &amp; cost</h3>
      <label className="billing-check"><input type="checkbox" name="track_stock" defaultChecked={item?.track_stock} /> Track inventory</label>
      <div className="catalog-fields">
        <label>Purchase unit<input name="purchase_unit" defaultValue={item?.purchase_unit ?? ''} placeholder="box, case" maxLength={40} /></label>
        <label>Dispense units per purchase unit<input type="number" name="units_per_purchase" min="1" max="10000"
          value={units} onChange={e => setUnits(e.target.value)} required /></label>
        <label>Cost per purchase unit ({clinic.currency})<input type="number" name="purchase_cost" min="0" max="100000" step=".01"
          value={cost} onChange={e => setCost(e.target.value)} required={markup !== ''} /></label>
        <label>Standard markup %<input type="number" name="markup" min="0" max="1000" step=".01"
          value={markup} onChange={e => setMarkup(e.target.value)} /></label>
      </div>
      <p className="muted">Markup applies when there is no effective fixed Standard price.</p>
      {markupPrice !== undefined && <p className="catalog-preview">Price with markup: <strong>{money(markupPrice, clinic.currency)}</strong> per {unit}</p>}
    </section>}
    {kind === 'bundle' && <section className="catalog-section">
      <h3>Bundle components</h3><p className="muted">Components keep their own prices and appear separately on the invoice.</p>
      {components.map((part, i) => <div className="catalog-component" key={i}>
        <label>Component {i + 1}<select value={part.item_id} required onChange={e => updatePart(i, { item_id: e.target.value })}>
          <option value="">Select an item</option>{items.filter(row => row.id !== item?.id && row.kind !== 'bundle'
            && (row.active || row.id === part.item_id)
            && (row.id === part.item_id || !components.some(other => other.item_id === row.id)))
            .map(row => <option key={row.id} value={row.id}>{row.code} · {row.description}{row.active ? '' : ' (retired)'}</option>)}</select></label>
        <label>Quantity<input type="number" min="1" max="999" required value={part.quantity || ''}
          onChange={e => updatePart(i, { quantity: Number(e.target.value) })} /></label>
        <button type="button" className="btn" aria-label={'Remove component ' + (i + 1)}
          onClick={() => setComponents(rows => rows.filter((_, index) => index !== i))}>Remove</button>
      </div>)}
      <div><button type="button" className="btn compact" disabled={components.length >= 20}
        onClick={() => setComponents(rows => [...rows, { item_id: '', quantity: 1 }])}>Add component</button></div>
      <BundleTotal components={components} items={items} clinic={clinic} />
    </section>}
    <div className="catalog-actions">
      {onToggleActive && <button type="button" className="btn catalog-toggle-active" disabled={busy} onClick={onToggleActive}>{item?.active ? 'Retire item' : 'Reactivate item'}</button>}
      {!item && <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>}
      <button className="btn primary" disabled={busy}>{item ? 'Save item details' : 'Create item'}</button>
    </div>
  </form>;
}

function BundleTotal({ components, items, clinic, showParts = false }: {
  components: CatalogItem['components']; items: CatalogItem[]; clinic: Clinic; showParts?: boolean;
}) {
  if (!components.length) return <p className="muted">Add components to see the Standard bundle total.</p>;
  const rows = components.map(part => {
    const item = items.find(row => row.id === part.item_id);
    const price = item && catalogPrice(item, items, 'standard', clinic.today);
    const total = price && Number.isInteger(part.quantity) && part.quantity > 0 ? amount(price, part.quantity).total_minor : undefined;
    return { part, item, total };
  });
  const total = rows.every(row => row.total !== undefined) ? rows.reduce((sum, row) => sum + (row.total ?? 0), 0) : undefined;
  return <>
    {showParts && <ul className="catalog-breakdown">{rows.map(({ part, item, total }) =>
      <li key={part.item_id}><span>{part.quantity} × {item?.description ?? 'Unavailable item'}</span>
        <strong>{total === undefined ? 'Not priced' : money(total, clinic.currency)}</strong></li>)}</ul>}
    <p className="catalog-preview">Standard bundle total: <strong>{total === undefined ? 'Not available' : money(total, clinic.currency)}</strong>
      {total === undefined && <small className="price-source">Every component needs a quantity and an active Standard price.</small>}</p>
  </>;
}

function CatalogPricing({ item, items, clinic, manage, busy, onSchedule }: {
  item: CatalogItem; items: CatalogItem[]; clinic: Clinic; manage: boolean; busy: boolean;
  onSchedule: (fee: ReturnType<typeof feeInputs>) => void;
}) {
  const [level, setLevel] = useState<FeeLevel>('standard');
  if (item.kind === 'bundle' && item.components.length > 0) return <section className="catalog-section">
    <h3>Bundle pricing</h3><p className="muted">The bundle uses the current prices of its components.</p>
    <BundleTotal components={item.components} items={items} clinic={clinic} showParts />
  </section>;
  const pricingItem = { ...item, active: true };
  return <>
    <section className="catalog-section">
      <h3>Current prices</h3>
      <div className="catalog-prices">{feeLevels.map(value => {
        const fee = catalogPrice(pricingItem, items, value, clinic.today);
        const label = <><span>{levelLabel(value)}</span><strong>{fee ? money(fee.unit_price_minor, clinic.currency) : 'Not set'}</strong>
          {fee && !effective(item, value, clinic.today) && <small>From markup</small>}</>;
        return manage ? <button type="button" className="catalog-price" key={value} aria-pressed={level === value}
          onClick={() => setLevel(value)} disabled={busy}>{label}</button> : <div className="catalog-price" key={value}>{label}</div>;
      })}</div>
    </section>
    {manage && <UpdateCatalogPrice key={level + ':' + item.fees.length} item={pricingItem} items={items} level={level}
      clinic={clinic} busy={busy} onSchedule={onSchedule} />}
    <section className="catalog-section">
      <h3>Fee history</h3>
      {!item.fees.length ? <p className="muted">No fixed prices have been scheduled yet.</p>
        : <div className="table-scroll"><table className="catalog-history"><thead><tr><th>Fee level</th><th>Effective date</th><th>Status</th>
          <th>Unit price</th><th>Minimum</th><th>Dispensing</th><th>Discount</th><th>Tax</th></tr></thead>
          <tbody>{item.fees.map(fee => <tr key={fee.id}><td>{levelLabel(fee.level)}</td><td>{formatDate(fee.effective_on, clinic)}</td>
            <td>{fee.effective_on > clinic.today ? 'Scheduled' : effective(item, fee.level, clinic.today)?.id === fee.id ? 'Current' : 'Historical'}</td>
            <td>{money(fee.unit_price_minor, clinic.currency)}</td><td>{money(fee.minimum_minor, clinic.currency)}</td>
            <td>{money(fee.dispensing_minor, clinic.currency)}</td><td>{fee.discount_bps / 100}%</td><td>{fee.tax_bps / 100}%</td></tr>)}</tbody>
        </table></div>}
    </section>
  </>;
}

function UpdateCatalogPrice({ item, items, level, clinic, busy, onSchedule }: {
  item: CatalogItem; items: CatalogItem[]; level: FeeLevel; clinic: Clinic; busy: boolean;
  onSchedule: (fee: ReturnType<typeof feeInputs>) => void;
}) {
  const occupiedToday = effective(item, level, clinic.today)?.effective_on === clinic.today;
  const tomorrow = new Date(clinic.today + 'T00:00:00Z');
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const [date, setDate] = useState(occupiedToday ? tomorrow.toISOString().slice(0, 10) : clinic.today);
  const [priceInput, setPriceInput] = useState<string>();
  const [adjustmentInputs, setAdjustmentInputs] = useState<Partial<Record<number, string>>>({});
  const price = date ? catalogPrice(item, items, level, date) : undefined;
  const value = priceInput ?? (price ? (price.unit_price_minor / 100).toFixed(2) : '');
  const defaults = [price?.minimum_minor ?? 0, price?.dispensing_minor ?? 0, price?.discount_bps ?? 0, price?.tax_bps ?? 0];
  const adjustments = defaults.map((field, index) => adjustmentInputs[index] ?? (field / 100).toFixed(2));
  const [minimum, dispensing, discount, tax] = adjustments.map(field => Math.round(Number(field) * 100));
  const summary = [
    minimum && 'minimum ' + money(minimum, clinic.currency), dispensing && 'dispensing ' + money(dispensing, clinic.currency),
    discount && discount / 100 + '% discount', tax && tax / 100 + '% tax',
  ].filter(Boolean).join(' · ');
  const duplicate = item.fees.some(fee => fee.level === level && fee.effective_on === date);
  const preview = value === '' ? undefined : amount({
    id: item.id, level, effective_on: date, code: item.code, description: item.description, tax_category: item.tax_category,
    unit_price_minor: Math.round(Number(value) * 100), minimum_minor: minimum, dispensing_minor: dispensing, discount_bps: discount, tax_bps: tax,
  }, 1).total_minor;
  return <form className="catalog-section" onSubmit={e => {
    const data = formData(e);
    if (!duplicate && !busy) onSchedule(feeInputs(data, level));
  }}>
    <div><h3>Update price</h3><p className="muted">{levelLabel(level)} · Previous prices are kept in fee history.</p></div>
    <div className="catalog-fields">
      <label>Unit price ({clinic.currency})<input type="number" name="price" value={value} min="0" max="100000" step=".01" required
        onChange={e => setPriceInput(e.target.value)} /></label>
      <label>Effective date<input type="date" name="effective_on" value={date} required aria-invalid={duplicate || undefined}
        aria-describedby={occupiedToday || duplicate ? 'catalog-date-hint' : undefined} onChange={e => setDate(e.target.value)} /></label>
    </div>
    {(occupiedToday || duplicate) && <p id="catalog-date-hint" className="muted" aria-live="polite">{duplicate
      ? 'This level already has a price for that date. Choose a different date.'
      : 'Today already has a price at this level, so the date starts at tomorrow.'}</p>}
    <details className="catalog-adjustments" open={defaults.some(Boolean)}>
      <summary>Adjustments: {summary || 'minimum, dispensing, discount, tax'}</summary>
      <FeeAdjustments values={adjustments} onChange={(index, next) => setAdjustmentInputs(fields => ({ ...fields, [index]: next }))} />
    </details>
    <div className="catalog-actions">
      <p className="catalog-preview">1 {item.unit} total: <strong>{preview === undefined ? '—' : money(preview, clinic.currency)}</strong></p>
      <button className="btn primary" disabled={busy || duplicate}>Save price change</button>
    </div>
  </form>;
}

const emptyLine = (key: number) => ({ key, item_id: '', low_quantity: 1, high_quantity: 1, optional: false });
type EstimateDraft = { version: number; lines: ReturnType<typeof emptyLine>[]; level: FeeLevel; expiry: string };

export function estimateDraftState(draftVersion: number | undefined, latestVersion: number, linkedVersion: number | undefined, openedDraft: boolean) {
  if (draftVersion === undefined) return 'none';
  if (draftVersion !== latestVersion) return 'outdated';
  return linkedVersion !== undefined && !openedDraft ? 'linked' : 'edit';
}

export function EstimateScreen({ id, clinic, user, initialVersion }: { id: string; clinic: Clinic; user: AuthUser; initialVersion?: number }) {
  const path = 'appointments/' + id;
  const [appointment, setAppointment] = useState<Appointment>();
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [history, setHistory] = useState<Estimate[]>([]);
  const [selected, setSelected] = useState(initialVersion);
  const draftKey = estimateDraftKey(user.id, id);
  const [draft, setDraft] = useState(() => readDraft<EstimateDraft>(draftKey));
  const [openedDraft, setOpenedDraft] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latest = history[0];
  const [shared, setShared] = useState<{ version: number; url: string; expires_at: string }>();
  const [copied, setCopied] = useState(false);
  const show = history.find(row => row.version === selected) ?? latest;
  const closed = !appointment || ['checked_out', 'cancelled', 'no_show'].includes(appointment.status);
  const ready = !closed && can(user, 'estimate.write');
  const draftState = estimateDraftState(draft?.version, latest?.version ?? 0, initialVersion, openedDraft);
  const editable = ready && draftState === 'edit';
  const { lines, level, expiry } = draft ?? { lines: [], level: 'standard' as const, expiry: clinic.today };
  useNavigationWarning(storageError && !!draft, 'Your estimate draft could not be kept in this tab. Leave and lose it?');
  const preview = lines.flatMap(line => {
    const row = catalog.find(item => item.id === line.item_id);
    const price = row && catalogPrice(row, catalog, level, clinic.today);
    return price ? [{ ...line, price }] : [];
  });
  useEffect(() => {
    let current = true;
    Promise.all([api<Appointment>(path), api<Estimate[]>(path + '/estimates'), api<CatalogItem[]>('catalog')]).then(([visit, estimates, items]) => {
      if (current) { setAppointment(visit); setHistory(estimates); setCatalog(items); }
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path]);
  function updateDraft(next?: EstimateDraft) {
    const saved = writeDraft(draftKey, next);
    if (saved || next) setDraft(next);
    setStorageError(!saved);
  }
  function edit() {
    setOpenedDraft(true);
    if (draft) return;
    updateDraft({
      version: latest?.version ?? 0,
      lines: latest?.lines.map(({ item_id, low_quantity, high_quantity, optional }, i) =>
        ({ item_id, low_quantity, high_quantity, optional, key: i + 1 })) ?? [emptyLine(1)],
      expiry: latest && latest.expires_on >= clinic.today ? latest.expires_on : clinic.today,
      level: latest?.lines[0]?.price.level ?? 'standard',
    });
  }
  async function save(endpoint: string, body: unknown) {
    setError(''); setBusy(true);
    try {
      const next = await api<Estimate>(path + '/estimates' + endpoint, 'POST', body);
      setHistory(rows => [next, ...rows.filter(row => row.version !== next.version)]);
      setSelected(next.version);
      if (!endpoint) updateDraft();
      setShared(undefined);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function share(version: number) {
    setError(''); setBusy(true); setCopied(false);
    try {
      const link = await api<{ url: string; expires_at: string }>(path + '/estimates/share', 'POST', { version });
      setShared({ ...link, version });
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  function recordDecision(form: HTMLFormElement | null, version: number, status: 'approved' | 'declined') {
    if (busy || !form?.reportValidity()) return;
    const data = new FormData(form);
    void save('/decision', { version, status, signer: data.get('signer'), signature: data.get('signature'),
      authorized: data.has('authorized'), selected_optional: data.getAll('optional') });
  }
  return <div className="billing-stack">
    <a className="back-link" href="#board">← Back to status board</a>
    <header className="page-head"><div><div className="eyebrow">BILLING</div><h1>Treatment estimate</h1>
      <p>Build an itemized range and record the client’s decision on that exact version.</p></div>
      {ready && !editable && draftState !== 'outdated' && <button className="btn primary" onClick={edit}>
        {draftState === 'linked' ? 'Resume estimate draft' : latest ? 'Create revision' : 'Build estimate'}</button>}</header>
    <Alert error={error} />
    <Alert error={storageError ? 'This browser could not update the estimate draft in this tab.' : ''} />
    {ready && draftState === 'outdated' && <div className="billing-inline">
      <p role="status">The saved estimate has changed since this draft was started. Discard the outdated draft to start from the latest revision.</p>
      <button type="button" className="btn" onClick={() => updateDraft()}>Discard outdated draft</button>
    </div>}
    {appointment && <PatientBanner id={appointment.patient_id} name={appointment.patient} species={appointment.species}
      status={appointment.status} chartLink={can(user, 'clinical.read')}
      showDetails={can(user, 'clients.read') && (user.role !== 'accounting' || patientRegistryPermissions.some(permission => can(user, permission)))} />}
    {!latest && !editable && appointment && <p className="muted">No estimate has been saved for this appointment.</p>}
    {editable && draft && <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Estimate builder</h2><p>Version {draft.version + 1} · Prices are checked when the draft is saved.</p></div></div>
      <form className="detail-form billing-stack" onSubmit={e => {
        e.preventDefault(); void save('', { version: draft.version, expires_on: expiry, level, lines });
      }}>
        <div className="billing-fields"><LevelSelect value={level} onChange={level => updateDraft({ ...draft, level })} />
          <label>Expires on<input type="date" required min={clinic.today} value={expiry} onChange={e => updateDraft({ ...draft, expiry: e.target.value })} /></label></div>
        {lines.map((line, i) => {
          const update = (patch: Partial<typeof line>) => updateDraft({ ...draft, lines: lines.map(row => row.key === line.key ? { ...row, ...patch } : row) });
          return <div key={line.key} className="estimate-fields">
            <label>Catalog item<select aria-label={'Catalog item ' + (i + 1)} required value={line.item_id} onChange={e => update({ item_id: e.target.value })}>
              <Options items={catalog} level={level} clinic={clinic} /></select></label>
            <label>Low quantity<input type="number" min="1" max="999" required value={line.low_quantity || ''} onChange={e => update({ low_quantity: Number(e.target.value) })} /></label>
            <label>High quantity<input type="number" min={line.low_quantity} max="999" required value={line.high_quantity || ''} onChange={e => update({ high_quantity: Number(e.target.value) })} /></label>
            <label className="billing-check"><input type="checkbox" checked={line.optional} onChange={e => update({ optional: e.target.checked })} /> Optional</label>
            <button type="button" className="btn compact" disabled={lines.length <= 1}
              onClick={() => updateDraft({ ...draft, lines: lines.filter(row => row.key !== line.key) })}>Remove</button>
          </div>;
        })}
        {preview.length > 0 && <EstimateTable estimate={{ lines: preview, currency: clinic.currency, tax_exempt: appointment?.tax_exempt }} />}
        <div className="detail-actions">
          <button type="button" className="btn" disabled={lines.length >= 50}
            onClick={() => updateDraft({ ...draft, lines: [...lines, emptyLine(lines.at(-1)!.key + 1)] })}>Add item</button>
          <button type="button" className="btn" onClick={() => updateDraft()}>Cancel</button>
          <button className="btn primary" disabled={busy}>Save draft</button>
        </div>
      </form>
    </section>}
    {show && !editable && <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Version {show.version} · {show.status}</h2>
        <p>Expires {formatDate(show.expires_on, clinic)}{show.signer && ' · ' + show.signer + ' · ' + formatDateTime(show.decided_at!, clinic)}
          {show.decision_source === 'remote' && ' · Decided remotely'}</p>
        {show.superseded_by_transfer && <p>The owner or primary pet changed. Create a new estimate for this appointment.</p>}</div>
        {history.length > 1 && <label>Revision<select value={show.version} onChange={e => setSelected(Number(e.target.value))}>
          {history.map(row => <option key={row.version} value={row.version}>Version {row.version} · {row.status}</option>)}</select></label>}</div>
      <EstimateTable estimate={show} />
      {ready && can(user, 'estimate.decide') && show.version === latest?.version && show.status === 'draft' && !show.superseded_by_transfer &&
        <div className="detail-form billing-stack">
          <button className="btn" disabled={busy} onClick={() => void share(show.version)}>Share remote approval link</button>
          {shared?.version === show.version && <>
            <label>Remote approval link<input value={shared.url} readOnly onFocus={e => e.currentTarget.select()} /></label>
            <p className="muted">Share only with the authorized client. Expires {formatDateTime(shared.expires_at, clinic)}.</p>
            <button className="btn" onClick={() => void navigator.clipboard.writeText(shared.url).then(() => setCopied(true))
              .catch(() => setError('Select and copy the link manually.'))}>{copied ? 'Copied' : 'Copy link'}</button>
          </>}
        </div>}
      {!closed && can(user, 'estimate.decide') && show.version === latest?.version && show.status === 'draft' && !show.superseded_by_transfer &&
        <form key={show.version} className="detail-form billing-stack" onSubmit={e => e.preventDefault()}>
          <h3>Record the client’s decision</h3>
          {show.lines.filter(row => row.optional).map(row => <label className="billing-check" key={row.item_id}>
            <input type="checkbox" name="optional" value={row.item_id} /> Include {row.price.description}</label>)}
          <div className="billing-fields"><label>Authorized signer<input name="signer" maxLength={120} required /></label>
            <label>Client’s typed signature<input name="signature" maxLength={120} required /></label></div>
          <label className="billing-check"><input type="checkbox" name="authorized" required /> I verified the signer is authorized for this patient.</label>
          <div className="detail-actions"><button type="button" className="btn" disabled={busy}
            onClick={e => recordDecision(e.currentTarget.form, show.version, 'declined')}>Record decline</button>
            <button type="button" className="btn primary" disabled={busy}
              onClick={e => recordDecision(e.currentTarget.form, show.version, 'approved')}>Record approval</button></div>
        </form>}
    </section>}
  </div>;
}

function EstimateTable({ estimate }: { estimate: Pick<Estimate, 'lines' | 'currency'> & Partial<Estimate> }) {
  const lines = estimate.status === 'approved' ? estimateLines(estimate as Estimate) : estimate.lines;
  const [low, high] = range(lines, estimate.tax_exempt);
  return <>
    <div className="table-scroll"><table><thead><tr><th>Item / price source</th><th>Quantity range</th><th>Low</th><th>High</th></tr></thead>
      <tbody>{estimate.lines.map(row => <tr key={row.item_id}><td>{row.price.description}
        {row.optional && (estimate.status === 'approved' && !lines.includes(row) ? ' (not approved)' : ' (optional)')}<PriceSource price={row.price} /></td>
        <td>{row.low_quantity}–{row.high_quantity}</td>{[row.low_quantity, row.high_quantity].map((qty, i) =>
          <td key={i}>{money(amount(row.price, qty, { taxExempt: estimate.tax_exempt }).total_minor, estimate.currency)}
            <Adjustment price={row.price} quantity={qty} currency={estimate.currency} taxExempt={estimate.tax_exempt} /></td>)}</tr>)}</tbody></table></div>
    <div className="invoice-total"><span>{estimate.status === 'approved' ? 'Approved' : 'Estimated (including optional items)'}</span>
      <strong>{money(low, estimate.currency)} – {money(high, estimate.currency)}</strong></div>
  </>;
}

export function ProviderOptions({ providers, appointment, current }: {
  providers: ClinicalBillingOptions['providers']; appointment: Appointment; current?: Pick<Charge, 'provider_id' | 'provider_name'>;
}) {
  const inactive = current?.provider_id && !providers.some(provider => provider.id === current.provider_id);
  return <><option value="">Visit provider · {appointment.provider}</option>
    {inactive && <option value={current.provider_id!}>{current.provider_name || 'Inactive provider'}</option>}
    {providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</>;
}

function OrderTypeOptions({ infer = false }: { infer?: boolean }) {
  return <>{infer && <option value="">Infer from catalog</option>}
    {clinicalOrderTypes.map(type => <option key={type} value={type}>{{ lab: 'Lab', procedure: 'Procedure',
      prescription: 'Prescription', service: 'Service' }[type]}</option>)}</>;
}

const orderStatusLabels = { ordered: 'Ordered', in_progress: 'In progress', completed: 'Completed', cancelled: 'Cancelled' };
const appointmentPath = (appointment: Appointment) => 'appointments/' + appointment.id;

export function OrderExportLinks({ appointment }: { appointment: Appointment }) {
  const path = '/api/v1/' + appointmentPath(appointment);
  return <div className="billing-inline">
    <a className="btn compact" href={path + '/orders.csv'}>Export orders CSV</a>
    <a className="btn compact" href={path + '/charge-reconciliation.csv'}>Export reconciliation CSV</a>
  </div>;
}

function ClinicalOrderActions({ order, appointment, onChange, showStart = true }: {
  order: ClinicalOrder; appointment: Appointment; onChange: () => void; showStart?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState('');
  const confirmPatient = useConfirmPatient(appointment.patient_id, appointment.patient);
  async function change(status: 'in_progress' | 'completed' | 'cancelled', reason?: FormDataEntryValue | null) {
    if (busy || !confirmPatient('update this clinical order')) return;
    setBusy(true); setError('');
    try {
      await api(appointmentPath(appointment) + '/orders/' + order.id + '/status', 'POST',
        { status, ...(reason ? { reason } : {}) });
      setCancelling(false); onChange();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <><div className="billing-inline">
    {showStart && order.status === 'ordered' && <button type="button" className="btn compact" disabled={busy}
      onClick={() => void change('in_progress')}>Start</button>}
    <button type="button" className="btn compact" disabled={busy}
      onClick={() => void change('completed')}>{order.catalog_item_id ? 'Complete & capture charge' : 'Complete without charge'}</button>
    <button type="button" className="btn compact" disabled={busy} onClick={() => setCancelling(true)}>Cancel</button>
  </div>
    {!cancelling && <Alert error={error} />}
    {cancelling && <Dialog title="Cancel clinical order?" hint={order.description} onClose={() => { if (!busy) setCancelling(false); }}>
      <form className="billing-stack" onSubmit={e => { const data = formData(e); void change('cancelled', data.get('reason')); }}>
        <Alert error={error} />
        <label>Cancellation reason<input name="reason" maxLength={160} required autoFocus /></label>
        <div className="dialog-actions"><button type="button" className="btn" disabled={busy}
          onClick={() => setCancelling(false)}>Keep order</button>
        <button className="btn" disabled={busy}>Cancel order</button></div>
      </form>
    </Dialog>}
  </>;
}

function ProspectiveOrders({ appointment, clinic, orders, catalog, providers, editable, onChange }: {
  appointment: Appointment; clinic: Clinic; orders: ClinicalOrder[]; catalog: CatalogItem[];
  providers: ClinicalBillingOptions['providers']; editable: boolean; onChange: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = appointmentPath(appointment) + '/orders';
  const confirmPatient = useConfirmPatient(appointment.patient_id, appointment.patient);
  async function save(method: 'POST' | 'PATCH', suffix: string, body: unknown, done?: () => void) {
    if (busy || !confirmPatient('save this clinical order')) return;
    setBusy(true); setError('');
    try { await api(path + suffix, method, body); done?.(); onChange(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Prospective Clinical Orders</h2>
      <p>Plan work for this visit. Charges are captured only after work is completed.</p></div>
      <OrderExportLinks appointment={appointment} /></div>
    {!!orders.length && <div className="table-scroll"><table>
      <thead><tr><th>Order</th><th>Quantity</th><th>Provider</th><th>Status</th>{editable && <th>Actions</th>}</tr></thead>
      <tbody>{orders.map(order => {
        const pending = order.status === 'ordered' || order.status === 'in_progress';
        return <tr key={order.id}>
          <td><strong>{order.description}</strong><small className="price-source">
            <span className="note-state">{order.order_type}</span>
            {order.estimate_version !== null && <> · Estimate v{order.estimate_version}</>}
            {order.catalog_code && <> · {order.catalog_code}</>}</small>
            {order.notes && <small className="price-source">{order.notes}</small>}</td>
          <td>{order.quantity}</td>
          <td>{editable && order.status !== 'cancelled' ? <select aria-label={'Provider for order ' + order.description}
            value={order.provider_id ?? ''} disabled={busy}
            onChange={e => void save('PATCH', '/' + order.id, { provider_id: e.target.value || null })}>
            <ProviderOptions providers={providers} appointment={appointment} current={order} />
          </select> : order.provider_name ?? appointment.provider}</td>
          <td><span className="note-state">{orderStatusLabels[order.status]}</span>
            {order.cancelled_reason && <small className="price-source">{order.cancelled_reason}</small>}
            {order.status === 'completed' && <small className="price-source">
              {order.charge_status === 'included' ? 'Charge captured' : order.charge_status === 'excluded' ? 'Charge excluded' : 'No charge captured'}
            </small>}</td>
          {editable && <td>
            {pending && <ClinicalOrderActions order={order} appointment={appointment} onChange={onChange} />}
            {catalog.length > 0 && ((pending && !order.catalog_item_id) ||
              (order.status === 'completed' && order.estimate_version === null && order.charge_status !== 'included')) &&
              <form className="billing-inline" onSubmit={e => {
                const data = formData(e); void save('PATCH', '/' + order.id, { catalog_item_id: data.get('catalog') });
              }}>
                <select name="catalog" aria-label={'Map catalog item for ' + order.description}
                  defaultValue={order.catalog_item_id ?? ''} required>
                  <Options items={catalog} level="standard" clinic={clinic} /></select>
                <button className="btn compact" disabled={busy}>{pending ? 'Map catalog item' : 'Map & capture charge'}</button>
              </form>}
          </td>}
        </tr>;
      })}</tbody>
    </table></div>}
    <div className="detail-form billing-stack">
      <Alert error={error} />
      {!orders.length && <p>No clinical orders for this visit.</p>}
      {editable && <details><summary>Add a clinical order</summary>
        <form className="billing-stack" onSubmit={e => {
          const form = e.currentTarget;
          const data = formData(e);
          void save('POST', '', { description: String(data.get('description')).trim() || undefined,
            catalog_item_id: data.get('catalog') || null, order_type: data.get('type') || undefined,
            quantity: Number(data.get('quantity')), provider_id: data.get('provider') || null, notes: data.get('notes') },
          () => form.reset());
        }}>
          <div className="billing-fields">
            <label>Description<input name="description" maxLength={160} required={!catalog.length} /></label>
            {!!catalog.length && <label>Catalog item (optional)<select name="catalog" defaultValue="">
              <Options items={catalog} level="standard" clinic={clinic} /></select></label>}
            <label>Order type<select name="type"><OrderTypeOptions infer /></select></label>
            <label>Quantity<input name="quantity" type="number" min="1" max="999" defaultValue="1" required /></label>
            <label>Provider<select name="provider"><ProviderOptions providers={providers} appointment={appointment} /></select></label>
            <label>Notes<input name="notes" maxLength={2000} /></label>
          </div>
          <div><button className="btn" disabled={busy}>Add clinical order</button></div>
        </form></details>}
    </div>
  </section>;
}

export function ChargeEditor({ appointment, clinic, user, charges, orders, approved, tax_exempt, providers, onChange }: {
  appointment: Appointment; clinic: Clinic; user: AuthUser; charges: Charge[]; orders: ClinicalOrder[];
  approved: Estimate | null; tax_exempt: boolean;
  providers: ClinicalBillingOptions['providers']; onChange: () => void;
}) {
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [level, setLevel] = useState<FeeLevel>('standard');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [adjustments, setAdjustments] = useState(false);
  const [duplicate, setDuplicate] = useState<{ description: string; add: () => void }>();
  const confirmPatient = useConfirmPatient(appointment.patient_id, appointment.patient);
  const path = appointmentPath(appointment);
  const editable = can(user, 'charges.write') && appointment.has_visit && !['checked_out', 'cancelled', 'no_show'].includes(appointment.status);
  const readCatalog = editable && can(user, 'catalog.read');
  useEffect(() => {
    if (!readCatalog) return;
    let current = true;
    api<CatalogItem[]>('catalog').then(rows => { if (current) setCatalog(rows); }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [readCatalog]);
  async function mutate(endpoint: string, body: unknown, done?: () => void, method = 'POST') {
    if (busy || ((endpoint === '' || endpoint === '/convert' || endpoint === '/orders/from-estimate') &&
      !confirmPatient(endpoint.startsWith('/orders') ? 'create clinical orders' : 'record charges'))) return;
    setError(''); setBusy(true);
    try { await api(path + (endpoint.startsWith('/orders') ? endpoint : '/charges' + endpoint), method, body); onChange(); done?.(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const activeEstimateOrders = (itemId: string) => orders.filter(order => order.estimate_version === approved?.version
    && order.estimate_line_item_id === itemId && order.status !== 'cancelled');
  const unrecorded = approved ? estimateLines(approved).filter(row => {
    if (estimateLineCharged(row, approved.version, charges)) return false;
    const existing = activeEstimateOrders(row.item_id);
    const parts = row.price.components?.length ? row.price.components : [row];
    return parts.some(part => !existing.some(order => order.catalog_item_id === part.item_id));
  }) : [];
  return <><ProspectiveOrders appointment={appointment} clinic={clinic} orders={orders} catalog={catalog}
    providers={providers} editable={editable} onChange={onChange} />
    <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Completed work</h2><p>Catalog fees are saved as a snapshot when a charge is recorded.</p></div>
      {can(user, 'estimate.read') && <a className="btn" href={'#estimate/' + appointment.id}>Treatment estimate</a>}</div>
    <Alert error={error} />
    {!!charges.length && <div className="table-scroll"><table><thead><tr><th>Charge / source</th><th>Quantity</th><th>Amount</th><th>Provider</th>{editable && <th>Correction</th>}</tr></thead>
      <tbody>{charges.map(row => <tr key={row.id}><td>{row.price.description}<PriceSource price={row.price} />
        {row.price.components?.map(part => <small className="price-source" key={part.item_id}>
          {row.quantity * part.quantity} × {part.price.description}</small>)}
        {row.estimate_version && <small className="price-source">Estimate v{row.estimate_version}
          {can(user, 'estimate.read') && row.estimate_version !== approved?.version && ' · No longer current'}</small>}</td>
        <td>{row.quantity}</td><td>{money(amount(row.price, row.quantity, { taxExempt: tax_exempt }).total_minor, clinic.currency)}
          <Adjustment price={row.price} quantity={row.quantity} currency={clinic.currency} taxExempt={tax_exempt} /></td>
        <td>{editable ? <select aria-label={'Provider for ' + row.price.description} disabled={busy}
          value={row.provider_id === appointment.provider_id ? '' : row.provider_id ?? ''}
          onChange={e => void mutate('/' + row.id, { provider_id: e.target.value || null }, undefined, 'PATCH')}>
          <ProviderOptions providers={providers} appointment={appointment} current={row} /></select>
          : row.provider_name ?? appointment.provider}</td>
        {editable && <td><form className="billing-inline" onSubmit={e => {
          const data = formData(e); void mutate('/' + row.id + '/exclude', { reason: data.get('reason') });
        }}><input name="reason" aria-label={'Reason for excluding ' + row.price.description} placeholder="Correction reason" maxLength={160} required />
          <button className="btn compact" disabled={busy}>Exclude</button></form></td>}</tr>)}</tbody></table></div>}
    {editable && <div className="detail-form billing-stack">
      {!!unrecorded.length && <form key={approved?.version} className="billing-stack" onSubmit={e => {
        const data = formData(e);
        const ordering = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') !== 'complete';
        const selected = unrecorded.filter(row => data.has('include_' + row.item_id));
        if (!selected.length) { setError('Select at least one approved estimate line.'); return; }
        if (!ordering && selected.some(row => activeEstimateOrders(row.item_id).length)) {
          setError('Use clinical orders to complete any estimate line that already has orders.'); return;
        }
        void mutate(ordering ? '/orders/from-estimate' : '/convert', { version: approved!.version,
          lines: selected.map(row => ({ item_id: row.item_id, quantity: Number(data.get(row.item_id)),
            ...(ordering ? { order_type: data.get('type_' + row.item_id) || undefined,
              provider_id: data.get('provider_' + row.item_id) || null } : {}),
          })) });
      }}>
        <h3>Approved estimate v{approved?.version}</h3>
        <p>Create orders for work still to do, or record charges for work already completed.</p>
        {unrecorded.map(row => <div className="billing-inline" key={row.item_id}>
          <label className="billing-check"><input type="checkbox" name={'include_' + row.item_id} /> {row.price.description}</label>
          <label>Quantity<input type="number" name={row.item_id} min="1" max="999" defaultValue={row.low_quantity} required /></label>
          <label>Order type<select name={'type_' + row.item_id}><OrderTypeOptions infer /></select></label>
          <label>Order provider<select name={'provider_' + row.item_id}>
            <ProviderOptions providers={providers} appointment={appointment} /></select></label></div>)}
        <div className="billing-inline"><button className="btn primary" value="order" disabled={busy}>Create clinical orders</button>
          <button className="btn" value="complete" disabled={busy}>Record selected items</button></div>
      </form>}
      <form className="billing-stack" onSubmit={e => {
        const data = formData(e);
        if (busy || duplicate) return;
        const form = e.currentTarget;
        const item_id = data.get('item');
        const add = () => void mutate('', { item_id, level, quantity: Number(data.get('quantity')), provider_id: data.get('provider') || null,
          ...(adjustments ? { override: { unit_price_minor: cents(data, 'price'), reason: data.get('reason') } } : {}),
        }, () => { form.reset(); setAdjustments(false); });
        const existing = charges.find(row => row.item_id === item_id);
        if (existing) setDuplicate({ description: existing.price.description, add });
        else add();
      }}>
        <div className="billing-fields"><LevelSelect value={level} onChange={setLevel} />
          <label>Completed catalog item<select name="item" required defaultValue="" key={level}>
            <Options items={catalog} level={level} clinic={clinic} /></select></label>
          <label>Quantity<input type="number" name="quantity" min="1" max="999" defaultValue="1" required /></label>
          <label>Production provider<select name="provider"><ProviderOptions providers={providers} appointment={appointment} /></select></label></div>
        {can(user, 'billing.override') && <label className="billing-check"><input type="checkbox" checked={adjustments} onChange={e => setAdjustments(e.target.checked)} /> Override unit price</label>}
        {adjustments && <div className="billing-fields"><label>Override price<input name="price" type="number" min="0" max="100000" step=".01" required /></label>
          <label>Override reason<input name="reason" maxLength={160} required /></label></div>}
        <div><button className="btn" disabled={busy}>Add completed charge</button></div>
      </form>
    </div>}
    {duplicate && <Dialog title="Add another charge for this item?"
      hint={duplicate.description + ' is already charged on this visit. Add another charge only if this is additional completed work.'}
      onClose={() => setDuplicate(undefined)}>
      <div className="dialog-actions">
        <button type="button" className="btn" autoFocus onClick={() => setDuplicate(undefined)}>Cancel</button>
        <button type="button" className="btn primary" onClick={() => { setDuplicate(undefined); duplicate.add(); }}>Add another charge</button>
      </div>
    </Dialog>}
  </section></>;
}

export function MissedChargeCheck({ appointment, clinic, user, reconciliation, onChange, acknowledged, onAcknowledge }: {
  appointment: Appointment; clinic: Clinic; user: AuthUser; reconciliation: ChargeReconciliation; onChange: () => void;
  acknowledged?: boolean; onAcknowledge?: (value: boolean) => void;
}) {
  const { missed_charges: rows, pending_orders, excluded_charges, duplicate_charges } = reconciliation;
  const [catalog, setCatalog] = useState<CatalogItem[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirmPatient = useConfirmPatient(appointment.patient_id, appointment.patient);
  const editable = can(user, 'charges.write') && appointment.has_visit && !['checked_out', 'cancelled', 'no_show'].includes(appointment.status);
  const readCatalog = editable && rows.length > 0 && can(user, 'catalog.read');
  useEffect(() => {
    if (!readCatalog) return;
    let current = true;
    api<CatalogItem[]>('catalog', 'GET', undefined, { passive: true }).then(items => { if (current) setCatalog(items); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [readCatalog]);
  async function add(row: MissedCharge, item_id: FormDataEntryValue | null) {
    if (!item_id || busy || !confirmPatient('record charges')) return;
    setBusy(true); setError('');
    try {
      const path = appointmentPath(appointment);
      if (row.order_id) await api(path + '/orders/' + row.order_id, 'PATCH', { catalog_item_id: item_id });
      else await api(path + '/charges', 'POST',
        { item_id, source_action: row.source_action, provider_id: row.provider_id, quantity: 1, level: 'standard' });
      onChange();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Charge reconciliation</h2><p>Review pending work, missed charges, exclusions, and possible duplicates.</p></div>
      <span className="note-state">{rows.length + pending_orders.length + duplicate_charges.length
        ? 'Review needed' : 'No open warnings'}</span></div>
    <div className="detail-form billing-stack">
      <Alert error={error} />
      {!!pending_orders.length && <div className="billing-stack"><h3>Pending clinical orders</h3>
        <p>Complete or cancel pending clinical orders before checkout.</p>
        {pending_orders.map(order => <div className="missed-charge-row" key={order.id}>
          <div><strong>{order.description}</strong><small className="price-source">
            {order.quantity} × {order.order_type} · {orderStatusLabels[order.status]}</small></div>
          {editable && <ClinicalOrderActions order={order} appointment={appointment} onChange={onChange} showStart={false} />}
        </div>)}</div>}
      <h3>Missed-charge check</h3>
      {!rows.length && <p>No uncharged completed work.</p>}
      {rows.map(row => <div className="missed-charge-row" key={row.kind + ':' + row.source_action}>
        <div><strong>{row.description}</strong><small className="price-source">{row.kind.replaceAll('_', ' ')} · {
          row.issue === 'missing_mapping' ? 'Missing catalog mapping' : 'Uncharged'}</small></div>
        {editable && (catalog || row.catalog_item_id) && <form className="billing-inline" onSubmit={e => {
          const data = formData(e); void add(row, data.get('item') || row.catalog_item_id);
        }}>
          {catalog && (!row.order_id || row.estimate_version == null) && <select key={row.catalog_item_id ?? 'unlinked'} name="item" aria-label={'Catalog item for ' + row.description}
            defaultValue={catalog.some(item => item.id === row.catalog_item_id && catalogPrice(item, catalog, 'standard', clinic.today))
              ? row.catalog_item_id! : ''} required>
            <Options items={catalog} level="standard" clinic={clinic} /></select>}
          <button className="btn compact" disabled={busy}>{row.issue === 'missing_mapping'
            || (row.order_id && row.estimate_version == null && catalog) ? 'Map & capture charge' : 'Add charge'}</button>
        </form>}
      </div>)}
      {!!rows.length && onAcknowledge && <label className="billing-check">
        <input type="checkbox" checked={acknowledged} onChange={e => onAcknowledge(e.target.checked)} /> Acknowledge missed charges
      </label>}
      {!!duplicate_charges.length && <div><h3>Possible duplicate charges</h3>
        <p>Verify these charges represent separate work before checkout.</p>
        <ul>{duplicate_charges.map(row => <li key={row.id}>{row.quantity} × {row.price.description}
          {row.provider_name && ' · ' + row.provider_name}</li>)}</ul></div>}
      {!!excluded_charges.length && <div><h3>Excluded charges ({excluded_charges.length})</h3>
        <ul>{excluded_charges.map(row => <li key={row.id}>{row.quantity} × {row.price.description}
          {row.exclusion_reason && ' · ' + row.exclusion_reason}</li>)}</ul></div>}
    </div>
  </section>;
}

export function ReconciliationScreen({ clinic }: { clinic: Clinic }) {
  const [date, setDate] = useState(clinic.today);
  const [totals, setTotals] = useState<Reconciliation>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const path = 'billing/reconciliation';
  useEffect(() => {
    let current = true;
    if (date) api<Reconciliation>(path + '?date=' + date).then(value => { if (current) setTotals(value); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [date]);
  return <div className="billing-stack">
    <a className="back-link" href="#catalog">← Back to price catalog</a>
    <header className="page-head"><div><div className="eyebrow">BILLING</div><h1>End-of-day reconciliation</h1>
      <p>Compare recorded payments, deposits and refunds with external receipts and the cash drawer.</p></div></header>
    <Alert error={error} />{saved && <p className="reconnecting" role="status">Reconciliation recorded.</p>}
    <section className="panel detail-panel">
      <div className="panel-head"><h2>Payments by method</h2></div>
      <form className="detail-form billing-stack" onSubmit={async e => {
        const data = formData(e);
        setError(''); setSaved(false); setBusy(true);
        try {
          const result = await api<{ expected: Reconciliation }>(path, 'POST', {
            business_date: date, cash_count_minor: cents(data, 'cash'), deposit_minor: cents(data, 'deposit'),
          });
          setTotals(result.expected); setSaved(true);
        } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
      }}>
        <label>Business date<input type="date" value={date} disabled={busy} onChange={e => {
          setTotals(undefined); setSaved(false); setError(''); setDate(e.target.value);
        }} required /></label>
        {totals && <div className="table-scroll"><table>
          <thead><tr><th>Method</th><th>Invoice payments</th><th>Client deposits</th><th>Refunds</th></tr></thead>
          <tbody>{paymentMethods.map(key => <tr key={key}><th scope="row">{methods[key]}</th><td>{money(totals[key], clinic.currency)}</td>
            <td>{money(totals.deposits_by_method[key], clinic.currency)}</td><td>{money(totals.refunds_by_method[key], clinic.currency)}</td></tr>)}</tbody>
          <tfoot><tr><th scope="row">Total</th><td>{money(paymentMethods.reduce((sum, key) => sum + Number(totals[key]), 0), clinic.currency)}</td>
            <td>{money(totals.deposits, clinic.currency)}</td><td>{money(totals.refunds, clinic.currency)}</td></tr></tfoot>
        </table><p>Expected cash before bank deposits: <strong>{money(Number(totals.cash) + Number(totals.deposits_by_method.cash)
          - Number(totals.refunds_by_method.cash), clinic.currency)}</strong></p></div>}
        <div key={date} className="billing-fields"><label>Cash drawer count<input type="number" name="cash" min="0" step=".01" required /></label>
          <label>Bank deposit total<input type="number" name="deposit" min="0" step=".01" required /></label></div>
        <div><button className="btn primary" disabled={!totals || busy}>Record reconciliation</button></div>
      </form>
    </section>
  </div>;
}
