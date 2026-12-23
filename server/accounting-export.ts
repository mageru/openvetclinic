import type { PoolClient } from 'pg';
import { z } from 'zod';
import { csvCell, majorUnits } from './reporting.js';

export const accountingFormat = z.enum(['quickbooks', 'xero']);
type AccountingFormat = z.infer<typeof accountingFormat>;
interface AccountingRow {
  kind: string;
  number: string;
  customer: string;
  day: string;
  item: string;
  description: string;
  quantity: number;
  unit_rate: string;
  amount: string;
  tax: string;
  discount: string;
  method: string;
  reference: string;
  status: string;
  currency: string;
}

const headers = {
  quickbooks: ['*InvoiceNo', '*Customer', '*InvoiceDate', '*DueDate', 'Item(Product/Service)', 'ItemDescription',
    'ItemQuantity', 'ItemRate', '*ItemAmount', 'TaxAmount', 'DiscountAmount', 'PaymentMethod', 'Reference', 'Status', 'Currency', 'TransactionType'],
  xero: ['*ContactName', '*InvoiceNumber', '*InvoiceDate', '*DueDate', '*Description', '*Quantity', '*UnitAmount',
    '*AccountCode', '*TaxType', 'TaxAmount', 'Discount', 'Currency', 'Reference', 'Status', 'TransactionType'],
};

function exactInvoiceLines(row: AccountingRow): AccountingRow[] {
  const quantity = BigInt(row.quantity);
  const amount = BigInt(row.amount);
  const extended = BigInt(row.unit_rate.replace('.', '')) * quantity;
  if ((extended < 0n ? extended - 50n : extended + 50n) / 100n === amount) return [row];

  const base = amount / quantity;
  const remainder = amount % quantity;
  const adjusted = remainder < 0n ? -remainder : remainder;
  const other = quantity - adjusted;
  const prorate = (minor: string) => {
    const scaled = BigInt(minor) * adjusted;
    return (scaled + (scaled < 0n ? -1n : 1n) * (quantity / 2n)) / quantity;
  };
  const tax = prorate(row.tax);
  const discount = prorate(row.discount);
  const adjustedRate = base + (remainder < 0n ? -1n : 1n);
  return [
    { ...row, quantity: Number(other), unit_rate: majorUnits(String(base))!, amount: String(base * other),
      tax: String(BigInt(row.tax) - tax), discount: String(BigInt(row.discount) - discount) },
    { ...row, quantity: Number(adjusted), unit_rate: majorUnits(String(adjustedRate))!, amount: String(adjustedRate * adjusted),
      tax: String(tax), discount: String(discount) },
  ];
}

export async function accountingCsv(db: PoolClient, scope: string[], format: AccountingFormat,
  ctx: { from: string; to: string; time_zone: string; currency: string }) {
  const { rows } = await db.query<AccountingRow>(`
    WITH bounds AS (
      SELECT $3::date::timestamp AT TIME ZONE $5 AS start_at,($4::date + 1)::timestamp AT TIME ZONE $5 AS end_at
    ), entries AS (
      SELECT e.kind,e.number,i.client_id,e.occurred_at,
        COALESCE(l.position,1) AS position,
        COALESCE(CASE WHEN jsonb_typeof(ch.price->'components')='array' THEN l.description ELSE c.description END,
          'Veterinary services') AS item,
        COALESCE(l.description,'Veterinary services') AS description,COALESCE(l.quantity,1) AS quantity,
        e.direction*COALESCE(l.amount_minor-l.tax_minor,i.total_minor) AS amount,e.direction*COALESCE(l.tax_minor,0) AS tax,
        e.direction*COALESCE(l.discount_minor,0) AS discount,'' AS method,e.reference,e.status,i.currency
      FROM billing.invoice_account i CROSS JOIN bounds b
      LEFT JOIN billing.invoice_line l ON (l.tenant_id,l.location_id,l.invoice_id)=(i.tenant_id,i.location_id,i.id)
      LEFT JOIN billing.charge ch ON (ch.tenant_id,ch.location_id,ch.id)=(l.tenant_id,l.location_id,l.charge_id)
      LEFT JOIN billing.catalog_item c ON (c.tenant_id,c.location_id,c.id)=(ch.tenant_id,ch.location_id,ch.item_id)
      CROSS JOIN LATERAL (VALUES
        ('Invoice',i.invoice_number::text,i.posted_at,1,'',CASE WHEN i.voided_at IS NULL THEN i.status ELSE 'posted' END),
        ('Void reversal','VOID-'||i.invoice_number,i.voided_at,-1,i.invoice_number::text,'voided')
      ) e(kind,number,occurred_at,direction,reference,status)
      WHERE (i.tenant_id,i.location_id)=($1,$2) AND e.occurred_at>=b.start_at AND e.occurred_at<b.end_at
      UNION ALL
      SELECT e.kind,e.number,n.client_id,e.occurred_at,1,'Invoice credit',n.reason,1,
        e.direction*(n.amount_minor-n.tax_minor),e.direction*n.tax_minor,0,'',i.invoice_number::text,e.status,i.currency
      FROM billing.credit_note n CROSS JOIN bounds b
      JOIN billing.invoice_account i ON (i.tenant_id,i.location_id,i.id)=(n.tenant_id,n.location_id,n.invoice_id)
      CROSS JOIN LATERAL (VALUES
        ('Credit note','CN-'||n.id,n.recorded_at,-1,'posted'),
        ('Void reversal','VOID-CN-'||n.id,i.voided_at,1,'voided')
      ) e(kind,number,occurred_at,direction,status)
      WHERE (n.tenant_id,n.location_id)=($1,$2) AND e.occurred_at>=b.start_at AND e.occurred_at<b.end_at
      UNION ALL
      SELECT 'Payment',i.invoice_number::text,i.client_id,p.recorded_at,1,'','Invoice payment',1,
        p.amount_minor,0,0,p.method,COALESCE(NULLIF(p.processor_ref,''),'PAY-'||p.id),'recorded',i.currency
      FROM billing.payment p CROSS JOIN bounds b
      JOIN billing.invoice_account i ON (i.tenant_id,i.location_id,i.id)=(p.tenant_id,p.location_id,p.invoice_id)
      WHERE $7 AND (p.tenant_id,p.location_id)=($1,$2) AND p.recorded_at>=b.start_at AND p.recorded_at<b.end_at
      UNION ALL
      SELECT 'Deposit','DEP-'||d.id,d.client_id,d.recorded_at,1,'',COALESCE(d.note,'Account deposit'),1,
        d.amount_minor,0,0,d.method,COALESCE(d.processor_ref,''),'recorded',$6
      FROM billing.deposit d CROSS JOIN bounds b
      WHERE $7 AND (d.tenant_id,d.location_id)=($1,$2) AND d.recorded_at>=b.start_at AND d.recorded_at<b.end_at
      UNION ALL
      SELECT 'Refund',i.invoice_number::text,r.client_id,r.recorded_at,1,'',r.reason,1,
        -r.amount_minor,-r.tax_minor,0,r.method,COALESCE(NULLIF(r.processor_ref,''),'REF-'||r.id),'recorded',i.currency
      FROM billing.refund r CROSS JOIN bounds b
      JOIN billing.invoice i ON (i.tenant_id,i.location_id,i.id)=(r.tenant_id,r.location_id,r.invoice_id)
      WHERE $7 AND (r.tenant_id,r.location_id)=($1,$2) AND r.recorded_at>=b.start_at AND r.recorded_at<b.end_at
    )
    SELECT e.*,c.name AS customer,(occurred_at AT TIME ZONE $5)::date::text AS day,
      round(amount::numeric/100/quantity,4)::text AS unit_rate
    FROM entries e JOIN registry.client c ON (c.tenant_id,c.id)=($1,e.client_id)
    ORDER BY occurred_at,kind,number,position`, [...scope, ctx.from, ctx.to, ctx.time_zone, ctx.currency, format === 'quickbooks']);

  const output = [headers[format].join(',')];
  for (const row of rows.flatMap(exactInvoiceLines)) {
    const text = csvCell;
    const numeric = (value: string | number | null) => csvCell(value, true);
    output.push((format === 'quickbooks' ? [
      text(row.number), text(row.customer), text(row.day), text(row.day), text(row.item), text(row.description),
      numeric(row.quantity), numeric(row.unit_rate), numeric(majorUnits(row.amount)), numeric(majorUnits(row.tax)),
      numeric(majorUnits(row.discount)), text(row.method), text(row.reference), text(row.status), text(row.currency), text(row.kind),
    ] : [
      text(row.customer), text(row.number), text(row.day), text(row.day), text(row.description),
      numeric(row.quantity), numeric(row.unit_rate), '', '', numeric(majorUnits(row.tax)), '',
      text(row.currency), text(row.reference), text(row.status), text(row.kind),
    ]).join(','));
  }
  return output.join('\r\n') + '\r\n';
}
