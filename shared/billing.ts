export const feeLevels = ['standard', 'after_hours', 'staff', 'shelter'] as const;
export const catalogKinds = ['service', 'product', 'bundle'] as const;
export const clinicalOrderTypes = ['lab', 'procedure', 'prescription', 'service'] as const;
export const clinicalOrderStatuses = ['ordered', 'in_progress', 'completed', 'cancelled'] as const;
export type ClinicalOrderType = typeof clinicalOrderTypes[number];
export type ClinicalOrderStatus = typeof clinicalOrderStatuses[number];
export const dispenseUnitsByKind = {
  service: ['visit', 'exam', 'procedure', 'treatment', 'test', 'panel', 'session', 'hour', 'day'],
  product: ['each', 'dose', 'tablet', 'capsule', 'mL', 'bottle', 'vial', 'syringe', 'tube', 'pack', 'bag'],
  bundle: ['bundle', 'kit', 'package'],
} as const;
export const dispenseUnits = [...dispenseUnitsByKind.service, ...dispenseUnitsByKind.product, ...dispenseUnitsByKind.bundle] as const;
export const depositMethods = ['cash', 'check', 'external_card', 'card_not_present', 'gift_card'] as const;
export const paymentMethods = [...depositMethods, 'account_credit'] as const;
export const taxCategories = ['standard', 'medical_exempt', 'retail', 'reduced'] as const;
export type FeeLevel = typeof feeLevels[number];
export type PaymentMethod = typeof paymentMethods[number];
export type TaxCategory = typeof taxCategories[number];

export interface Fee {
  id: string; level: FeeLevel; effective_on: string; unit_price_minor: number;
  minimum_minor: number; dispensing_minor: number; discount_bps: number; tax_bps: number;
}

export interface CatalogItem {
  id: string; code: string; description: string; kind: typeof catalogKinds[number];
  category: string; unit: string; active: boolean; fees: Fee[]; tax_category: TaxCategory;
  barcode: string | null; purchase_unit: string | null; units_per_purchase: number;
  purchase_cost_minor: number; markup_bps: number | null; track_stock: boolean;
  components: { item_id: string; quantity: number }[];
}

export function isDispenseUnitForKind(kind: CatalogItem['kind'], unit: string) {
  return (dispenseUnitsByKind[kind] as readonly string[]).includes(unit);
}

export function defaultDispenseUnit(kind: CatalogItem['kind']) {
  return dispenseUnitsByKind[kind][0];
}

export interface Price extends Fee {
  code: string; description: string; category?: string; override_reason?: string; catalog_unit_price_minor?: number; tax_category?: TaxCategory;
  components?: { item_id: string; quantity: number; price: Price }[];
}

export function amount(price: Price, quantity: number, opts?: { taxExempt?: boolean }): {
  fee_minor: number; discount_minor: number; tax_minor: number; total_minor: number;
} {
  if (price.components?.length) return price.components.reduce((total, line) => {
    const row = amount(line.price, quantity * line.quantity, opts);
    return { fee_minor: total.fee_minor + row.fee_minor, discount_minor: total.discount_minor + row.discount_minor,
      tax_minor: total.tax_minor + row.tax_minor, total_minor: total.total_minor + row.total_minor };
  }, { fee_minor: 0, discount_minor: 0, tax_minor: 0, total_minor: 0 });
  if (!quantity) return { fee_minor: 0, discount_minor: 0, tax_minor: 0, total_minor: 0 };
  const base = price.unit_price_minor * quantity;
  const fee_minor = price.dispensing_minor + Math.max(0, price.minimum_minor - base - price.dispensing_minor);
  const discount_minor = Math.floor(((base + fee_minor) * price.discount_bps + 5000) / 10000);
  const net = base + fee_minor - discount_minor;
  const tax_minor = opts?.taxExempt || price.tax_category === 'medical_exempt' ? 0
    : Math.floor((net * price.tax_bps + 5000) / 10000);
  return { fee_minor, discount_minor, tax_minor, total_minor: net + tax_minor };
}

export function proportionalTax(amountMinor: number, invoiceTotalMinor: number, invoiceTaxMinor: number) {
  if (!invoiceTotalMinor) return 0;
  const total = BigInt(invoiceTotalMinor);
  return Number((BigInt(amountMinor) * BigInt(invoiceTaxMinor) + total / 2n) / total);
}

export interface EstimateLine {
  item_id: string; low_quantity: number; high_quantity: number; optional: boolean; price: Price;
}

export interface Estimate {
  version: number; currency: string; expires_on: string; lines: EstimateLine[]; tax_exempt: boolean;
  status: 'draft' | 'approved' | 'declined' | 'expired';
  superseded_by_transfer: boolean;
  signer: string | null; decided_at: string | null; selected_optional: string[] | null;
  decision_source: 'clinic' | 'remote' | null;
}

export interface Charge {
  id: string; item_id: string; quantity: number; price: Price; estimate_version: number | null;
  provider_id?: string | null; provider_name?: string | null;
  estimate_bundle_id?: string | null;
}

export interface ClinicalOrder {
  id: string; tenant_id: string; location_id: string; appointment_id: string; patient_id: string;
  order_type: ClinicalOrderType; status: ClinicalOrderStatus;
  description: string; catalog_item_id: string | null; catalog_code: string | null; catalog_description: string | null; quantity: number;
  price_snapshot: Price | null; estimate_version: number | null; estimate_line_item_id: string | null; estimate_bundle_id: string | null;
  provider_id: string | null; provider_name: string | null; notes: string; cancelled_reason: string | null;
  created_by: string; created_at: string; started_at: string | null; completed_at: string | null; completed_by: string | null;
  cancelled_at: string | null; cancelled_by: string | null; charge_id: string | null; charge_status: 'included' | 'excluded' | null;
}

export function inferClinicalOrderType(category: string, kind: string): ClinicalOrderType {
  const label = (category + ' ' + kind).toLowerCase();
  if (/\b(labs?|laboratory|diagnostics?)\b/.test(label)) return 'lab';
  if (/\b(pharmacy|medications?|prescriptions?)\b/.test(label)) return 'prescription';
  if (/\b(surgery|surgical|dent(al|istry)|procedures?|anesthesia)\b/.test(label)) return 'procedure';
  return 'service';
}

export interface MissedCharge {
  source_action: string; kind: 'dental' | 'anesthesia' | 'vaccination' | 'clinical_order'; description: string;
  issue: 'missing_mapping' | 'uncharged';
  catalog_item_id: string | null; provider_id: string | null;
  order_id?: string;
  estimate_version?: number | null;
}

export interface ReconciliationCharge extends Charge {
  source_action: string | null; excluded_at: string | null; exclusion_reason: string | null;
}

export interface ChargeReconciliation {
  missed_charges: MissedCharge[];
  pending_orders: ClinicalOrder[];
  excluded_charges: ReconciliationCharge[];
  duplicate_charges: ReconciliationCharge[];
}

export function estimateLines(estimate: Estimate) {
  return estimate.lines.filter(line => !line.optional || estimate.selected_optional?.includes(line.item_id));
}

export function estimateLineCharged(line: EstimateLine, version: number, charges: Charge[]) {
  return charges.some(row => row.item_id === line.item_id && !row.estimate_bundle_id) ||
    !!line.price.components?.length && line.price.components.every(part => charges.some(row =>
      row.estimate_version === version && row.estimate_bundle_id === line.item_id && row.item_id === part.item_id));
}

export function convertedBundles<T extends Pick<Charge, 'item_id' | 'quantity' | 'estimate_version' | 'estimate_bundle_id'>>(
  version: number, lines: EstimateLine[], charges: T[],
) {
  return lines.flatMap(line => {
    const parts = line.price.components?.map(part => ({
      perBundle: part.quantity,
      charge: charges.find(row => row.estimate_version === version && row.estimate_bundle_id === line.item_id && row.item_id === part.item_id),
    }));
    return parts?.length ? [{ item_id: line.item_id, parts }] : [];
  });
}

export function range(lines: EstimateLine[], taxExempt?: boolean) {
  return lines.reduce(([low, high], line) => [
    low + amount(line.price, line.low_quantity, { taxExempt }).total_minor,
    high + amount(line.price, line.high_quantity, { taxExempt }).total_minor,
  ], [0, 0]);
}

export function variance(estimate: Estimate, charges: Charge[], customLines: { quantity: number; unit_price_minor: number }[], taxExempt?: boolean) {
  const customTotal = customLines.reduce((sum, line) => sum + line.quantity * line.unit_price_minor, 0);
  const included = estimateLines(estimate);
  const [low, high] = range(included, estimate.tax_exempt);
  const actual = charges.reduce((sum, row) => sum + amount(row.price, row.quantity, { taxExempt }).total_minor, customTotal);
  const expanded = new Set(charges.flatMap(row => row.estimate_bundle_id ? [row.estimate_bundle_id] : []));
  const quotedLines = included.flatMap<EstimateLine & { bundle: string | null }>(row => expanded.has(row.item_id) && row.price.components?.length
    ? row.price.components.map(part => ({ ...part, bundle: row.item_id, low_quantity: row.low_quantity * part.quantity,
      high_quantity: row.high_quantity * part.quantity, optional: row.optional }))
    : [{ ...row, bundle: null }]);
  const key = (item: string, bundle?: string | null) => bundle ? bundle + ':' + item : item;
  const items = [...new Set([...quotedLines.map(row => key(row.item_id,row.bundle)),
    ...charges.map(row => key(row.item_id,row.estimate_bundle_id))])].map(id => {
    const quoted = quotedLines.find(row => key(row.item_id,row.bundle) === id);
    const rows = charges.filter(row => key(row.item_id,row.estimate_bundle_id) === id);
    const quantity = rows.reduce((sum, row) => sum + row.quantity, 0);
    const lineAmount = rows.reduce((sum, row) => sum + amount(row.price, row.quantity, { taxExempt }).total_minor, 0);
    const [lineLow, lineHigh] = range(quoted ? [quoted] : [], estimate.tax_exempt);
    return { code: quoted?.price.code ?? rows[0].price.code, quantity, actual: lineAmount, low: lineLow, high: lineHigh,
      low_quantity: quoted?.low_quantity ?? 0, high_quantity: quoted?.high_quantity ?? 0 };
  });
  return { low, high, actual, custom_total: customTotal, custom_count: customLines.length, items,
    overage: actual > high || customLines.length > 0 || items.some(row => row.quantity > row.high_quantity || row.actual > row.high) };
}
