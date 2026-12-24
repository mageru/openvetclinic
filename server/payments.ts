import { Body, ConflictException, Controller, Get, Param, Post, Put } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { depositMethods, paymentMethods, proportionalTax } from '../shared/billing.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { found, id, noRawCardData, parse, required, text } from './validation.js';
import { emitWebhookEvent } from './webhooks.js';

const minor = z.number().int().positive().max(10 ** 13);
const processorRef = noRawCardData(z.string()).refine(
  value => /^[A-Za-z0-9_.:-]{1,64}$/.test(value),
  { message: 'Enter a processor-issued reference or token of up to 64 characters, with no spaces.' }).optional();
const reason = noRawCardData(required(500));
const payerName = noRawCardData(text(120)).optional();
export const payment = z.object({
  amount_minor: minor, method: z.enum(paymentMethods), payer_name: payerName, processor_ref: processorRef,
}).strict();
export const paymentList = z.array(payment).max(50);
const deposit = payment.extend({ method: z.enum(depositMethods), note: noRawCardData(text(500)).optional() });
const refund = z.object({
  amount_minor: minor, method: z.enum(paymentMethods), payment_id: id.optional(), reason, processor_ref: processorRef,
}).strict();
const creditNote = z.object({ amount_minor: minor, reason }).strict();
const voidInvoice = z.object({ reason }).strict();
const taxExemption = z.object({ tax_exempt: z.boolean(), reason: noRawCardData(text(500)).optional() })
  .refine(input => !input.tax_exempt || Boolean(input.reason), { message: 'Enter a tax exemption reason.' });

export async function clientAccountSettings(db: PoolClient, clientId: string, lock = false) {
  return found((await db.query<{ tax_exempt: boolean; tax_exempt_reason: string | null }>(
    'SELECT tax_exempt,tax_exempt_reason FROM registry.client WHERE tenant_id=$1 AND id=$2' + (lock ? ' FOR UPDATE' : ''),
    [scope[0], clientId])).rows[0], 'Client');
}

export async function availableCredit(db: PoolClient, clientId: string) {
  const { rows: [row] } = await db.query<{ deposits: string; available: string }>(`
    SELECT d.amount AS deposits, d.amount + c.amount + r.amount - p.amount AS available
    FROM (SELECT COALESCE(SUM(amount_minor),0) AS amount FROM billing.deposit WHERE tenant_id=$1 AND location_id=$2 AND client_id=$3) d,
      (SELECT COALESCE(SUM(credit_minor),0) AS amount FROM billing.credit_note WHERE tenant_id=$1 AND location_id=$2 AND client_id=$3) c,
      (SELECT COALESCE(SUM(amount_minor),0) AS amount FROM billing.refund WHERE tenant_id=$1 AND location_id=$2 AND client_id=$3 AND method='account_credit') r,
      (SELECT COALESCE(SUM(amount_minor),0) AS amount FROM billing.payment WHERE tenant_id=$1 AND location_id=$2 AND client_id=$3 AND method='account_credit') p`,
  [...scope, clientId]);
  return row;
}

export async function recordPayments(db: PoolClient, actorId: string | null, invoiceId: string, clientId: string,
  remaining: number, payments: z.infer<typeof paymentList>) {
  if (payments.reduce((sum, row) => sum + row.amount_minor, 0) > remaining) {
    throw new ConflictException('Payments cannot exceed the invoice balance due.');
  }
  const credit = payments.reduce((sum, row) => sum + (row.method === 'account_credit' ? row.amount_minor : 0), 0);
  if (credit && BigInt(credit) > BigInt((await availableCredit(db, clientId)).available)) {
    throw new ConflictException('The client does not have enough available account credit.');
  }
  const recorded = [];
  for (const row of payments) {
    const { rows: [entry] } = await db.query(`
      INSERT INTO billing.payment (tenant_id,location_id,invoice_id,client_id,amount_minor,method,payer_name,processor_ref,recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,amount_minor,method,payer_name,processor_ref,recorded_at,recorded_by`,
    [...scope, invoiceId, clientId, row.amount_minor, row.method, row.payer_name, row.processor_ref, actorId]);
    await audit(db, actorId, 'payment.recorded', entry.id);
    await emitWebhookEvent('payment.recorded', { id: entry.id, invoice_id: invoiceId }, db);
    recorded.push(entry);
  }
  return recorded;
}

async function openInvoice(db: PoolClient, invoiceId: string) {
  const { client_id } = found((await db.query<{ client_id: string }>(`
    SELECT a.client_id FROM billing.invoice i JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(i.tenant_id,i.location_id,i.visit_id)
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    WHERE i.tenant_id=$1 AND i.location_id=$2 AND i.id=$3`, [...scope, invoiceId])).rows[0], 'Invoice');
  await clientAccountSettings(db, client_id, true);
  const { rows: [invoice] } = await db.query<{
    total_minor: string; paid_minor: string; external_paid_minor: string; refunded_minor: string; external_refunded_minor: string;
    credit_note_minor: string; credit_minor: string; credit_tax_minor: string; balance_due_minor: string;
    tax_minor: string; voided_at: Date | null;
  }>(`
    SELECT i.*, (SELECT COALESCE(SUM(tax_minor),0) FROM billing.invoice_line
      WHERE (tenant_id,location_id,invoice_id)=(i.tenant_id,i.location_id,i.id)) AS tax_minor
    FROM billing.invoice_account i WHERE i.tenant_id=$1 AND i.location_id=$2 AND i.id=$3`, [...scope, invoiceId]);
  if (invoice.voided_at) throw new ConflictException('This invoice is already voided.');
  return { ...invoice, client_id };
}

function netPaid(invoice: Awaited<ReturnType<typeof openInvoice>>) {
  return Number(invoice.paid_minor) - Number(invoice.refunded_minor) - Number(invoice.credit_minor);
}

async function refundablePayment(db: PoolClient, invoiceId: string, paymentId: string) {
  const { rows } = await db.query<{
    kind: 'payment' | 'refund'; id: string; method: string; payment_id: string | null;
    amount_minor: string; external_source_minor: string | null;
  }>(`
    SELECT 'payment' AS kind,id,method,NULL::uuid AS payment_id,amount_minor,NULL::bigint AS external_source_minor,recorded_at
    FROM billing.payment WHERE tenant_id=$1 AND location_id=$2 AND invoice_id=$3
    UNION ALL
    SELECT 'refund',id,method,payment_id,amount_minor,external_source_minor,recorded_at
    FROM billing.refund WHERE tenant_id=$1 AND location_id=$2 AND invoice_id=$3
    ORDER BY recorded_at,kind,id`, [...scope, invoiceId]);
  type Balance = { method: string; remaining: number };
  const balances = new Map<string, Balance>();
  const external: Balance[] = [];
  const accountCredit: Balance[] = [];
  // Replay existing allocations in order; unlinked refunds consume the oldest available payments of each source.
  for (const entry of rows) {
    const amount = Number(entry.amount_minor);
    if (entry.kind === 'payment') {
      const balance = { method: entry.method, remaining: amount };
      balances.set(entry.id, balance);
      (entry.method === 'account_credit' ? accountCredit : external).push(balance);
      continue;
    }
    const linked = entry.payment_id ? balances.get(entry.payment_id) : undefined;
    const externalAmount = Number(entry.external_source_minor);
    for (const [source, sourceAmount] of [[external, externalAmount], [accountCredit, amount - externalAmount]] as const) {
      let unallocated = sourceAmount;
      if (linked && (linked.method === 'account_credit') === (source === accountCredit)) {
        const applied = Math.min(linked.remaining, unallocated);
        linked.remaining -= applied;
        unallocated -= applied;
      }
      for (const balance of source) {
        if (unallocated === 0) break;
        const applied = Math.min(balance.remaining, unallocated);
        balance.remaining -= applied;
        unallocated -= applied;
      }
    }
  }
  return found(balances.get(paymentId), 'Payment');
}

@Controller()
export class PaymentsController {
  @RequirePermission('billing.read')
  @Get('clients/:clientId/account')
  account(@Param('clientId') rawId: string) {
    const clientId = parse(id, rawId);
    return transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const settings = await clientAccountSettings(db, clientId);
      const credit = await availableCredit(db, clientId);
      const { rows: [currency] } = await db.query<{ currency: string }>(
        'SELECT currency FROM identity.location WHERE tenant_id=$1 AND id=$2', scope);
      const { rows: invoices } = await db.query(`
        SELECT id,appointment_id,invoice_number,currency,total_minor,paid_minor,refunded_minor,credit_note_minor,
          balance_due_minor,status,posted_at FROM billing.invoice_account
        WHERE tenant_id=$1 AND location_id=$2 AND client_id=$3 ORDER BY posted_at DESC,invoice_number DESC`, [...scope, clientId]);
      const { rows: ledger } = await db.query(`
        WITH entries AS (
          SELECT 'deposit' AS kind,d.id,NULL::uuid AS invoice_id,NULL::bigint AS invoice_number,d.amount_minor,
            NULL::bigint AS tax_minor,NULL::bigint AS credit_minor,d.method,d.payer_name,d.processor_ref,d.note AS reason,d.recorded_by,d.recorded_at
          FROM billing.deposit d WHERE d.tenant_id=$1 AND d.location_id=$2 AND d.client_id=$3
          UNION ALL
          SELECT 'payment',p.id,p.invoice_id,i.invoice_number,p.amount_minor,NULL,NULL,p.method,p.payer_name,p.processor_ref,NULL,p.recorded_by,p.recorded_at
          FROM billing.payment p JOIN billing.invoice_account i ON (i.tenant_id,i.location_id,i.id)=(p.tenant_id,p.location_id,p.invoice_id)
          WHERE p.tenant_id=$1 AND p.location_id=$2 AND i.client_id=$3
          UNION ALL
          SELECT 'refund',r.id,r.invoice_id,i.invoice_number,r.amount_minor,r.tax_minor,NULL,r.method,NULL,r.processor_ref,r.reason,r.recorded_by,r.recorded_at
          FROM billing.refund r JOIN billing.invoice i ON (i.tenant_id,i.location_id,i.id)=(r.tenant_id,r.location_id,r.invoice_id)
          WHERE r.tenant_id=$1 AND r.location_id=$2 AND r.client_id=$3
          UNION ALL
          SELECT 'credit_note',c.id,c.invoice_id,i.invoice_number,c.amount_minor,c.tax_minor,c.credit_minor,NULL,NULL,NULL,c.reason,c.recorded_by,c.recorded_at
          FROM billing.credit_note c JOIN billing.invoice i ON (i.tenant_id,i.location_id,i.id)=(c.tenant_id,c.location_id,c.invoice_id)
          WHERE c.tenant_id=$1 AND c.location_id=$2 AND c.client_id=$3
          UNION ALL
          SELECT 'void',i.id,i.id,i.invoice_number,i.total_minor,NULL,NULL,NULL,NULL,NULL,v.reason,v.recorded_by,v.recorded_at
          FROM billing.invoice_void v JOIN billing.invoice_account i ON (i.tenant_id,i.location_id,i.id)=(v.tenant_id,v.location_id,v.invoice_id)
          WHERE v.tenant_id=$1 AND v.location_id=$2 AND i.client_id=$3
        ) SELECT * FROM entries ORDER BY recorded_at,kind,id`, [...scope, clientId]);
      function sum(field: 'balance_due_minor' | 'total_minor' | 'paid_minor' | 'refunded_minor', excludeVoided = false) {
        return invoices.reduce((total, row) => total + (excludeVoided && row.status === 'voided' ? 0n : BigInt(row[field])), 0n).toString();
      }
      return { ...settings, ...currency, available_credit_minor: credit.available, total_deposits_minor: credit.deposits,
        balance_due_minor: sum('balance_due_minor'), total_invoiced_minor: sum('total_minor', true),
        total_paid_minor: sum('paid_minor'), total_refunded_minor: sum('refunded_minor'), invoices, ledger };
    });
  }

  @RequirePermission('billing.write')
  @Post('clients/:clientId/deposits')
  deposit(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Body() raw: unknown) {
    const clientId = parse(id, rawId);
    const input = parse(deposit, raw);
    return transaction(async db => {
      await clientAccountSettings(db, clientId, true);
      const { rows: [entry] } = await db.query(`
        INSERT INTO billing.deposit (tenant_id,location_id,client_id,amount_minor,method,payer_name,processor_ref,note,recorded_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,amount_minor,method,payer_name,processor_ref,note,recorded_at,recorded_by`,
      [...scope, clientId, input.amount_minor, input.method, input.payer_name, input.processor_ref, input.note, user.id]);
      await audit(db, user.id, 'deposit.recorded', entry.id);
      return entry;
    });
  }

  @RequirePermission('billing.override')
  @Put('clients/:clientId/tax-exemption')
  exemption(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Body() raw: unknown) {
    const clientId = parse(id, rawId);
    const input = parse(taxExemption, raw);
    return transaction(async db => {
      const settings = found((await db.query(`
        UPDATE registry.client SET tax_exempt=$3,tax_exempt_reason=$4 WHERE tenant_id=$1 AND id=$2
        RETURNING tax_exempt,tax_exempt_reason`, [scope[0], clientId, input.tax_exempt, input.reason || null])).rows[0], 'Client');
      await audit(db, user.id, 'client.tax_exemption_updated', clientId);
      return settings;
    });
  }

  @RequirePermission('billing.write')
  @Post('invoices/:invoiceId/payments')
  pay(@CurrentUser() user: AuthUser, @Param('invoiceId') rawId: string, @Body() raw: unknown) {
    const invoiceId = parse(id, rawId);
    const { payments } = parse(z.object({ payments: paymentList.min(1) }).strict(), raw);
    return transaction(async db => {
      const invoice = await openInvoice(db, invoiceId);
      return { payments: await recordPayments(db, user.id, invoiceId, invoice.client_id, Number(invoice.balance_due_minor), payments) };
    });
  }

  @RequirePermission('billing.refund')
  @Post('invoices/:invoiceId/refunds')
  refund(@CurrentUser() user: AuthUser, @Param('invoiceId') rawId: string, @Body() raw: unknown) {
    const invoiceId = parse(id, rawId);
    const input = parse(refund, raw);
    return transaction(async db => {
      const invoice = await openInvoice(db, invoiceId);
      const paid = netPaid(invoice);
      if (input.amount_minor > paid) throw new ConflictException('Refund cannot exceed the net amount paid.');
      const externalRemaining = Number(invoice.external_paid_minor) - Number(invoice.external_refunded_minor);
      const creditRemaining = Number(invoice.paid_minor) - Number(invoice.refunded_minor) - externalRemaining;
      let externalSource = input.method === 'account_credit' ? Math.max(0, input.amount_minor - creditRemaining) : input.amount_minor;
      if (input.payment_id) {
        const original = await refundablePayment(db, invoiceId, input.payment_id);
        if (input.amount_minor > original.remaining) throw new ConflictException('Refund cannot exceed the selected payment’s remaining balance.');
        if (original.method === 'account_credit' && input.method !== 'account_credit') {
          throw new ConflictException('Return account credit payments to account credit.');
        }
        externalSource = original.method === 'account_credit' ? 0 : input.amount_minor;
      }
      if (externalSource > externalRemaining || input.amount_minor - externalSource > creditRemaining) {
        throw new ConflictException(input.method === 'account_credit'
          ? 'Refund cannot exceed the remaining balance of that payment source.'
          : 'Return account credit payments to account credit.');
      }
      const total = Number(invoice.total_minor);
      const adjustedTotal = total - Number(invoice.credit_note_minor);
      const effectiveTax = Math.max(0, Number(invoice.tax_minor) - Number(invoice.credit_tax_minor));
      const paidBefore = Math.min(paid, adjustedTotal);
      const paidAfter = Math.min(paid - input.amount_minor, adjustedTotal);
      const tax = proportionalTax(paidBefore, total, effectiveTax) - proportionalTax(paidAfter, total, effectiveTax);
      const { rows: [entry] } = await db.query(`
        INSERT INTO billing.refund (tenant_id,location_id,invoice_id,payment_id,client_id,amount_minor,external_source_minor,tax_minor,method,reason,processor_ref,recorded_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        RETURNING id,payment_id,amount_minor,tax_minor,method,reason,processor_ref,recorded_at,recorded_by`,
      [...scope, invoiceId, input.payment_id, invoice.client_id, input.amount_minor, externalSource, tax, input.method, input.reason, input.processor_ref, user.id]);
      await audit(db, user.id, 'refund.recorded', entry.id);
      return entry;
    });
  }

  @RequirePermission('billing.refund')
  @Post('invoices/:invoiceId/credit-notes')
  creditNote(@CurrentUser() user: AuthUser, @Param('invoiceId') rawId: string, @Body() raw: unknown) {
    const invoiceId = parse(id, rawId);
    const input = parse(creditNote, raw);
    return transaction(async db => {
      const invoice = await openInvoice(db, invoiceId);
      const total = Number(invoice.total_minor);
      const credited = Number(invoice.credit_note_minor);
      if (input.amount_minor > total - credited) throw new ConflictException('Credit note cannot exceed the remaining invoice amount.');
      const credit = Math.max(0, input.amount_minor - Number(invoice.balance_due_minor));
      const tax = proportionalTax(credited + input.amount_minor, total, Number(invoice.tax_minor)) - Number(invoice.credit_tax_minor);
      const { rows: [entry] } = await db.query(`
        INSERT INTO billing.credit_note (tenant_id,location_id,invoice_id,client_id,amount_minor,credit_minor,tax_minor,reason,recorded_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,amount_minor,credit_minor,tax_minor,reason,recorded_at,recorded_by`,
      [...scope, invoiceId, invoice.client_id, input.amount_minor, credit, tax, input.reason, user.id]);
      await audit(db, user.id, 'credit_note.issued', entry.id);
      return entry;
    });
  }

  @RequirePermission('billing.refund')
  @Post('invoices/:invoiceId/void')
  void(@CurrentUser() user: AuthUser, @Param('invoiceId') rawId: string, @Body() raw: unknown) {
    const invoiceId = parse(id, rawId);
    const input = parse(voidInvoice, raw);
    return transaction(async db => {
      const invoice = await openInvoice(db, invoiceId);
      if (netPaid(invoice) > 0) throw new ConflictException('Refund the remaining payments before voiding this invoice.');
      const { rows: [entry] } = await db.query(`
        INSERT INTO billing.invoice_void (tenant_id,location_id,invoice_id,reason,recorded_by)
        VALUES ($1,$2,$3,$4,$5) RETURNING invoice_id,reason,recorded_at,recorded_by`, [...scope, invoiceId, input.reason, user.id]);
      await audit(db, user.id, 'invoice.voided', invoiceId);
      return entry;
    });
  }
}
