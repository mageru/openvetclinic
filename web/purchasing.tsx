import { useEffect, useState, type FormEvent } from 'react';
import { api, errorText, money } from './api.js';
import { Alert, formValues } from './ui.js';

export type Product = { id: string; code: string; description: string; unit: string; purchase_unit: string | null;
  units_per_purchase: number; active: boolean };
type Vendor = { id: string; name: string; active: boolean; account_number: string | null; contact_name: string | null;
  email: string | null; phone: string | null; notes: string | null };
type VendorItem = { item_id: string; code: string; description: string; vendor_sku: string; unit_cost_minor: number };
type Reorder = { item_id: string; code: string; description: string; unit: string; purchase_unit: string;
  on_hand: number; on_order: number; reorder_point: number | null; par_level: number | null; preferred_vendor_id: string | null;
  vendor_sku: string | null; effective_vendor_sku: string | null; unit_cost_minor: number; low_stock: boolean;
  suggested_order_quantity: number };
type OrderLine = { id: string; item_id: string; code: string; description: string; purchase_unit: string | null; unit: string;
  vendor_sku: string | null; ordered_quantity: number; received_quantity: number; unit_cost_minor: number; units_per_purchase: number };
type Order = { id: string; order_number: string; vendor_id: string; vendor_name: string; expected_on: string | null;
  notes: string | null; cancel_reason: string | null; status: keyof typeof statuses; lines: OrderLine[] };
const statuses = { draft: 'Draft', ordered: 'Ordered', partially_received: 'Partially received', received: 'Received', cancelled: 'Cancelled' };
const base = 'inventory/';
const vendorPath = base + 'vendors';
const orderPath = base + 'purchase-orders';
const reorderPath = base + 'reorder';
const maxMinor = 2147483647;
export const purchasingTabs = ['Stock on hand', 'Reorder & par levels', 'Purchase orders', 'Vendors'] as const;
export type InventoryTab = typeof purchasingTabs[number];
type Save = (work: () => Promise<void>, success: string) => Promise<void>;

function VendorSelect({ vendors, initial, required, onChange }: {
  vendors: Vendor[]; initial?: string | null; required?: boolean; onChange?: (next: string, previous: string) => void;
}) {
  const [value, setValue] = useState(initial ?? '');
  return <select name="vendor_id" value={value} required={required} onChange={e => {
    setValue(e.target.value);
    onChange?.(e.target.value, value);
  }}>
    <option value="">{required ? 'Select a vendor' : 'No preferred vendor'}</option>
    {vendors.filter(v => v.active || v.id === value).map(v =>
      <option key={v.id} value={v.id}>{v.name}{!v.active && ' (inactive)'}</option>)}
  </select>;
}

function ProductSelect({ products, value, onChange }: { products: Product[]; value: string; onChange: (id: string) => void }) {
  return <select value={value} required onChange={e => onChange(e.target.value)}>
    <option value="">Select a product</option>
    {products.filter(p => p.active || p.id === value).map(p =>
      <option key={p.id} value={p.id} disabled={!p.active}>{p.code} · {p.description}</option>)}
  </select>;
}

const vendorFields = [['account_number', 'Account number', 80], ['contact_name', 'Contact name', 120],
  ['email', 'Email', 254], ['phone', 'Phone', 60]] as const;

function VendorEditor({ vendor, products, currency, save, busy, onSaved }: {
  vendor: Vendor | null; products: Product[]; currency: string; save: Save; busy: boolean; onSaved: (vendor: Vendor) => void;
}) {
  const [items, setItems] = useState<VendorItem[]>();
  const [catalogError, setCatalogError] = useState('');
  const [itemId, setItemId] = useState('');
  const itemsPath = vendorPath + '/' + vendor?.id + '/items';
  useEffect(() => {
    if (!vendor) return;
    let current = true;
    api<VendorItem[]>(itemsPath).then(result => { if (current) setItems(result); })
      .catch(error => { if (current) setCatalogError(errorText(error)); });
    return () => { current = false; };
  }, [itemsPath, vendor?.id]);
  const selected = items?.find(item => item.item_id === itemId);
  function saveVendor(e: FormEvent<HTMLFormElement>) {
    const f = formValues(e);
    const info = Object.fromEntries([...vendorFields.map(([key]) => key), 'notes'].map(key => [key, f[key].trim() || null]));
    void save(async () => {
      const row = await api<Vendor>(vendor ? vendorPath + '/' + vendor.id : vendorPath, vendor ? 'PATCH' : 'POST',
        { ...info, name: f.name, active: f.active === 'on' });
      onSaved(row);
    }, 'Vendor saved.');
  }
  function saveItem(e: FormEvent<HTMLFormElement>) {
    const f = formValues(e);
    void save(async () => {
      await api(itemsPath + '/' + itemId, 'PUT', { vendor_sku: f.vendor_sku, unit_cost_minor: Number(f.unit_cost_minor) });
      setItems(await api<VendorItem[]>(itemsPath)); setItemId('');
    }, 'Vendor catalog item saved.');
  }
  return <section className="panel detail-panel">
    <div className="panel-head"><h2>{vendor ? 'Edit vendor' : 'New vendor'}</h2></div>
    <form className="detail-form" onSubmit={saveVendor}>
      <div className="billing-fields">
        <label>Vendor name<input name="name" defaultValue={vendor?.name} required maxLength={120} /></label>
        {vendorFields.map(([key, label, max]) => <label key={key}>{label}
          <input name={key} type={key === 'email' ? 'email' : key === 'phone' ? 'tel' : 'text'}
            maxLength={max} defaultValue={vendor?.[key] ?? ''} /></label>)}
      </div>
      <label>Vendor notes<textarea name="notes" maxLength={2000} defaultValue={vendor?.notes ?? ''} /></label>
      <label className="billing-check"><input name="active" type="checkbox" defaultChecked={vendor?.active ?? true} />Active vendor</label>
      <div className="detail-actions"><button className="btn primary" disabled={busy}>Save vendor</button></div>
    </form>
    {vendor && <>
      <div className="panel-head"><div><h2>Vendor catalog</h2><p>Map clinic products to vendor SKUs and costs per purchase unit.</p></div></div>
      <Alert error={catalogError} />
      {items?.length ? <div className="table-scroll"><table>
        <thead><tr><th>Product</th><th>Vendor SKU</th><th>Purchase cost</th><th>Actions</th></tr></thead>
        <tbody>{items.map(item => <tr key={item.item_id}><td>{item.code} · {item.description}</td><td>{item.vendor_sku}</td>
          <td>{money(item.unit_cost_minor, currency)}</td><td className="billing-inline">
            <button className="btn" disabled={busy || !vendor.active || !products.some(p => p.id === item.item_id && p.active)}
              onClick={() => setItemId(item.item_id)}>Edit item</button>
            <button className="btn" disabled={busy} onClick={() => void save(async () => {
              await api(itemsPath + '/' + item.item_id, 'DELETE');
              setItems(await api<VendorItem[]>(itemsPath)); setItemId('');
            }, 'Vendor catalog item removed.')}>Remove item</button></td></tr>)}</tbody>
      </table></div> : <p className="detail-form muted">{items ? 'No vendor catalog items yet.' : 'Loading vendor catalog…'}</p>}
      {vendor.active && <form className="detail-form" onSubmit={saveItem} key={itemId}>
        <div className="billing-fields">
          <label>Catalog product<ProductSelect products={products} value={itemId} onChange={setItemId} /></label>
          <label>Vendor SKU<input name="vendor_sku" maxLength={80} required defaultValue={selected?.vendor_sku ?? ''} /></label>
          <label>Purchase cost (minor units)<input name="unit_cost_minor" type="number" min="0" max={maxMinor}
            defaultValue={selected?.unit_cost_minor ?? 0} required /></label>
        </div>
        <div className="detail-actions"><button className="btn primary" disabled={busy || !items}>Save catalog item</button></div>
      </form>}
    </>}
  </section>;
}

function ReorderEditor({ row, vendors, busy, onSave, onClose }: {
  row: Reorder; vendors: Vendor[]; busy: boolean; onSave: (fields: Record<string, string>) => void; onClose: () => void;
}) {
  return <form className="detail-form" onSubmit={e => onSave(formValues(e))}>
    <h3>Reorder settings · {row.code}</h3>
    <div className="billing-fields">
      <label>Reorder point ({row.unit})<input name="reorder_point" type="number" min="0" max={maxMinor}
        defaultValue={row.reorder_point ?? 0} required /></label>
      <label>Par level ({row.unit})<input name="par_level" type="number" min="0" max={maxMinor}
        defaultValue={row.par_level ?? 0} required /></label>
      <label>Preferred vendor<VendorSelect vendors={vendors} initial={row.preferred_vendor_id} /></label>
      <label>Vendor SKU override<input name="vendor_sku" maxLength={80} defaultValue={row.vendor_sku ?? ''} /></label>
    </div>
    <div className="detail-actions"><button className="btn" type="button" disabled={busy} onClick={onClose}>Close</button>
      <button className="btn primary" disabled={busy}>Save reorder rule</button></div>
  </form>;
}

type DraftLine = { key: number; item_id: string; vendor_sku: string; ordered_quantity: string; unit_cost_minor: string };
function DraftEditor({ order, products, vendors, busy, onSave, onClose }: {
  order: Order | null; products: Product[]; vendors: Vendor[]; busy: boolean;
  onSave: (fields: Record<string, string>, lines: DraftLine[]) => void; onClose: () => void;
}) {
  const [lines, setLines] = useState<DraftLine[]>(() => order?.lines.map((line, key) => ({
    key, item_id: line.item_id, vendor_sku: line.vendor_sku ?? '', ordered_quantity: String(line.ordered_quantity),
    unit_cost_minor: String(line.unit_cost_minor),
  })) ?? [{ key: 0, item_id: '', vendor_sku: '', ordered_quantity: '1', unit_cost_minor: '' }]);
  function update(key: number, field: keyof Omit<DraftLine, 'key'>, value: string) {
    setLines(rows => rows.map(line => line.key === key ? { ...line, [field]: value } : line));
  }
  return <section className="panel detail-panel">
    <div className="panel-head"><h2>{order ? 'Edit ' + order.order_number : 'New purchase order'}</h2></div>
    <form className="detail-form" onSubmit={e => onSave(formValues(e), lines)}>
      <div className="billing-fields">
        <label>Vendor<VendorSelect vendors={vendors} initial={order?.vendor_id} required onChange={(next, vendor) => {
          if (vendor !== '' && next !== vendor) {
            setLines(rows => rows.map(line => ({ ...line, vendor_sku: '', unit_cost_minor: '' })));
          }
        }} /></label>
        <label>Expected date<input name="expected_on" type="date" defaultValue={order?.expected_on ?? ''} /></label>
        <label>Order notes<input name="notes" maxLength={2000} defaultValue={order?.notes ?? ''} /></label>
      </div>
      {lines.map((line, index) => <fieldset key={line.key}><legend>Line {index + 1}</legend><div className="billing-fields">
        <label>Product<ProductSelect products={products} value={line.item_id} onChange={item_id => setLines(rows =>
          rows.map(row => row.key === line.key ? { ...row, item_id, vendor_sku: '', unit_cost_minor: '' } : row))} /></label>
        <label>Vendor SKU<input maxLength={80} value={line.vendor_sku}
          onChange={e => update(line.key, 'vendor_sku', e.target.value)} placeholder="Vendor catalog default" /></label>
        <label>Purchase quantity<input type="number" min="1" max="10000" required value={line.ordered_quantity}
          onChange={e => update(line.key, 'ordered_quantity', e.target.value)} /></label>
        <label>Purchase cost (minor units)<input type="number" min="0" max={maxMinor} value={line.unit_cost_minor}
          onChange={e => update(line.key, 'unit_cost_minor', e.target.value)} placeholder="Catalog default" /></label>
        {lines.length > 1 && <button className="btn" type="button" disabled={busy}
          onClick={() => setLines(rows => rows.filter(row => row.key !== line.key))}>Remove line {index + 1}</button>}
      </div></fieldset>)}
      <div className="detail-actions">
        <button className="btn" type="button" disabled={busy || lines.length >= 100} onClick={() => setLines(rows => [...rows, {
          key: Math.max(...rows.map(row => row.key)) + 1, item_id: '', vendor_sku: '', ordered_quantity: '1', unit_cost_minor: '',
        }])}>Add line</button>
        <button className="btn" type="button" disabled={busy} onClick={onClose}>Close</button>
        <button className="btn primary" disabled={busy}>Save draft</button>
      </div>
    </form>
  </section>;
}

function ReceiveEditor({ order, today, busy, onSave }: { order: Order; today: string; busy: boolean;
  onSave: (lines: { line_id: string; quantity: number; lot_number: string; expires_on: string | null }[]) => void }) {
  const outstanding = order.lines.filter(line => line.received_quantity < line.ordered_quantity);
  const [parts, setParts] = useState([0]);
  const [selected, setSelected] = useState<Record<number, string>>({});
  return <form className="detail-form" onSubmit={e => {
    const fields = formValues(e);
    onSave(parts.map(key => ({ line_id: fields['line' + key], lot_number: fields['lot' + key],
      expires_on: fields['expiry' + key] || null, quantity: Number(fields['quantity' + key]) })));
  }}>
    {parts.map((key, index) => {
      const line = outstanding.find(row => row.id === (selected[key] ?? outstanding[0]?.id));
      return <fieldset key={key}><legend>Receipt lot {index + 1}</legend><div className="billing-fields">
        <label>Order line<select name={'line' + key} value={line?.id ?? ''} required
          onChange={e => setSelected({ ...selected, [key]: e.target.value })}>
          {outstanding.map(row => <option key={row.id} value={row.id}>{row.code} · {row.description}</option>)}
        </select></label>
        <label>Lot number<input name={'lot' + key} maxLength={80} required /></label>
        <label>Expiry date<input name={'expiry' + key} type="date" min={today} /></label>
        <label>Received purchase quantity<input name={'quantity' + key} type="number" min="1"
          max={line ? line.ordered_quantity - line.received_quantity : 0} required />
          {line && <small>{line.ordered_quantity - line.received_quantity} outstanding · 1 {line.purchase_unit ?? line.unit} = {line.units_per_purchase} {line.unit}</small>}</label>
        {parts.length > 1 && <button className="btn" type="button" disabled={busy}
          onClick={() => setParts(keys => keys.filter(part => part !== key))}>Remove lot {index + 1}</button>}
      </div></fieldset>;
    })}
    <div className="detail-actions">
      <button className="btn" type="button" disabled={busy || parts.length >= 100}
        onClick={() => setParts(keys => [...keys, Math.max(...keys) + 1])}>Add receipt lot</button>
      <button className="btn primary" disabled={busy}>Receive into stock</button>
    </div>
  </form>;
}

export function PurchasingPanel({ tab, location, products, refreshStock, onShowOrder, focusOrder }: {
  tab: Exclude<InventoryTab, 'Stock on hand'>; location: { id: string; today: string; currency: string };
  products: Product[]; refreshStock: () => Promise<void>; onShowOrder: (id: string) => void; focusOrder: string;
}) {
  const [vendors, setVendors] = useState<Vendor[]>();
  const [reorder, setReorder] = useState<Reorder[]>();
  const [orders, setOrders] = useState<Order[]>();
  const [selection, setSelection] = useState(focusOrder);
  const [editor, setEditor] = useState<'draft' | 'receive' | 'cancel' | ''>('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const search = '?location_id=' + location.id;
  useEffect(() => {
    let current = true;
    const report = (error: unknown) => { if (current) setError(errorText(error)); };
    api<Vendor[]>(vendorPath).then(data => { if (current) setVendors(data); }).catch(report);
    if (tab === 'Reorder & par levels') api<Reorder[]>(reorderPath + search).then(data => { if (current) setReorder(data); }).catch(report);
    if (tab === 'Purchase orders') api<Order[]>(orderPath + search).then(data => { if (current) setOrders(data); }).catch(report);
    return () => { current = false; };
  }, [tab, search]);
  const save: Save = async (work, success) => {
    setBusy(true); setError(''); setNotice('');
    try { await work(); setNotice(success); }
    catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  };
  const activeVendors = vendors?.filter(row => row.active) ?? [];
  const vendor = vendors?.find(row => row.id === selection);
  const reorderRow = reorder?.find(row => row.item_id === selection);
  const order = orders?.find(row => row.id === selection);
  const currency = location.currency;
  const setOrder = (row: Order) => {
    setOrders(list => list?.some(existing => existing.id === row.id)
      ? list.map(existing => existing.id === row.id ? row : existing) : [row, ...list ?? []]);
    setSelection(row.id); setEditor('');
  };
  return <>
    <Alert error={error} />{notice && <p className="reconnecting" role="status">{notice}</p>}
    {tab === 'Vendors' && <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Vendors</h2><p>Manage suppliers, account information and vendor catalogs.</p></div>
        <button className="btn primary" disabled={busy || !vendors} onClick={() => setSelection('new')}>New vendor</button></div>
      {vendors?.length ? <div className="table-scroll"><table>
        <thead><tr><th>Vendor</th><th>Account</th><th>Contact</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>{vendors.map(row => <tr key={row.id}><td>{row.name}</td><td>{row.account_number || '—'}</td>
          <td>{row.contact_name || row.email || row.phone || '—'}</td><td>{row.active ? 'Active' : 'Inactive'}</td>
          <td><button className="btn" disabled={busy} onClick={() => setSelection(row.id)}>Edit vendor</button></td></tr>)}</tbody>
      </table></div> : !error && <p className="detail-form muted">{vendors ? 'No vendors yet.' : 'Loading vendors…'}</p>}
    </section>}
    {tab === 'Vendors' && (vendor || selection === 'new') && <VendorEditor key={selection} vendor={vendor ?? null}
      products={products} currency={currency} busy={busy} save={save} onSaved={row => {
        setVendors(list => list?.some(existing => existing.id === row.id)
          ? list.map(existing => existing.id === row.id ? row : existing) : [...list ?? [], row]);
        setSelection(row.id);
      }} />}
    {tab === 'Reorder & par levels' && <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Reorder &amp; par levels</h2>
        <p>On hand excludes expired stock. Suggestions use purchase units and account for outstanding orders.</p></div></div>
      {reorder?.length ? <div className="table-scroll"><table>
        <thead><tr><th>Product</th><th>On hand</th><th>On order</th><th>Reorder point</th><th>Par level</th>
          <th>Preferred vendor</th><th>Suggestion</th><th>Actions</th></tr></thead>
        <tbody>{reorder.map(row => {
          const supplier = vendors?.find(v => v.id === row.preferred_vendor_id);
          return <tr key={row.item_id}><td>{row.code} · {row.description}{row.low_stock && <small>Low stock</small>}</td>
            <td>{row.on_hand} {row.unit}</td><td>{row.on_order} {row.unit}</td><td>{row.reorder_point ?? '—'}</td>
            <td>{row.par_level ?? '—'}</td><td>{supplier?.name ?? '—'}{supplier && !supplier.active && ' (inactive)'}
              {row.effective_vendor_sku && <small>{row.effective_vendor_sku}</small>}</td>
            <td>{row.suggested_order_quantity ? row.suggested_order_quantity + ' × ' + row.purchase_unit : '—'}</td>
            <td><div className="billing-inline"><button className="btn" disabled={busy || !vendors}
              onClick={() => setSelection(row.item_id)}>Configure</button>
              {!!row.suggested_order_quantity && supplier?.active && <button className="btn primary" disabled={busy}
                onClick={() => void save(async () => {
                  const draft = await api<Order>(orderPath, 'POST', { location_id: location.id, vendor_id: supplier.id,
                    lines: [{ item_id: row.item_id, vendor_sku: row.effective_vendor_sku,
                      ordered_quantity: Math.min(row.suggested_order_quantity, 10000), unit_cost_minor: row.unit_cost_minor }] });
                  onShowOrder(draft.id);
                }, 'Draft purchase order created.')}>
                {row.suggested_order_quantity > 10000 ? 'Create draft PO (10,000)' : 'Create draft PO'}</button>}</div></td></tr>;
        })}</tbody>
      </table></div> : !error && <p className="detail-form muted">{reorder ? 'No active stock-tracked products.' : 'Loading reorder levels…'}</p>}
      {reorderRow && vendors && <ReorderEditor key={reorderRow.item_id} row={reorderRow} vendors={vendors} busy={busy}
        onClose={() => setSelection('')} onSave={fields => void save(async () => {
          await api(reorderPath + '/' + reorderRow.item_id, 'PUT', { location_id: location.id,
            reorder_point: Number(fields.reorder_point), par_level: Number(fields.par_level),
            preferred_vendor_id: fields.vendor_id || null, vendor_sku: fields.vendor_sku.trim() || null });
          setReorder(await api<Reorder[]>(reorderPath + search)); setSelection('');
        }, 'Reorder rule saved.')} />}
    </section>}
    {tab === 'Purchase orders' && <>
      <section className="panel detail-panel">
        <div className="panel-head"><div><h2>Purchase orders</h2><p>Draft, order and receive purchases for this stock location.</p></div>
          <button className="btn primary" disabled={busy || !orders || !activeVendors.length}
            onClick={() => { setSelection(''); setEditor('draft'); }}>New purchase order</button></div>
        {vendors && !activeVendors.length && <p className="detail-form muted">Add an active vendor in the Vendors tab to create a purchase order.</p>}
        {orders?.length ? <div className="table-scroll"><table>
          <thead><tr><th>Order</th><th>Vendor</th><th>Status</th><th>Expected</th><th>Actions</th></tr></thead>
          <tbody>{orders.map(row => <tr key={row.id}><td>{row.order_number}</td><td>{row.vendor_name}</td>
            <td>{statuses[row.status]}</td><td>{row.expected_on ?? '—'}</td><td><button className="btn" disabled={busy}
              onClick={() => { setSelection(row.id); setEditor(''); }}>View {row.order_number}</button></td></tr>)}</tbody>
        </table></div> : !error && <p className="detail-form muted">{orders ? 'No purchase orders at this location.' : 'Loading purchase orders…'}</p>}
      </section>
      {editor === 'draft' && vendors && <DraftEditor key={order?.id ?? 'new'} order={order ?? null} products={products}
        vendors={vendors} busy={busy} onClose={() => setEditor('')} onSave={(fields, lines) => void save(async () => {
          setOrder(await api<Order>(order ? orderPath + '/' + order.id : orderPath, order ? 'PATCH' : 'POST', {
            location_id: location.id, vendor_id: fields.vendor_id, expected_on: fields.expected_on || null, notes: fields.notes || null,
            lines: lines.map(line => ({ item_id: line.item_id, vendor_sku: line.vendor_sku.trim() || null,
              ordered_quantity: Number(line.ordered_quantity), unit_cost_minor: line.unit_cost_minor === '' ? undefined : Number(line.unit_cost_minor) })),
          }));
        }, 'Purchase order draft saved.')} />}
      {order && editor !== 'draft' && <section className="panel detail-panel">
        <div className="panel-head"><div><h2>{order.order_number} · {order.vendor_name}</h2><p>{statuses[order.status]}</p>
          {order.notes && <p>{order.notes}</p>}{order.cancel_reason && <p>Cancellation reason: {order.cancel_reason}</p>}</div>
          <div className="billing-inline">
            {order.status === 'draft' && <>
              <button className="btn" disabled={busy} onClick={() => setEditor('draft')}>Edit draft</button>
              <button className="btn primary" disabled={busy} onClick={() => void save(async () => {
                setOrder(await api<Order>(orderPath + '/' + order.id + '/order', 'POST'));
              }, 'Purchase order marked ordered.')}>Mark ordered</button>
            </>}
            {(order.status === 'draft' || order.status === 'ordered') && <button className="btn" disabled={busy}
              onClick={() => setEditor(editor === 'cancel' ? '' : 'cancel')}>Cancel order</button>}
            {(order.status === 'ordered' || order.status === 'partially_received') && <button className="btn primary" disabled={busy}
              onClick={() => setEditor(editor === 'receive' ? '' : 'receive')}>Receive stock</button>}
          </div>
        </div>
        <div className="table-scroll"><table>
          <thead><tr><th>Product</th><th>Vendor SKU</th><th>Ordered</th><th>Received</th><th>Purchase cost</th></tr></thead>
          <tbody>{order.lines.map(line => <tr key={line.id}><td>{line.code} · {line.description}</td><td>{line.vendor_sku ?? '—'}</td>
            <td>{line.ordered_quantity} × {line.purchase_unit ?? line.unit}</td><td>{line.received_quantity} × {line.purchase_unit ?? line.unit}</td>
            <td>{money(line.unit_cost_minor, currency)}</td></tr>)}</tbody>
        </table></div>
        {editor === 'cancel' && <form className="detail-form" onSubmit={e => {
          const fields = formValues(e);
          void save(async () => setOrder(await api<Order>(orderPath + '/' + order.id + '/cancel', 'POST', { reason: fields.reason })),
            'Purchase order cancelled.');
        }}>
          <label>Cancellation reason<input name="reason" maxLength={160} required /></label>
          <div className="detail-actions"><button className="btn primary" disabled={busy}>Confirm cancellation</button></div>
        </form>}
        {editor === 'receive' && <ReceiveEditor key={order.id} order={order} today={location.today} busy={busy}
          onSave={lines => void save(async () => {
            setOrder(await api<Order>(orderPath + '/' + order.id + '/receive', 'POST', { lines }));
            await refreshStock();
          }, 'Receipt recorded in stock and recent movements.')} />}
      </section>}
    </>}
  </>;
}
