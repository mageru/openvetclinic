import { BadRequestException, Body, ConflictException, Controller, Get, Param, Patch, Post, Put, Query, Res, ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { agingBuckets, agingLabels, collectionsChannels, lateFeeTypes, paymentPlanCadences, type LateFee, type LateFeePolicy,
  type OpenInvoice, type PaymentPlan, type PaymentPlanInstallment, type ReceivableClient, type Receivables } from '../shared/ar.js';
import { CurrentUser, RequireAnyPermission, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { availableCredit } from './payments.js';
import { clinicalPdf } from './pdf.js';
import { statementEmailProvider } from './reminder-providers.js';
import { majorUnits } from './reporting.js';
import { date, found, id, noRawCardData, parse, required, text } from './validation.js';

const agingQuery = z.object({ bucket: z.enum(agingBuckets).optional(), collections_only: z.enum(['true', 'false']).optional() });
const followUpInput = z.object({
  channel: z.enum(collectionsChannels), outcome: noRawCardData(required(120)), note: noRawCardData(required(2000)),
  next_follow_up_on: date.refine(value => value >= '0001-01-01', 'Enter a valid follow-up date.').nullish(),
}).strict();
const flagInput = z.object({ collections_flag: z.boolean() }).strict();
const minor = z.number().int().min(0).max(10 ** 13);
const policyInput = z.object({
  enabled: z.boolean(), grace_days: z.number().int().min(0).max(365), fee_type: z.enum(lateFeeTypes),
  flat_fee_minor: minor, monthly_interest_bps: z.number().int().min(0).max(10000),
}).strict().refine(input => !input.enabled || (input.fee_type === 'flat' ? input.flat_fee_minor : input.monthly_interest_bps) > 0,
  'Enter a positive fee or interest rate to enable the policy.');
const defaultPolicy: LateFeePolicy = {
  enabled: false, grace_days: 30, fee_type: 'flat', flat_fee_minor: '0', monthly_interest_bps: 0,
};
const planInput = z.object({
  invoice_id: id.nullish(), title: noRawCardData(required(120)).default('Payment plan'),
  total_minor: minor.min(1), installment_count: z.number().int().min(2).max(60),
  cadence: z.enum(paymentPlanCadences).default('monthly'),
  start_date: date.refine(value => value >= '0001-01-01' && value <= '9994-12-31', 'Enter a valid plan start date.'),
  notes: noRawCardData(text(2000)).default(''),
}).strict().refine(input => input.total_minor >= input.installment_count, 'Each installment must be at least one minor currency unit.');
const installmentPayment = z.object({
  amount_minor: minor.min(1), payment_reference: noRawCardData(text(120)).default(''),
}).strict();
const feeInput = z.object({
  invoice_id: id.nullish(), amount_minor: minor.min(1).optional(), fee_type: z.enum(lateFeeTypes).optional(),
  reason: noRawCardData(text(2000)).default(''),
}).strict().refine(input => (input.amount_minor === undefined) === (input.fee_type === undefined),
  'Provide both the amount and fee type for a custom assessment.');
const feeWaiver = z.object({ reason: noRawCardData(required(2000)) }).strict();
const policyColumns = 'enabled,grace_days,fee_type,flat_fee_minor,monthly_interest_bps';
const planColumns = 'id,invoice_id,title,total_minor,installment_count,cadence,start_date::text,status,notes';
const installmentColumns = 'id,installment_number,due_date::text,amount_minor,paid_minor,paid_at,payment_reference';

function agingBucketSql(age: string) {
  return `CASE WHEN ${age} <= 30 THEN 0 WHEN ${age} <= 60 THEN 1 WHEN ${age} <= 90 THEN 2 ELSE 3 END`;
}

async function clinicDetails(db: PoolClient) {
  return (await db.query<{ name: string; location: string; currency: string; time_zone: string; today: string }>(`
    SELECT t.name,l.name AS location,l.currency,l.time_zone,(now() AT TIME ZONE l.time_zone)::date::text AS today
    FROM identity.location l JOIN identity.tenant t ON t.id=l.tenant_id WHERE (l.tenant_id,l.id)=($1,$2)`, scope)).rows[0];
}

async function openInvoices(db: PoolClient, clinic: Awaited<ReturnType<typeof clinicDetails>>, clientId: string | null) {
  return (await db.query<OpenInvoice & { client_id: string }>(`
    SELECT id,client_id,invoice_number,(posted_at AT TIME ZONE $4)::date::text AS posted_on,
      total_minor,paid_minor,refunded_minor,credit_note_minor,credit_minor,balance_due_minor,
      ${agingBucketSql('$3::date - (posted_at AT TIME ZONE $4)::date')} AS bucket
    FROM billing.invoice_account WHERE (tenant_id,location_id)=($1,$2) AND balance_due_minor>0
      AND ($5::uuid IS NULL OR client_id=$5)
    ORDER BY posted_at,invoice_number`, [...scope, clinic.today, clinic.time_zone, clientId])).rows;
}

function balances(invoices: OpenInvoice[]) {
  const buckets = agingBuckets.map(() => 0n);
  for (const invoice of invoices) buckets[invoice.bucket] += BigInt(invoice.balance_due_minor);
  return { buckets_minor: buckets.map(String), total_due_minor: buckets.reduce((sum, amount) => sum + amount, 0n).toString() };
}

async function clientDetails(db: PoolClient, clientId: string, lock = false) {
  return found((await db.query<{ name: string; phone: string; email: string; addresses: string[] }>(`
    SELECT name,phone,email,addresses FROM registry.client WHERE (tenant_id,id)=($1,$2)${lock ? ' FOR KEY SHARE' : ''}`,
  [scope[0], clientId])).rows[0], 'Client');
}

async function lateFeePolicy(db: PoolClient) {
  return (await db.query<LateFeePolicy>(`SELECT ${policyColumns} FROM billing.ar_late_fee_policy
    WHERE (tenant_id,location_id)=($1,$2)`, scope)).rows[0] ?? defaultPolicy;
}

async function verifyInvoice(db: PoolClient, clientId: string, invoiceId: string | null | undefined) {
  if (!invoiceId) return;
  const { rowCount } = await db.query(`SELECT 1 FROM billing.invoice_account
    WHERE (tenant_id,location_id,client_id,id)=($1,$2,$3,$4)`, [...scope, clientId, invoiceId]);
  if (!rowCount) throw new BadRequestException('Select an invoice belonging to this client.');
}

async function paymentPlans(db: PoolClient, clientId: string, planId: string | null = null) {
  return (await db.query<PaymentPlan>(`
    SELECT ${planColumns}, COALESCE((
      SELECT jsonb_agg(to_jsonb(i) ORDER BY i.installment_number) FROM (
        SELECT id,installment_number,due_date::text,amount_minor::text,paid_minor::text,paid_at,payment_reference
        FROM billing.payment_plan_installment WHERE (tenant_id,location_id,plan_id)=($1,$2,p.id)
      ) i
    ), '[]') AS installments
    FROM billing.payment_plan p WHERE (tenant_id,location_id,client_id)=($1,$2,$3) AND ($4::uuid IS NULL OR id=$4)
    ORDER BY created_at DESC,id`, [...scope, clientId, planId])).rows;
}

async function lateFees(db: PoolClient, clientId: string, feeId: string | null = null) {
  return (await db.query<LateFee>(`
    SELECT f.id,f.invoice_id,f.assessed_on::text,f.fee_type,f.amount_minor,f.reason,f.status,
      a.name AS assessed_by_name,w.name AS waived_by_name,f.waived_at,f.waiver_reason
    FROM billing.ar_late_fee f
    LEFT JOIN identity.staff a ON (a.tenant_id,a.location_id,a.id)=(f.tenant_id,f.location_id,f.assessed_by)
    LEFT JOIN identity.staff w ON (w.tenant_id,w.location_id,w.id)=(f.tenant_id,f.location_id,f.waived_by)
    WHERE (f.tenant_id,f.location_id,f.client_id)=($1,$2,$3) AND ($4::uuid IS NULL OR f.id=$4)
    ORDER BY f.assessed_at DESC,f.id`, [...scope, clientId, feeId])).rows;
}

async function buildStatement(clientId: string) {
  const { clinic, client, invoices, available, aging, fees } = await transaction(async db => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const clinic = await clinicDetails(db);
    const client = await clientDetails(db, clientId);
    const invoices = await openInvoices(db, clinic, clientId);
    const { available } = await availableCredit(db, clientId);
    const { rows: [{ fees }] } = await db.query<{ fees: string }>(`SELECT COALESCE(sum(amount_minor),0)::text AS fees
      FROM billing.ar_late_fee WHERE (tenant_id,location_id,client_id)=($1,$2,$3) AND status='assessed'`, [...scope, clientId]);
    return { clinic, client, invoices, available, aging: balances(invoices), fees };
  });
  const net = BigInt(aging.total_due_minor) + BigInt(fees) - BigInt(available);
  const netDue = (net < 0n ? 0n : net).toString();
  const money = (minor: string) => `${clinic.currency} ${majorUnits(minor)}`;
  const pdf = await clinicalPdf('Client account statement', [
    clinic.name, clinic.location, 'Statement date: ' + clinic.today, '',
    'Bill to: ' + client.name, ...client.addresses, ...[client.email, client.phone].filter(Boolean), '',
    'Aging from invoice date', ...agingLabels.map((label, index) => label + '  |  ' + money(aging.buckets_minor[index])),
    '', 'Open invoices',
    ...invoices.flatMap(i => {
      const adjustments = [
        ...(i.credit_note_minor !== '0' ? ['Credit notes: −' + money(i.credit_note_minor)] : []),
        ...(i.refunded_minor !== '0' ? ['Refunds: +' + money(i.refunded_minor)] : []),
        ...(i.credit_minor !== '0' ? ['Transferred to account credit: +' + money(i.credit_minor)] : []),
      ];
      return [
        `Invoice #${i.invoice_number}  |  ${i.posted_on}`,
        `Invoiced: ${money(i.total_minor)}  |  Paid: ${money(i.paid_minor)}  |  Balance: ${money(i.balance_due_minor)}`,
        ...(adjustments.length ? [adjustments.join('  |  ')] : []),
      ];
    }),
    ...(invoices.length ? [] : ['No open invoices.']),
    '', 'Open invoice balance: ' + money(aging.total_due_minor),
    ...(fees !== '0' ? ['Open late fees and interest: ' + money(fees)] : []),
    'Available account credit: ' + money(available),
    'Net amount due: ' + money(netDue),
  ]);
  return { clinic, client, pdf, netDue, filename: 'account-statement-' + clinic.today + '.pdf' };
}

async function recordStatement(clientId: string, actorId: string, statement: Awaited<ReturnType<typeof buildStatement>>, to?: string) {
  await transaction(async db => {
    const method = to ? 'email' : 'pdf';
    const { rows: [entry] } = await db.query(`
      INSERT INTO billing.statement_log (tenant_id,location_id,client_id,actor_id,as_of_date,delivery_method,recipient_email,total_due_minor)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [...scope, clientId, actorId, statement.clinic.today, method, to ?? null, statement.netDue]);
    await audit(db, actorId, to ? 'ar.statement_emailed' : 'ar.statement_generated', clientId, { subjectType: 'client',
      metadata: { statement_id: entry.id, as_of_date: statement.clinic.today, total_due_minor: statement.netDue } });
  });
}

@Controller('ar')
export class AccountsReceivableController {
  @RequireAnyPermission('billing.read', 'reports.financial')
  @Get('aging')
  aging(@Query() raw: unknown): Promise<Receivables> {
    const { bucket, collections_only } = parse(agingQuery, raw);
    return transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const clinic = await clinicDetails(db);
      const invoices = await openInvoices(db, clinic, null);
      const byClient = new Map<string, OpenInvoice[]>();
      for (const { client_id, ...invoice } of invoices) {
        if (!byClient.has(client_id)) byClient.set(client_id, []);
        byClient.get(client_id)!.push(invoice);
      }
      const { rows } = await db.query<Omit<ReceivableClient, 'open_invoices' | 'open_invoice_count' | 'buckets_minor' | 'total_due_minor'>>(`
        WITH clients AS (
          SELECT unnest($3::uuid[]) AS id UNION
          SELECT client_id FROM billing.collections_flag WHERE (tenant_id,location_id)=($1,$2) UNION
          SELECT client_id FROM billing.payment_plan WHERE (tenant_id,location_id)=($1,$2) AND status='active' UNION
          SELECT client_id FROM billing.ar_late_fee WHERE (tenant_id,location_id)=($1,$2) AND status='assessed'
        )
        SELECT c.id,c.name,c.email,c.phone,f.client_id IS NOT NULL AS collections_flag,
          s.as_of_date AS last_statement_on,l.next_follow_up_on,(d.amount+n.amount+r.amount-p.amount)::text AS available_credit_minor,
          pp.active_plan_count,pp.next_installment_due_on,lf.late_fees_due_minor
        FROM clients ids JOIN registry.client c ON (c.tenant_id,c.id)=($1,ids.id)
        LEFT JOIN billing.collections_flag f ON (f.tenant_id,f.location_id,f.client_id)=($1,$2,c.id)
        LEFT JOIN LATERAL (
          SELECT as_of_date::text FROM billing.statement_log WHERE (tenant_id,location_id,client_id)=($1,$2,c.id)
          ORDER BY as_of_date DESC LIMIT 1
        ) s ON true
        LEFT JOIN LATERAL (
          SELECT next_follow_up_on::text FROM billing.collections_log WHERE (tenant_id,location_id,client_id)=($1,$2,c.id)
          ORDER BY recorded_at DESC,id DESC LIMIT 1
        ) l ON true
        CROSS JOIN LATERAL (
          SELECT count(DISTINCT plan.id)::int AS active_plan_count,min(i.due_date)::text AS next_installment_due_on
          FROM billing.payment_plan plan LEFT JOIN billing.payment_plan_installment i
            ON (i.tenant_id,i.location_id,i.plan_id)=(plan.tenant_id,plan.location_id,plan.id) AND i.paid_minor<i.amount_minor
          WHERE (plan.tenant_id,plan.location_id,plan.client_id)=($1,$2,c.id) AND plan.status='active'
        ) pp
        CROSS JOIN LATERAL (SELECT COALESCE(sum(amount_minor),0)::text AS late_fees_due_minor FROM billing.ar_late_fee
          WHERE (tenant_id,location_id,client_id)=($1,$2,c.id) AND status='assessed') lf
        CROSS JOIN LATERAL (SELECT COALESCE(sum(amount_minor),0) AS amount FROM billing.deposit
          WHERE (tenant_id,location_id,client_id)=($1,$2,c.id)) d
        CROSS JOIN LATERAL (SELECT COALESCE(sum(credit_minor),0) AS amount FROM billing.credit_note
          WHERE (tenant_id,location_id,client_id)=($1,$2,c.id)) n
        CROSS JOIN LATERAL (SELECT COALESCE(sum(amount_minor),0) AS amount FROM billing.refund
          WHERE (tenant_id,location_id,client_id)=($1,$2,c.id) AND method='account_credit') r
        CROSS JOIN LATERAL (SELECT COALESCE(sum(amount_minor),0) AS amount FROM billing.payment
          WHERE (tenant_id,location_id,client_id)=($1,$2,c.id) AND method='account_credit') p
        WHERE NOT $4::boolean OR f.client_id IS NOT NULL ORDER BY c.name,c.id`,
      [...scope, [...byClient.keys()], collections_only === 'true']);
      const clients = rows.flatMap(row => {
        const open = byClient.get(row.id) ?? [];
        if (bucket && !open.some(i => agingBuckets[i.bucket] === bucket)) return [];
        return [{ ...row, open_invoices: open, open_invoice_count: open.length, ...balances(open) }];
      });
      return { as_of_date: clinic.today, currency: clinic.currency, ...balances(invoices), clients };
    });
  }

  @RequireAnyPermission('billing.read', 'reports.financial')
  @Get('clients/:clientId/statement.pdf')
  async statementPdf(@Param('clientId') rawId: string, @CurrentUser() user: AuthUser, @Res() res: Response) {
    const clientId = parse(id, rawId);
    const statement = await buildStatement(clientId);
    await recordStatement(clientId, user.id, statement);
    res.attachment(statement.filename).type('application/pdf').send(statement.pdf);
  }

  @RequirePermission('billing.write')
  @Post('clients/:clientId/statement/email')
  async statementEmail(@Param('clientId') rawId: string, @CurrentUser() user: AuthUser) {
    const clientId = parse(id, rawId);
    const statement = await buildStatement(clientId);
    const to = statement.client.email.trim();
    if (!z.email().safeParse(to).success) throw new BadRequestException('Add a valid primary email address to the client profile first.');
    try {
      const send = statementEmailProvider(process.env);
      if (!send) throw new Error();
      await send({ to, clinic: statement.clinic.name, filename: statement.filename, pdf: statement.pdf });
    } catch {
      throw new ServiceUnavailableException('Could not send the statement. Check clinic email delivery settings or download the PDF instead.');
    }
    await recordStatement(clientId, user.id, statement, to);
    return { sent: true };
  }

  @RequirePermission('billing.read')
  @Get('late-fee-policy')
  getPolicy() {
    return transaction(lateFeePolicy);
  }

  @RequirePermission('billing.write')
  @Put('late-fee-policy')
  updatePolicy(@Body() raw: unknown, @CurrentUser() user: AuthUser) {
    const input = parse(policyInput, raw);
    return transaction(async db => {
      const { rows: [policy] } = await db.query<LateFeePolicy>(`
        INSERT INTO billing.ar_late_fee_policy (tenant_id,location_id,enabled,grace_days,fee_type,flat_fee_minor,monthly_interest_bps,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (tenant_id,location_id) DO UPDATE SET enabled=excluded.enabled,grace_days=excluded.grace_days,
          fee_type=excluded.fee_type,flat_fee_minor=excluded.flat_fee_minor,monthly_interest_bps=excluded.monthly_interest_bps,
          updated_by=excluded.updated_by,updated_at=now()
        RETURNING ${policyColumns}`,
      [...scope, input.enabled, input.grace_days, input.fee_type, input.flat_fee_minor, input.monthly_interest_bps, user.id]);
      await audit(db, user.id, 'ar.late_fee_policy_updated', scope[1], { subjectType: 'location', metadata: { ...policy } });
      return policy;
    });
  }

  @RequirePermission('billing.read')
  @Get('clients/:clientId/payment-plans')
  listPlans(@Param('clientId') rawId: string) {
    const clientId = parse(id, rawId);
    return transaction(async db => {
      await clientDetails(db, clientId, true);
      return paymentPlans(db, clientId);
    });
  }

  @RequirePermission('billing.write')
  @Post('clients/:clientId/payment-plans')
  createPlan(@Param('clientId') rawId: string, @Body() raw: unknown, @CurrentUser() user: AuthUser) {
    const clientId = parse(id, rawId);
    const input = parse(planInput, raw);
    return transaction(async db => {
      await clientDetails(db, clientId, true);
      await verifyInvoice(db, clientId, input.invoice_id);
      const { rows: [{ id: planId }] } = await db.query<{ id: string }>(`
        INSERT INTO billing.payment_plan
          (tenant_id,location_id,client_id,invoice_id,title,total_minor,installment_count,cadence,start_date,notes,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [...scope, clientId, input.invoice_id ?? null, input.title, input.total_minor, input.installment_count,
        input.cadence, input.start_date, input.notes, user.id]);
      await db.query(`
        INSERT INTO billing.payment_plan_installment (tenant_id,location_id,plan_id,installment_number,due_date,amount_minor)
        SELECT $1,$2,$3,n,CASE $4::text WHEN 'monthly' THEN ($5::date + make_interval(months=>n-1))::date
          WHEN 'weekly' THEN $5::date + 7*(n-1) ELSE $5::date + 14*(n-1) END,
          $6::bigint / $7::int + CASE WHEN n=$7 THEN $6::bigint % $7::int ELSE 0 END
        FROM generate_series(1,$7::int) n`, [...scope, planId, input.cadence, input.start_date, input.total_minor, input.installment_count]);
      await audit(db, user.id, 'ar.payment_plan_created', planId, {
        subjectType: 'payment_plan', metadata: { client_id: clientId, invoice_id: input.invoice_id ?? null, total_minor: input.total_minor },
      });
      return (await paymentPlans(db, clientId, planId))[0];
    });
  }

  @RequirePermission('billing.write')
  @Post('payment-plans/:planId/installments/:installmentId/pay')
  payInstallment(@Param('planId') rawPlan: string, @Param('installmentId') rawInstallment: string,
    @Body() raw: unknown, @CurrentUser() user: AuthUser) {
    const planId = parse(id, rawPlan);
    const installmentId = parse(id, rawInstallment);
    const input = parse(installmentPayment, raw);
    return transaction(async db => {
      const plan = found((await db.query<{ status: PaymentPlan['status']; client_id: string }>(`SELECT status,client_id
        FROM billing.payment_plan WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, planId])).rows[0], 'Payment plan');
      if (plan.status !== 'active') throw new BadRequestException('Only active plans can receive installment payments.');
      const keys = [...scope, planId, installmentId];
      const previous = found((await db.query<PaymentPlanInstallment>(`SELECT ${installmentColumns} FROM billing.payment_plan_installment
        WHERE (tenant_id,location_id,plan_id,id)=($1,$2,$3,$4)`, keys)).rows[0], 'Installment');
      if (BigInt(input.amount_minor) > BigInt(previous.amount_minor) - BigInt(previous.paid_minor)) {
        throw new BadRequestException('Payment exceeds the remaining installment amount.');
      }
      await db.query(`UPDATE billing.payment_plan_installment SET paid_minor=paid_minor+$5,paid_at=now(),
        payment_reference=$6,recorded_by=$7 WHERE (tenant_id,location_id,plan_id,id)=($1,$2,$3,$4)`,
      [...keys, input.amount_minor, input.payment_reference, user.id]);
      await db.query(`UPDATE billing.payment_plan SET updated_at=now(),status=CASE WHEN EXISTS (
        SELECT 1 FROM billing.payment_plan_installment WHERE (tenant_id,location_id,plan_id)=($1,$2,$3) AND paid_minor<amount_minor
      ) THEN 'active' ELSE 'completed' END WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, planId]);
      await audit(db, user.id, 'ar.installment_paid', installmentId, { subjectType: 'payment_plan_installment',
        metadata: { plan_id: planId, amount_minor: input.amount_minor, payment_reference: input.payment_reference } });
      return (await paymentPlans(db, plan.client_id, planId))[0];
    });
  }

  @RequirePermission('billing.write')
  @Patch('payment-plans/:planId/cancel')
  cancelPlan(@Param('planId') rawId: string, @CurrentUser() user: AuthUser) {
    const planId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [plan] } = await db.query<{ client_id: string }>(`UPDATE billing.payment_plan SET status='canceled',updated_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='active' RETURNING client_id`, [...scope, planId]);
      if (!plan) {
        found((await db.query('SELECT 1 FROM billing.payment_plan WHERE (tenant_id,location_id,id)=($1,$2,$3)', [...scope, planId])).rows[0],
          'Payment plan');
        throw new BadRequestException('Only active plans can be canceled.');
      }
      await audit(db, user.id, 'ar.payment_plan_canceled', planId, { subjectType: 'payment_plan' });
      return (await paymentPlans(db, plan.client_id, planId))[0];
    });
  }

  @RequirePermission('billing.read')
  @Get('clients/:clientId/late-fees')
  listFees(@Param('clientId') rawId: string) {
    const clientId = parse(id, rawId);
    return transaction(async db => {
      await clientDetails(db, clientId, true);
      return lateFees(db, clientId);
    });
  }

  @RequirePermission('billing.write')
  @Post('clients/:clientId/late-fees')
  assessFee(@Param('clientId') rawId: string, @Body() raw: unknown, @CurrentUser() user: AuthUser) {
    const clientId = parse(id, rawId);
    const input = parse(feeInput, raw);
    return transaction(async db => {
      await clientDetails(db, clientId, true);
      await verifyInvoice(db, clientId, input.invoice_id);
      const clinic = await clinicDetails(db);
      if (input.invoice_id) {
        await db.query(`SELECT 1 FROM billing.invoice WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR NO KEY UPDATE`,
          [...scope, input.invoice_id]);
        const { rowCount } = await db.query(`SELECT 1 FROM billing.ar_late_fee
          WHERE (tenant_id,location_id,invoice_id)=($1,$2,$3) AND status<>'waived'
            AND date_trunc('month', assessed_on::timestamp)=date_trunc('month', $4::date::timestamp) LIMIT 1`,
        [...scope, input.invoice_id, clinic.today]);
        if (rowCount) {
          throw new ConflictException('A late fee has already been assessed for this invoice in the current billing period.');
        }
      }
      let amount = BigInt(input.amount_minor ?? 0);
      let feeType = input.fee_type;
      if (!feeType) {
        const policy = await lateFeePolicy(db);
        if (!policy.enabled) throw new BadRequestException('Enable a late fee policy or enter a custom assessment.');
        const { rows: [{ overdue }] } = await db.query<{ overdue: string }>(`SELECT COALESCE(sum(balance_due_minor),0)::text AS overdue
          FROM billing.invoice_account WHERE (tenant_id,location_id,client_id)=($1,$2,$3)
            AND ($4::uuid IS NULL OR id=$4) AND (posted_at AT TIME ZONE $5)::date + $6::int < $7::date`,
        [...scope, clientId, input.invoice_id ?? null, clinic.time_zone, policy.grace_days, clinic.today]);
        if (overdue === '0') throw new BadRequestException('No open invoice balance is past the grace period.');
        feeType = policy.fee_type;
        amount = feeType === 'flat' ? BigInt(policy.flat_fee_minor) : (BigInt(overdue) * BigInt(policy.monthly_interest_bps) + 5000n) / 10000n;
        if (!amount) throw new BadRequestException('The configured fee or interest rounds to zero.');
      }
      const { rows: [{ id: feeId }] } = await db.query<{ id: string }>(`INSERT INTO billing.ar_late_fee
        (tenant_id,location_id,client_id,invoice_id,assessed_on,fee_type,amount_minor,reason,assessed_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [...scope, clientId, input.invoice_id ?? null, clinic.today, feeType, amount.toString(), input.reason, user.id]);
      await audit(db, user.id, 'ar.late_fee_assessed', feeId, { subjectType: 'ar_late_fee', reason: input.reason,
        metadata: { client_id: clientId, invoice_id: input.invoice_id ?? null, fee_type: feeType, amount_minor: amount.toString(),
          source: input.fee_type ? 'custom' : 'policy' } });
      return (await lateFees(db, clientId, feeId))[0];
    });
  }

  @RequirePermission('billing.write')
  @Post('late-fees/:feeId/pay')
  payFee(@Param('feeId') rawId: string, @CurrentUser() user: AuthUser) {
    const feeId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [fee] } = await db.query<{ client_id: string; amount_minor: string }>(`UPDATE billing.ar_late_fee
        SET status='paid' WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='assessed' RETURNING client_id,amount_minor`,
      [...scope, feeId]);
      if (!fee) {
        found((await db.query('SELECT 1 FROM billing.ar_late_fee WHERE (tenant_id,location_id,id)=($1,$2,$3)', [...scope, feeId])).rows[0],
          'Late fee');
        throw new BadRequestException('Only assessed fees can be marked paid.');
      }
      await audit(db, user.id, 'ar.late_fee_paid', feeId, { subjectType: 'ar_late_fee', metadata: fee });
      return (await lateFees(db, fee.client_id, feeId))[0];
    });
  }

  @RequirePermission('billing.write')
  @Post('late-fees/:feeId/waive')
  waiveFee(@Param('feeId') rawId: string, @Body() raw: unknown, @CurrentUser() user: AuthUser) {
    const feeId = parse(id, rawId);
    const { reason } = parse(feeWaiver, raw);
    return transaction(async db => {
      const { rows: [fee] } = await db.query<{ client_id: string }>(`UPDATE billing.ar_late_fee
        SET status='waived',waived_by=$4,waived_at=now(),waiver_reason=$5
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='assessed' RETURNING client_id`, [...scope, feeId, user.id, reason]);
      if (!fee) {
        found((await db.query('SELECT 1 FROM billing.ar_late_fee WHERE (tenant_id,location_id,id)=($1,$2,$3)', [...scope, feeId])).rows[0],
          'Late fee');
        throw new BadRequestException('Only assessed fees can be waived.');
      }
      await audit(db, user.id, 'ar.late_fee_waived', feeId, { subjectType: 'ar_late_fee', reason, metadata: { client_id: fee.client_id } });
      return (await lateFees(db, fee.client_id, feeId))[0];
    });
  }

  @RequirePermission('billing.read')
  @Get('clients/:clientId/collections')
  collections(@Param('clientId') rawId: string) {
    const clientId = parse(id, rawId);
    return transaction(async db => {
      await clientDetails(db, clientId, true);
      return (await db.query(`
        SELECT l.id,l.actor_id,s.name AS actor_name,l.channel,l.outcome,l.note,l.next_follow_up_on::text,l.recorded_at
        FROM billing.collections_log l JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(l.tenant_id,l.location_id,l.actor_id)
        WHERE (l.tenant_id,l.location_id,l.client_id)=($1,$2,$3) ORDER BY l.recorded_at DESC,l.id DESC`, [...scope, clientId])).rows;
    });
  }

  @RequirePermission('billing.write')
  @Post('clients/:clientId/collections')
  addFollowUp(@Param('clientId') rawId: string, @Body() body: unknown, @CurrentUser() user: AuthUser) {
    const clientId = parse(id, rawId);
    const input = parse(followUpInput, body);
    return transaction(async db => {
      await clientDetails(db, clientId, true);
      const { rows: [entry] } = await db.query(`
        INSERT INTO billing.collections_log (tenant_id,location_id,client_id,actor_id,channel,outcome,note,next_follow_up_on)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        RETURNING id,actor_id,channel,outcome,note,next_follow_up_on::text,recorded_at`,
      [...scope, clientId, user.id, input.channel, input.outcome, input.note, input.next_follow_up_on ?? null]);
      await audit(db, user.id, 'ar.follow_up_logged', clientId, { subjectType: 'client', metadata: { entry_id: entry.id } });
      return { ...entry, actor_name: user.name };
    });
  }

  @RequirePermission('billing.write')
  @Patch('clients/:clientId/collections-flag')
  setFlag(@Param('clientId') rawId: string, @Body() body: unknown, @CurrentUser() user: AuthUser) {
    const clientId = parse(id, rawId);
    const { collections_flag } = parse(flagInput, body);
    return transaction(async db => {
      await clientDetails(db, clientId, true);
      const result = collections_flag ? await db.query(`
        INSERT INTO billing.collections_flag (tenant_id,location_id,client_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [...scope, clientId])
        : await db.query('DELETE FROM billing.collections_flag WHERE (tenant_id,location_id,client_id)=($1,$2,$3)', [...scope, clientId]);
      if (result.rowCount) await audit(db, user.id, 'ar.collections_flag_updated', clientId, {
        subjectType: 'client', metadata: { collections_flag },
      });
      return { collections_flag };
    });
  }
}
