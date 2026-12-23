import { Body, ConflictException, Controller, ForbiddenException, Get, Header, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequireAnyPermission, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { audit, scope, tenant, transaction } from './db.js';
import { clinicToday, deceasedReason, exportPostcards, processRecalls, stageSql } from './recall-delivery.js';
import { reminderProviders } from './reminder-providers.js';
import { date, found, id, parse, required, text } from './validation.js';

export const recallPostcardRoute = 'recalls/postcards.csv';

const statuses = ['open', 'completed', 'dismissed', 'suppressed'] as const;
const guards = ['clinical.read', 'reminders.manage'] as const;
const writers = ['clinical.write', 'reminders.manage'] as const;
const days = z.number().int().min(0).max(365);
const ruleInput = z.object({
  catalog_item_id: id, name: required(160), interval_months: z.number().int().min(1).max(120),
  email: z.boolean().default(true), sms: z.boolean().default(true), postcard: z.boolean().default(false),
  first_notice_days: days.default(28), second_notice_days: days.default(7), overdue_notice_days: days.min(1).default(7),
  template: required(1500), active: z.boolean().default(true),
}).refine(rule => rule.first_notice_days > rule.second_notice_days, 'First notice must be earlier than second notice.')
  .refine(rule => rule.email || rule.sms || rule.postcard, 'Choose at least one delivery channel.');
type RuleInput = z.infer<typeof ruleInput>;

export async function getRecallPatient(db: PoolClient, patientId: string, lock = false) {
  return found((await db.query<{ deceased: boolean }>(
    'SELECT deceased FROM registry.patient WHERE tenant_id=$1 AND id=$2' + (lock ? ' FOR UPDATE' : ''),
    [tenant, patientId])).rows[0], 'Patient');
}

export async function suppressPatientRecalls(db: PoolClient, patientId: string) {
  await db.query("UPDATE scheduling.patient_recall SET status='suppressed',status_reason=$3,resolved_at=now()"
    + " WHERE tenant_id=$1 AND patient_id=$2 AND status='open'", [tenant, patientId, deceasedReason]);
  await db.query(`UPDATE scheduling.recall_delivery d SET status='suppressed',detail=$3
    FROM scheduling.patient_recall r WHERE (r.tenant_id,r.location_id,r.id)=(d.tenant_id,d.location_id,d.recall_id)
      AND r.tenant_id=$1 AND r.patient_id=$2 AND d.status='queued'`, [tenant, patientId, deceasedReason]);
}

export async function activeRecallRule(db: PoolClient, itemId: string | null | undefined, performedOn: string) {
  if (!itemId) return undefined;
  return (await db.query<{ id: string; name: string; due_on: string }>(`
    SELECT id,name,($4::date + make_interval(months=>interval_months))::date::text AS due_on
    FROM scheduling.recall_rule WHERE tenant_id=$1 AND location_id=$2 AND catalog_item_id=$3 AND active`,
  [...scope, itemId, performedOn])).rows[0];
}

interface NewRecall {
  patientId: string; deceased: boolean; actor: string; title: string; dueOn: string;
  ruleId?: string; itemId?: string | null; vaccinationId?: string; administeredOn?: string; vaccineName?: string; antigen?: string;
}
export async function createRecall(db: PoolClient, r: NewRecall) {
  if (r.ruleId || r.itemId || r.vaccinationId) {
    const matches = await db.query<{ id: string; due_on: string; administered_on: string | null }>(`
      SELECT p.id,p.due_on::text,v.administered_on::text
      FROM scheduling.patient_recall p
      LEFT JOIN clinical.vaccination v
        ON (v.tenant_id,v.location_id,v.id)=(p.tenant_id,p.location_id,p.vaccination_id)
      WHERE (p.tenant_id,p.location_id,p.patient_id)=($1,$2,$3) AND p.status='open'
        AND (p.catalog_item_id=$4 OR ($4::uuid IS NULL AND p.rule_id=$5)
          OR (($4::uuid IS NULL OR p.catalog_item_id IS NULL) AND lower(v.vaccine_name)=lower($6))
          OR lower(NULLIF(v.antigen,''))=lower($7))
      FOR UPDATE OF p`,
    [...scope, r.patientId, r.itemId ?? null, r.ruleId ?? null, r.vaccineName ?? null, r.antigen ?? null]);
    if (matches.rows.some(row => r.administeredOn && row.administered_on
      ? row.administered_on > r.administeredOn
      : row.due_on > r.dueOn)) return;
    if (matches.rows.length) {
      const replaced = await db.query<{ id: string }>(`
        UPDATE scheduling.patient_recall SET status='completed',status_reason='Superseded by newer care',resolved_at=now()
        WHERE (tenant_id,location_id)=($1,$2) AND id=ANY($3::uuid[]) RETURNING id`,
      [...scope, matches.rows.map(row => row.id)]);
      for (const row of replaced.rows) await audit(db, r.actor, 'recall.completed', row.id, { reason: 'Superseded by newer care' });
    }
  }
  const { rows: [row] } = await db.query(`
    INSERT INTO scheduling.patient_recall
      (tenant_id,location_id,patient_id,rule_id,catalog_item_id,vaccination_id,title,due_on,status,status_reason,created_by,resolved_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $9='suppressed' THEN now() END)
    RETURNING id,patient_id,rule_id,catalog_item_id,vaccination_id,title,due_on::text,status,status_reason`,
  [...scope, r.patientId, r.ruleId ?? null, r.itemId ?? null, r.vaccinationId ?? null, r.title, r.dueOn,
    r.deceased ? 'suppressed' : 'open', r.deceased ? deceasedReason : '', r.actor]);
  await audit(db, r.actor, 'recall.created', row.id, { metadata: { patient_id: r.patientId, source: r.vaccinationId ? 'vaccination' : r.ruleId ? 'invoice' : 'manual' } });
  return row;
}

export async function createInvoiceRecalls(db: PoolClient, actor: string, visit: { patient_id: string; visit_date: string },
  appointmentId: string, itemIds: string[]) {
  if (!itemIds.length) return;
  const patient = await getRecallPatient(db, visit.patient_id, true);
  for (const itemId of new Set(itemIds)) {
    const rule = await activeRecallRule(db, itemId, visit.visit_date);
    if (!rule) continue;
    const recorded = await db.query(`
      SELECT 1 FROM clinical.vaccination v
      JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(v.tenant_id,v.location_id,$5)
      LEFT JOIN scheduling.patient_recall p
        ON (p.tenant_id,p.location_id,p.vaccination_id)=(v.tenant_id,v.location_id,v.id) AND p.status='open'
      WHERE (v.tenant_id,v.location_id,v.patient_id)=($1,$2,$3) AND v.due_on IS NOT NULL
        AND (v.appointment_id=$4 OR v.administered_on=$6::date)
        AND (v.catalog_item_id=i.id OR (v.catalog_item_id IS NULL AND p.id IS NOT NULL
          AND lower(v.vaccine_name) IN (lower(i.description),lower(i.code))))
      LIMIT 1`,
    [...scope, visit.patient_id, appointmentId, itemId, visit.visit_date]);
    if (recorded.rowCount) continue;
    await createRecall(db, { patientId: visit.patient_id, deceased: patient.deceased, actor, title: rule.name,
      dueOn: rule.due_on, ruleId: rule.id, itemId });
  }
}

export async function listRecalls(db: PoolClient, filters: { status?: typeof statuses[number]; patient_id?: string; due_within_days?: number }) {
  return (await db.query(`
    SELECT r.id,r.patient_id,r.rule_id,r.catalog_item_id,r.vaccination_id,r.title,r.due_on::text,
      r.status,r.status_reason,r.resolved_at,rule.name AS rule_name,p.name AS patient,p.species,c.name AS client,
      c.phone,c.email,${stageSql(clinicToday)} AS stage,
      COALESCE((SELECT json_agg(d ORDER BY d.attempted_at,d.id) FROM
        (SELECT id,stage,channel,status,recipient,detail,attempted_at FROM scheduling.recall_delivery d
          WHERE (d.tenant_id,d.location_id,d.recall_id)=(r.tenant_id,r.location_id,r.id)) d),'[]') AS deliveries
    FROM scheduling.patient_recall r
    JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
    JOIN identity.location l ON (l.tenant_id,l.id)=(r.tenant_id,r.location_id)
    LEFT JOIN scheduling.recall_rule rule ON (rule.tenant_id,rule.location_id,rule.id)=(r.tenant_id,r.location_id,r.rule_id)
    WHERE (r.tenant_id,r.location_id)=($1,$2) AND ($3::text IS NULL OR r.status=$3)
      AND ($4::uuid IS NULL OR r.patient_id=$4) AND ($5::integer IS NULL OR r.due_on<=${clinicToday}+$5)
    ORDER BY r.due_on,r.title,r.id`, [...scope, filters.status ?? null, filters.patient_id ?? null, filters.due_within_days ?? null])).rows;
}

async function listRules(db: PoolClient) {
  return (await db.query(`
    SELECT rule.*,i.code AS catalog_code,i.description AS catalog_name FROM scheduling.recall_rule rule
    JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(rule.tenant_id,rule.location_id,rule.catalog_item_id)
    WHERE (rule.tenant_id,rule.location_id)=($1,$2) ORDER BY rule.name,rule.id`, scope)).rows;
}

async function saveRule(db: PoolClient, user: AuthUser, input: RuleInput, ruleId?: string) {
  found((await db.query('SELECT id FROM billing.catalog_item WHERE (tenant_id,location_id,id)=($1,$2,$3)',
    [...scope, input.catalog_item_id])).rows[0], 'Catalog item');
  const args = [...scope, input.catalog_item_id, input.name, input.interval_months, input.email, input.sms, input.postcard,
    input.first_notice_days, input.second_notice_days, input.overdue_notice_days, input.template, input.active];
  const { rows: [row] } = await (ruleId ? db.query(`
    UPDATE scheduling.recall_rule SET catalog_item_id=$3,name=$4,interval_months=$5,email=$6,sms=$7,postcard=$8,
      first_notice_days=$9,second_notice_days=$10,overdue_notice_days=$11,template=$12,active=$13
    WHERE (tenant_id,location_id,id)=($1,$2,$14) RETURNING *`, [...args, ruleId]) : db.query(`
    INSERT INTO scheduling.recall_rule (tenant_id,location_id,catalog_item_id,name,interval_months,email,sms,postcard,
      first_notice_days,second_notice_days,overdue_notice_days,template,active)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`, args))
    .catch((error: { code?: string }) => {
      if (error.code === '23505') throw new ConflictException('A recall rule already exists for this catalog item.');
      throw error;
    });
  found(row, 'Recall rule');
  await audit(db, user.id, ruleId ? 'recall_rule.updated' : 'recall_rule.created', row.id);
  return row;
}

@Controller('recall-rules')
export class RecallRulesController {
  @RequireAnyPermission(...guards)
  @Get()
  list() { return transaction(listRules); }

  @RequireAnyPermission(...guards)
  @Get('catalog-items')
  catalogItems() {
    return transaction(async db => (await db.query(
      'SELECT id,code,description,active,track_stock FROM billing.catalog_item WHERE (tenant_id,location_id)=($1,$2) ORDER BY code', scope)).rows);
  }

  @RequirePermission('reminders.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(ruleInput, raw);
    return transaction(db => saveRule(db, user, input));
  }

  @RequirePermission('reminders.manage')
  @Put(':ruleId')
  update(@CurrentUser() user: AuthUser, @Param('ruleId') rawId: string, @Body() raw: unknown) {
    const ruleId = parse(id, rawId);
    const input = parse(ruleInput, raw);
    return transaction(db => saveRule(db, user, input, ruleId));
  }
}

@Controller()
export class RecallsController {
  @RequireAnyPermission(...guards)
  @Get('recalls')
  list(@Query() raw: unknown) {
    const filters = parse(z.object({
      patient_id: id.optional(), status: z.enum(statuses).optional(),
      due_within_days: z.coerce.number().int().min(0).max(3650).optional(),
    }), raw);
    return transaction(db => listRecalls(db, filters));
  }

  @RequireAnyPermission(...writers)
  @Post('patients/:patientId/recalls')
  create(@CurrentUser() user: AuthUser, @Param('patientId') rawId: string, @Body() raw: unknown) {
    const patientId = parse(id, rawId);
    const input = parse(z.object({ title: required(160), due_on: date }), raw);
    return transaction(async db => {
      const { deceased } = await getRecallPatient(db, patientId, true);
      return createRecall(db, { patientId, deceased, actor: user.id, title: input.title, dueOn: input.due_on });
    });
  }

  @RequireAnyPermission(...writers)
  @Patch('recalls/:recallId')
  resolve(@CurrentUser() user: AuthUser, @Param('recallId') rawId: string, @Body() raw: unknown) {
    const recallId = parse(id, rawId);
    const input = parse(z.object({ status: z.enum(['completed', 'dismissed']), status_reason: text(500).default('') }), raw);
    return transaction(async db => {
      const row = found((await db.query('SELECT status FROM scheduling.patient_recall WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE',
        [...scope, recallId])).rows[0], 'Recall');
      if (row.status !== 'open') throw new ConflictException('Only open recalls can be completed or dismissed.');
      const { rows: [updated] } = await db.query(`
        UPDATE scheduling.patient_recall SET status=$4,status_reason=$5,resolved_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id,status,status_reason,resolved_at`,
      [...scope, recallId, input.status, input.status_reason]);
      await audit(db, user.id, 'recall.' + input.status, recallId, { reason: input.status_reason });
      return updated;
    });
  }

  @RequirePermission('reminders.manage')
  @Post('recalls/process')
  process(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    return processRecalls(reminderProviders(process.env), parse(z.object({ as_of: date.optional() }), raw).as_of, user.id);
  }

  @RequirePermission('reminders.manage')
  @Get(recallPostcardRoute)
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="postcards.csv"')
  postcards(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest, @Query('as_of') raw?: string) {
    const site = req.get('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') throw new ForbiddenException('Export postcards from the clinic workspace.');
    return req.method === 'HEAD' ? '' : exportPostcards(parse(date.optional(), raw), user.id);
  }
}
