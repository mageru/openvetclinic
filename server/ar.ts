import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Query, Res, ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { agingBuckets, agingLabels, collectionsChannels, type OpenInvoice, type ReceivableClient, type Receivables } from '../shared/ar.js';
import { CurrentUser, RequireAnyPermission, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { availableCredit } from './payments.js';
import { clinicalPdf } from './pdf.js';
import { statementEmailProvider } from './reminder-providers.js';
import { majorUnits } from './reporting.js';
import { date, found, id, noRawCardData, parse, required } from './validation.js';

const agingQuery = z.object({ bucket: z.enum(agingBuckets).optional(), collections_only: z.enum(['true', 'false']).optional() });
const followUpInput = z.object({
  channel: z.enum(collectionsChannels), outcome: noRawCardData(required(120)), note: noRawCardData(required(2000)),
  next_follow_up_on: date.refine(value => value >= '0001-01-01', 'Enter a valid follow-up date.').nullish(),
}).strict();
const flagInput = z.object({ collections_flag: z.boolean() }).strict();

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

async function buildStatement(clientId: string) {
  const { clinic, client, invoices, available, aging } = await transaction(async db => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const clinic = await clinicDetails(db);
    const client = await clientDetails(db, clientId);
    const invoices = await openInvoices(db, clinic, clientId);
    const { available } = await availableCredit(db, clientId);
    return { clinic, client, invoices, available, aging: balances(invoices) };
  });
  const net = BigInt(aging.total_due_minor) - BigInt(available);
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
    '', 'Open balance: ' + money(aging.total_due_minor), 'Available account credit: ' + money(available),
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
          SELECT client_id FROM billing.collections_flag WHERE (tenant_id,location_id)=($1,$2)
        )
        SELECT c.id,c.name,c.email,c.phone,f.client_id IS NOT NULL AS collections_flag,
          s.as_of_date AS last_statement_on,l.next_follow_up_on,(d.amount+n.amount+r.amount-p.amount)::text AS available_credit_minor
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
