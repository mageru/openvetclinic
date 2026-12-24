import { useEffect, useState, type FormEvent } from 'react';
import { api, errorText, money, formatDate, type Clinic } from './api.js';
import { PurchasingPanel, purchasingTabs, type InventoryTab, type Product } from './purchasing.js';
import { Alert, formValues } from './ui.js';

type Location = { id: string; name: string };
type Lot = { id: string; item_id: string; lot_number: string; expires_on: string | null; on_hand: number };
type LocationData = { location: { id: string; currency: string; today: string }; locations: Location[] };
type Stock = LocationData & { lots: Lot[]; products: Product[]; movements: { id: string; kind: string;
  quantity: number; counted_quantity: number | null; reason: string; item_id: string; lot_number: string }[] };
type Report = LocationData & { rows: { item_id: string; code: string; description: string; unit: string;
  opening: number; closing: number; net_used: number; turnover: number | null; shrinkage: number;
  value_minor: number; shrinkage_minor: number }[];
  expiring: (Pick<Lot, 'item_id' | 'lot_number' | 'expires_on' | 'on_hand'> & { code: string })[] };

function expiryLimit(today: string) {
  const date = new Date(today + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + 30);
  return date.toISOString().slice(0, 10);
}

function LocationSelect({ data, value, onChange, disabled }: { data: LocationData | undefined; value: string;
  onChange: (id: string) => void; disabled?: boolean }) {
  return <label>Stock location<select value={value || data?.location.id || ''} disabled={disabled} onChange={e => onChange(e.target.value)}>
    {data?.locations.map(place => <option value={place.id} key={place.id}>{place.name}</option>)}
  </select></label>;
}

export function InventoryScreen({ showReport }: { showReport: boolean }) {
  const [data, setData] = useState<Stock>();
  const [place, setPlace] = useState('');
  const [tab, setTab] = useState<InventoryTab>('Stock on hand');
  const [focusOrder, setFocusOrder] = useState('');
  const [kind, setKind] = useState('receive');
  const [selected, setSelected] = useState('');
  const [filter, setFilter] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const path = 'inventory' + (place ? '?location_id=' + place : '');
  useEffect(() => {
    let current = true;
    api<Stock>(path).then(result => { if (current) setData(result); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path]);
  const products = data?.products ?? [];
  const stock = data?.lots ?? [];
  const product = products.find(row => row.id === selected);
  const productFor = (item: string) => products.find(row => row.id === item);
  const lotLabel = (lot: Lot) => productFor(lot.item_id)?.code + ' · ' + lot.lot_number + ' (' + lot.on_hand + ' on hand)';
  const today = data?.location.today ?? '';
  const eligible = stock.filter(row => !filter || (row.on_hand > 0 && row.expires_on && row.expires_on <= expiryLimit(today)));
  const actions = ['receive', 'count', 'adjust', ...(data && data.locations.length > 1 ? ['transfer'] : [])];
  async function save(e: FormEvent<HTMLFormElement>) {
    const form = e.currentTarget;
    const fields = formValues(e);
    setBusy(true); setError(''); setNotice('');
    try {
      await api('inventory/movements', 'POST', { ...fields, kind, location_id: data?.location.id,
        quantity: Number(fields.quantity), expires_on: fields.expires_on || null });
      setData(await api<Stock>(path));
      setNotice('Stock movement recorded.');
      form.reset(); setSelected('');
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <div className="billing-stack">
    <header className="page-head"><div><div className="eyebrow">STOCK CONTROL</div><h1>Inventory</h1>
      <p>Manage stock, reordering, purchase orders, and vendors.</p></div>
      {showReport && <a className="btn" href="#reports/inventory">Stock report</a>}</header>
    <div className="panel detail-form billing-inline">
      <nav className="billing-inline" aria-label="Inventory sections">
        {purchasingTabs.map(label => <button key={label} type="button" className={'btn' + (label === tab ? ' primary' : '')}
          aria-pressed={label === tab} disabled={busy} onClick={() => { setFocusOrder(''); setTab(label); }}>{label}</button>)}
      </nav>
      {tab !== 'Vendors' && <LocationSelect data={data} value={place} disabled={busy} onChange={value => {
        setData(undefined); setPlace(value); setSelected(''); setError(''); setNotice(''); setFocusOrder('');
      }} />}
    </div>
    <Alert error={error} />{notice && <p className="reconnecting" role="status">{notice}</p>}
    {tab !== 'Stock on hand' ? data ? <PurchasingPanel key={tab + data.location.id} tab={tab} location={data.location}
      products={products} focusOrder={focusOrder} onShowOrder={id => { setFocusOrder(id); setTab('Purchase orders'); }}
      refreshStock={async () => {
        const refreshed = await api<Stock>(path);
        setData(current => current?.location.id === refreshed.location.id ? refreshed : current);
      }} /> : !error && <p role="status">Loading inventory…</p> : <>
    <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Stock on hand</h2><p>Balances are shown in dispense units.</p></div></div>
      <div className="detail-form billing-inline"><label className="billing-check">
        <input type="checkbox" checked={filter} onChange={e => setFilter(e.target.checked)} />
        Expired or expiring in 30 days</label></div>
      <div className="table-scroll"><table><thead><tr><th>Product</th><th>Lot number</th><th>Expiry</th><th>On hand</th></tr></thead>
        <tbody>{eligible.map(row => <tr key={row.id}><td>{productFor(row.item_id)?.code} · {productFor(row.item_id)?.description}</td>
          <td>{row.lot_number}</td><td>{row.expires_on ? formatDate(row.expires_on) : '—'}
            {row.on_hand > 0 && row.expires_on && row.expires_on <= expiryLimit(today) &&
              <small className="price-source">{row.expires_on < today ? 'Expired' : 'Expiring soon'}</small>}</td>
          <td>{row.on_hand} {productFor(row.item_id)?.unit}</td></tr>)}
          {!filter && products.filter(row => !stock.some(lot => lot.item_id === row.id)).map(row =>
            <tr key={row.id}><td>{row.code} · {row.description}</td><td>—</td><td>—</td><td>0 {row.unit}</td></tr>)}
        </tbody></table></div>
      {(!data || (!eligible.length && (filter || !products.length))) && <p className="detail-form muted">
        {!data ? 'Loading stock…' : filter ? 'No stock is expired or expiring soon.' : 'Enable stock tracking for a product in the price catalog to get started.'}</p>}
    </section>
    {data && <section className="panel detail-panel">
      <div className="panel-head"><h2>Record stock movement</h2><a className="btn" href="#catalog">Price catalog</a></div>
      <form className="detail-form" onSubmit={save} key={data.location.id + kind}>
        <div className="billing-fields">
          <label>Action<select value={kind} disabled={busy} onChange={e => { setKind(e.target.value); setSelected(''); }}>
            {actions.map(action => <option key={action} value={action}>
              {{ receive: 'Receive lot', count: 'Stock count', adjust: 'Adjustment', transfer: 'Transfer' }[action]}</option>)}
          </select></label>
          {kind === 'receive' ? <>
            <label>Product<select name="item_id" required value={selected} onChange={e => setSelected(e.target.value)}>
              <option value="">Select a product</option>{products.filter(row => row.active).map(row =>
                <option key={row.id} value={row.id}>{row.code} · {row.description}</option>)}</select></label>
            <label>Lot number<input name="lot_number" maxLength={80} required /></label>
            <label>Expiry date<input name="expires_on" type="date" min={today} /></label>
          </> : <label>Lot<select name="lot_id" required defaultValue="">
            <option value="">Select a lot</option>{stock.map(row => <option key={row.id} value={row.id}>{lotLabel(row)}</option>)}
          </select></label>}
          <label>{kind === 'receive' ? 'Purchase quantity' : kind === 'count' ? 'Counted quantity' : kind === 'adjust' ? 'Quantity change' : 'Transfer quantity'}
            <input name="quantity" type="number" step="1" min={kind === 'adjust' ? -100000000 : kind === 'count' ? 0 : 1}
              max={kind === 'receive' || kind === 'transfer' ? 10000 : 100000000} required />
            {kind === 'receive' && product && <small>1 {product.purchase_unit || product.unit} = {product.units_per_purchase} {product.unit}</small>}
            {kind === 'adjust' && <small>Use a negative number to remove stock.</small>}</label>
          {kind === 'transfer' && <label>Destination<select name="destination_id" required defaultValue="">
            <option value="">Select a destination</option>{data.locations.filter(row => row.id !== data.location.id).map(row =>
              <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
          <label>Reason<input name="reason" maxLength={160} required /></label>
        </div>
        <div className="detail-actions"><button className="btn primary" disabled={busy}>Save movement</button></div>
      </form>
    </section>}
    {data && data.movements.length > 0 && <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Recent movements</h2><p>Latest 50 entries at this location.</p></div></div>
      <div className="table-scroll"><table><thead><tr><th>Lot</th><th>Action</th><th>Change</th><th>Reason</th></tr></thead>
        <tbody>{data.movements.map(row => <tr key={row.id}><td>{productFor(row.item_id)?.code} · {row.lot_number}</td>
          <td>{row.kind.replaceAll('_', ' ')}{row.counted_quantity !== null && ' · ' + row.counted_quantity + ' counted'}</td>
          <td>{row.quantity > 0 ? '+' : ''}{row.quantity}</td><td>{row.reason}</td></tr>)}</tbody></table></div>
    </section>}
    </>}
  </div>;
}

export function StockReportScreen({ clinic, showStock }: { clinic: Clinic; showStock: boolean }) {
  const [data, setData] = useState<Report>();
  const [params, setParams] = useState({ from: clinic.today.slice(0, 8) + '01', to: clinic.today, location_id: '' });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let current = true;
    const search = new URLSearchParams({ from: params.from, to: params.to });
    if (params.location_id) search.set('location_id', params.location_id);
    setLoading(true); setError('');
    api<Report>('inventory/report?' + search).then(result => { if (current) setData(result); })
      .catch(e => { if (current) setError(errorText(e)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [params]);
  const currency = data?.location.currency || clinic.currency;
  const total = (key: 'value_minor' | 'shrinkage_minor') => (data?.rows ?? []).reduce((sum, row) => sum + row[key], 0);
  return <div className="billing-stack">
    <header className="page-head"><div><div className="eyebrow">INVENTORY REPORTING</div><h1>Stock report</h1>
      <p>Stock value, turnover, expiring lots, and shrinkage by location.</p></div>
      <div className="billing-inline"><a className="btn" href="#reports">All reports</a>
        {showStock && <a className="btn" href="#inventory">Inventory</a>}</div></header>
    <Alert error={error} />
    <form className="panel detail-form billing-inline" onSubmit={e => {
      const fields = formValues(e);
      setParams(previous => ({ ...previous, from: String(fields.from), to: String(fields.to) }));
    }}>
      <LocationSelect data={data} value={params.location_id} onChange={location_id => setParams(previous => ({ ...previous, location_id }))} />
      <label>From<input type="date" name="from" defaultValue={params.from} required /></label>
      <label>Through<input type="date" name="to" defaultValue={params.to} required /></label>
      <button className="btn primary" disabled={loading}>Run report</button>
    </form>
    {loading ? <p role="status">Loading stock report…</p> : data && !error && <>
      <section className="panel detail-panel"><div className="panel-head"><div><h2>Stock value and turnover</h2>
        <p>Closing value {money(total('value_minor'), currency)} · Shrinkage {money(total('shrinkage_minor'), currency)}</p>
        <p>Value uses current catalog cost. Turnover is net units used divided by average opening and closing units.</p>
      </div></div>
      <div className="table-scroll"><table><thead><tr><th>Product</th><th>Opening</th><th>Closing</th><th>Net used</th>
        <th>Turnover</th><th>Closing value</th><th>Shrinkage</th></tr></thead><tbody>
        {data.rows.map(row => <tr key={row.item_id}><td>{row.code} · {row.description}<small className="price-source">{row.unit}</small></td>
          <td>{row.opening}</td><td>{row.closing}</td><td>{row.net_used}</td><td>{row.turnover ?? '—'}</td>
          <td>{money(row.value_minor, currency)}</td><td>{row.shrinkage} · {money(row.shrinkage_minor, currency)}</td></tr>)}
      </tbody></table></div>{!data.rows.length && <p className="detail-form muted">No stock movements through the selected date.</p>}</section>
      <section className="panel detail-panel"><div className="panel-head"><div><h2>Expired and expiring stock</h2>
        <p>Lots on hand that expired or will expire within 30 days of the report end date.</p></div></div>
        <div className="table-scroll"><table><thead><tr><th>Product</th><th>Lot number</th><th>Expiry</th><th>On hand</th></tr></thead>
          <tbody>{data.expiring.map(row => <tr key={row.item_id + ':' + row.lot_number}><td>{row.code}</td>
            <td>{row.lot_number}</td><td>{row.expires_on ? formatDate(row.expires_on) : '—'}</td><td>{row.on_hand}</td></tr>)}</tbody></table></div>
        {!data.expiring.length && <p className="detail-form muted">No stock is expired or expiring soon.</p>}</section>
    </>}
  </div>;
}
