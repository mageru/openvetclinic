import { Body, ConflictException, Controller, ForbiddenException, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { convertedBundles, estimateLines, variance } from '../shared/billing.js';
import { examStatuses, examSystems, hasExamExceptions, vitalsFields, type NoteAddendum, type SoapText, type VitalKey } from '../shared/clinical.js';
import { parseWeight, weightError } from '../shared/weight.js';
import { checkoutParts, wellnessAmount, wellnessRedemptions } from '../shared/wellness.js';
import { auditPermissionDenied, CurrentUser, RequireAnyPermission, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { hasPendingAiDraft } from './ai-scribe.js';
import { charges, currentEstimate } from './billing.js';
import { audit, scope, transaction } from './db.js';
import { validateLineProvider } from './dental-anesthesia.js';
import { listIntakeForms } from './intake-forms.js';
import { chargeReconciliation, missedCharges } from './missed-charges.js';
import { listClinicalOrders } from './order-records.js';
import { availableCredit, clientAccountSettings, paymentList, recordPayments } from './payments.js';
import { createInvoiceRecalls } from './recalls.js';
import { recordTransition } from './scheduling.js';
import { emitWebhookEvent } from './webhooks.js';
import { found, id, noRawCardData, parse, required, text, version } from './validation.js';
import { wellnessForCheckout } from './wellness.js';

const fields = 'version, subjective, objective, assessment, plan, weight_kg, vitals, exam, author_id, signer_name, signed_at, updated_at, draft_write_id';
const soapText = z.object({ subjective: text(12000), objective: text(12000), assessment: text(12000), plan: text(12000) });
const exam = z.record(z.enum(Object.keys(examSystems) as (keyof typeof examSystems)[]), z.enum(examStatuses));
const addendum = z.object({ id: id.optional(), body: required(12000), expected_author_id: id.optional() });
const addendumFields = 'id, author_id, author_name, body, signed_at';
function vital(key: VitalKey) {
  const { min, max, step } = vitalsFields[key];
  return z.number().min(min).max(max).multipleOf(step).optional();
}
const note = soapText.extend({
  version, exam: exam.optional(), draft_write_id: id.optional(), expected_author_id: id.optional(),
  vitals: z.strictObject({
    temperature_c: vital('temperature_c'), heart_rate: vital('heart_rate'), respiratory_rate: vital('respiratory_rate'),
    mucous_membranes: text(100).optional(), crt_seconds: vital('crt_seconds'), pain_score: vital('pain_score'),
    body_condition_score: vital('body_condition_score'),
  }).optional(),
  weight_kg: z.union([z.string(), z.number()]).transform((value, ctx) => {
    const weight = parseWeight(value);
    if (weight !== null) return weight;
    ctx.addIssue({ code: 'custom', message: weightError });
    return z.NEVER;
  }).nullable(), sign: z.boolean().default(false),
}).refine(n => !n.sign || [n.subjective, n.objective, n.assessment, n.plan].some(Boolean) || hasExamExceptions(n.exam),
  { message: 'Enter clinical notes or record an exam exception before signing.' });

function requireExpectedAuthor(user: AuthUser, expected?: string) {
  if (expected && expected !== user.id) {
    throw new ForbiddenException('The signed-in account changed. Sign back in as the original author to continue.');
  }
}

const checkout = z.object({
  version, method: z.enum(['cash', 'check', 'external_card']).optional(), acknowledge_unsigned: z.boolean().default(false),
  payments: paymentList.optional(),
  expected_total_minor: z.number().int().nonnegative().optional(),
  charge_ids: z.array(id).default([]),
  estimate_version: version.nullable().default(null),
  acknowledge_variance: z.boolean().default(false),
  acknowledge_missed_charges: z.boolean().default(false),
  wellness: z.object({ enrollment_id: id, redemptions: z.array(z.object({
    charge_id: id, component: z.int().nonnegative(), quantity: z.int().positive(),
  })).min(1) }).optional(),
  lines: z.array(z.object({
    description: required(160), quantity: z.number().int().min(1).max(999),
    unit_price_minor: z.number().int().min(0).max(10000000),
    override_reason: noRawCardData(required(160)), provider_id: id.nullish(),
  })).max(50).default([]),
}).refine(value => !value.method || !value.payments, { message: 'Use either a payment method or split payments, not both.' });

export async function findVisit(db: PoolClient, appointmentId: string, lock = false) {
  return found((await db.query<{ id: string; client_id: string; patient_id: string; type_id: string; type_name: string; visit_date: string; status: string; version: number; currency: string; today: string; provider_id: string | null }>(`
    SELECT v.id, a.client_id, a.patient_id, a.type_id, t.name AS type_name, a.status, a.version, l.currency,a.provider_id,
      (a.starts_at AT TIME ZONE l.time_zone)::date::text AS visit_date,
      (now() AT TIME ZONE l.time_zone)::date::text AS today FROM clinical.visit v
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    JOIN scheduling.appointment_type t ON (a.tenant_id,a.type_id)=(t.tenant_id,t.id)
    JOIN identity.location l ON (l.tenant_id,l.id)=(v.tenant_id,v.location_id)
    WHERE v.tenant_id=$1 AND v.location_id=$2 AND v.appointment_id=$3` + (lock ? ' FOR UPDATE OF a' : ''),
    [...scope, appointmentId])).rows[0], 'Visit (check in the patient first)');
}

async function receipt(db: PoolClient, visitId: string) {
  return (await db.query(`
    SELECT i.id AS invoice_id,i.client_id,i.tax_exempt,i.invoice_number,i.currency,i.total_minor,i.posted_at,
      i.balance_due_minor,i.voided_at,i.void_reason,i.paid_minor,i.refunded_minor,i.credit_minor,
      first_payment.method,first_payment.amount_minor,first_payment.recorded_at,
      COALESCE((SELECT json_agg(x ORDER BY x.recorded_at,x.id) FROM
        (SELECT id,method,amount_minor::text,payer_name,processor_ref,recorded_at,recorded_by
          FROM billing.payment WHERE tenant_id=i.tenant_id AND location_id=i.location_id AND invoice_id=i.id) x),'[]') AS payments,
      COALESCE((SELECT json_agg(x ORDER BY x.recorded_at,x.id) FROM
        (SELECT id,payment_id,method,amount_minor::text,tax_minor::text,reason,processor_ref,recorded_at,recorded_by
          FROM billing.refund WHERE tenant_id=i.tenant_id AND location_id=i.location_id AND invoice_id=i.id) x),'[]') AS refunds,
      COALESCE((SELECT json_agg(x ORDER BY x.recorded_at,x.id) FROM
        (SELECT id,amount_minor::text,credit_minor::text,tax_minor::text,reason,recorded_at,recorded_by
          FROM billing.credit_note WHERE tenant_id=i.tenant_id AND location_id=i.location_id AND invoice_id=i.id) x),'[]') AS credit_notes,
      (SELECT json_agg(x ORDER BY x.position) FROM
        (SELECT l.position,description,l.quantity,unit_price_minor::text,amount_minor::text AS total_minor,
          amount_minor::text,fee_minor::text,discount_minor::text,tax_minor::text,price_snapshot,override_reason,l.provider_id,s.name AS provider_name,
          r.quantity AS wellness_quantity,r.savings_minor::text AS wellness_savings_minor
          FROM billing.invoice_line l LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(l.tenant_id,l.location_id,l.provider_id)
          LEFT JOIN billing.wellness_redemption r ON (r.tenant_id,r.location_id,r.invoice_id,r.position)=(l.tenant_id,l.location_id,l.invoice_id,l.position)
          WHERE (l.tenant_id,l.location_id,l.invoice_id)=(i.tenant_id,i.location_id,i.id)) x) AS lines
    FROM billing.invoice_account i LEFT JOIN LATERAL (
      SELECT method,amount_minor,recorded_at FROM billing.payment WHERE (tenant_id,location_id,invoice_id)=(i.tenant_id,i.location_id,i.id)
      ORDER BY recorded_at,id LIMIT 1
    ) first_payment ON true
    WHERE i.tenant_id=$1 AND i.location_id=$2 AND i.visit_id=$3`, [...scope, visitId])).rows[0] ?? null;
}

async function signedNote(db: PoolClient, visitId: string) {
  const { rowCount } = await db.query(`SELECT FROM clinical.note
    WHERE tenant_id=$1 AND location_id=$2 AND visit_id=$3 AND signed_at IS NOT NULL`, [...scope, visitId]);
  return Boolean(rowCount);
}

@Controller('appointments/:appointmentId')
export class VisitsController {
  @RequirePermission('clinical.read')
  @Get('visit')
  getVisit(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async (db) => {
      const visit = await findVisit(db, appointmentId);
      const { rows: [current] } = await db.query(`SELECT ${fields} FROM clinical.note
        WHERE tenant_id=$1 AND location_id=$2 AND visit_id=$3`, [...scope, visit.id]);
      const addenda = current?.signed_at ? (await db.query<NoteAddendum>(`SELECT ${addendumFields} FROM clinical.note_addendum
        WHERE (tenant_id,location_id,visit_id)=($1,$2,$3) ORDER BY signed_at,id`, [...scope, visit.id])).rows : [];
      await audit(db, user.id, 'clinical.read', appointmentId, { subjectType: 'appointment' });
      const previousWeight = (await db.query(`SELECT n.weight_kg,
          (COALESCE(n.weight_recorded_at,prior_slot.starts_at) AT TIME ZONE l.time_zone)::date::text AS date
        FROM clinical.visit current_visit
        JOIN clinical.visit prior ON (prior.tenant_id,prior.location_id,prior.patient_id)=
          (current_visit.tenant_id,current_visit.location_id,current_visit.patient_id) AND prior.id<>current_visit.id
        JOIN scheduling.appointment prior_slot ON (prior_slot.tenant_id,prior_slot.location_id,prior_slot.id)=
          (prior.tenant_id,prior.location_id,prior.appointment_id)
        JOIN clinical.note n ON (n.tenant_id,n.location_id,n.visit_id)=(prior.tenant_id,prior.location_id,prior.id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(prior.tenant_id,prior.location_id)
        WHERE current_visit.tenant_id=$1 AND current_visit.location_id=$2 AND current_visit.id=$3 AND n.weight_kg IS NOT NULL
        ORDER BY COALESCE(n.weight_recorded_at,prior_slot.starts_at) DESC,prior_slot.id DESC LIMIT 1`, [...scope, visit.id])).rows[0] ?? null;
      const intake_forms = await listIntakeForms(db, { appointmentId }, true);
      return { note: current ?? null, ...(intake_forms.length && { intake_forms }),
        ...(addenda.length && { addenda }), ...(previousWeight && { previous_weight: previousWeight }) };
    });
  }

  @RequirePermission('clinical.read')
  @Get('visit/template')
  getTemplate(@Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      const visit = await findVisit(db, appointmentId);
      const { rows: [customTemplate] } = await db.query<SoapText>(`SELECT subjective,objective,assessment,plan
        FROM clinical.soap_template WHERE (tenant_id,location_id,type_id)=($1,$2,$3)`, [...scope, visit.type_id]);
      return customTemplate ?? {
        subjective: visit.type_name + '\nHistory: ',
        objective: 'Exam findings: ',
        assessment: 'Clinical impression: ',
        plan: 'Treatment and follow-up: ',
      };
    });
  }

  @RequirePermission('clinical.write')
  @Put('visit/note')
  async saveNote(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown, @Req() req: AuthedRequest) {
    const appointmentId = parse(id, rawId);
    const n = parse(note, raw);
    requireExpectedAuthor(user, n.expected_author_id);
    if (n.sign && !user.permissions.includes('clinical.sign')) {
      await auditPermissionDenied(user, 'clinical.sign', req.method, req.path);
      throw new ForbiddenException('You do not have permission to sign and lock SOAP notes.');
    }
    return transaction(async (db) => {
      const visit = await findVisit(db, appointmentId, true);
      if (n.sign && await hasPendingAiDraft(db, visit.id)) {
        throw new ConflictException('Review and accept or discard the pending AI SOAP draft before signing this note.');
      }
      const values = [...scope, visit.id, n.subjective, n.objective, n.assessment, n.plan, n.weight_kg,
        user.id, n.sign, n.vitals, n.exam, user.name, n.draft_write_id];
      const { rows: [updated] } = n.version === 0
        ? await db.query(`INSERT INTO clinical.note (tenant_id,location_id,visit_id,subjective,objective,assessment,plan,
            weight_kg,author_id,signed_at,vitals,weight_recorded_at,exam,signer_name,draft_write_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8::numeric,$9,CASE WHEN $10 THEN now() END,COALESCE($11::jsonb,'{}'),
            CASE WHEN $8 IS NOT NULL THEN now() END,$12,CASE WHEN $10 THEN $13::text END,$14)
          ON CONFLICT DO NOTHING RETURNING ${fields}`, values)
        : await db.query(`UPDATE clinical.note SET subjective=$4,objective=$5,assessment=$6,plan=$7,weight_kg=$8,
          weight_recorded_at=CASE WHEN $8::numeric IS NULL THEN NULL WHEN $8 IS DISTINCT FROM weight_kg THEN now() ELSE weight_recorded_at END,
          author_id=$9,signed_at=CASE WHEN $10 THEN now() END,vitals=COALESCE($11,vitals),exam=COALESCE($12,exam),
          signer_name=CASE WHEN $10 THEN $13::text END,draft_write_id=$14,updated_at=now(),version=version+1
          WHERE tenant_id=$1 AND location_id=$2 AND visit_id=$3 AND signed_at IS NULL AND version=$15 RETURNING ${fields}`,
          [...values, n.version]);
      if (!updated) {
        if (n.draft_write_id) {
          const { rows: [replayed] } = await db.query(`SELECT ${fields} FROM clinical.note
            WHERE (tenant_id,location_id,visit_id,author_id,draft_write_id)=($1,$2,$3,$4,$5) AND (signed_at IS NOT NULL)=$6`,
          [...scope, visit.id, user.id, n.draft_write_id, n.sign]);
          if (replayed) return replayed;
        }
        throw new ConflictException('This note has changed or is signed. Keep your text and reopen the current note before trying again.');
      }
      await audit(db, user.id, n.sign ? 'note.signed' : 'note.saved', visit.id, { subjectType: 'visit' });
      return updated;
    });
  }

  @RequirePermission('clinical.templates.manage')
  @Put('visit/template')
  saveTemplate(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const template = parse(soapText.refine(t => Object.values(t).some(Boolean), 'Enter at least one SOAP section.'), raw);
    return transaction(async db => {
      const visit = await findVisit(db, appointmentId, true);
      await db.query(`INSERT INTO clinical.soap_template (tenant_id,location_id,type_id,subjective,objective,assessment,plan)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (tenant_id,location_id,type_id) DO UPDATE SET
          subjective=excluded.subjective,objective=excluded.objective,assessment=excluded.assessment,plan=excluded.plan`,
      [...scope, visit.type_id, template.subjective, template.objective, template.assessment, template.plan]);
      await audit(db, user.id, 'soap_template.saved', appointmentId, { subjectType: 'appointment', metadata: { type_id: visit.type_id } });
      return template;
    });
  }

  @RequirePermission('clinical.write', 'clinical.sign')
  @Post('visit/addenda')
  appendAddendum(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const correction = parse(addendum, raw);
    requireExpectedAuthor(user, correction.expected_author_id);
    return transaction(async db => {
      const visit = await findVisit(db, appointmentId, true);
      if (!await signedNote(db, visit.id)) throw new ConflictException('Sign the SOAP note before adding an addendum.');
      const { rows: [entry] } = await db.query<NoteAddendum>(`INSERT INTO clinical.note_addendum
        (tenant_id,location_id,visit_id,id,author_id,author_name,body)
        VALUES ($1,$2,$3,COALESCE($4,gen_random_uuid()),$5,$6,$7)
        ON CONFLICT DO NOTHING RETURNING ${addendumFields}`,
      [...scope, visit.id, correction.id, user.id, user.name, correction.body]);
      if (!entry) {
        const { rows: [replayed] } = await db.query<NoteAddendum>(`SELECT ${addendumFields} FROM clinical.note_addendum
          WHERE (tenant_id,location_id,visit_id,id,author_id,body)=($1,$2,$3,$4,$5,$6)`,
        [...scope, visit.id, correction.id, user.id, correction.body]);
        if (replayed) return replayed;
        throw new ConflictException('That addendum identifier has already been used.');
      }
      await audit(db, user.id, 'note.addendum_signed', entry.id, { subjectType: 'note_addendum', metadata: { visit_id: visit.id } });
      return entry;
    });
  }

  @RequireAnyPermission('billing.read', 'billing.write')
  @Get('checkout')
  getCheckout(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Query('include') include?: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async (db) => {
      const visit = await findVisit(db, appointmentId);
      const currentReceipt = await receipt(db, visit.id);
      const needsEstimateVersion = !currentReceipt && user.permissions.includes('billing.write') &&
        !user.permissions.includes('estimate.read');
      const reconciliation = await chargeReconciliation(db, appointmentId, user.permissions.includes('clinical.read'));
      const result = { receipt: currentReceipt, note_signed: await signedNote(db, visit.id),
        ...reconciliation, missed_charges: currentReceipt ? [] : reconciliation.missed_charges,
        ...(needsEstimateVersion ? { estimate_version: (await currentEstimate(db, appointmentId, visit.today))?.version ?? null } : {}) };
      if (include !== 'account') return result;
      const settings = await clientAccountSettings(db, visit.client_id);
      return { ...result,
        wellness: !currentReceipt && user.permissions.includes('billing.write')
          ? await wellnessForCheckout(db, visit.patient_id, visit.client_id, visit.visit_date) : null,
        tax_exempt: settings.tax_exempt, available_credit_minor: (await availableCredit(db, visit.client_id)).available };
    });
  }

  @RequirePermission('billing.write')
  @Post('checkout')
  async pay(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown, @Req() req: AuthedRequest) {
    const appointmentId = parse(id, rawId);
    const input = parse(checkout, raw);
    if (input.lines.length && !user.permissions.includes('billing.override')) {
      await auditPermissionDenied(user, 'billing.override', req.method, req.path);
      throw new ForbiddenException('Custom charges require billing override permission.');
    }
    return transaction(async (db) => {
      const visit = await findVisit(db, appointmentId, true);
      if (visit.status !== 'ready_for_checkout' || visit.version !== input.version) {
        throw new ConflictException('The appointment changed or is not ready for checkout. Open its current status before recording payment.');
      }
      if ((await listClinicalOrders(db, appointmentId, { pending: true })).length) {
        throw new ConflictException('Complete or cancel pending clinical orders before checkout.');
      }
      const inpatient = await db.query(`SELECT 1 FROM inpatient.admission WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3)
        AND status='admitted'`, [...scope, appointmentId]);
      if (inpatient.rowCount) throw new ConflictException('Discharge the inpatient before posting the final invoice.');
      if (!input.acknowledge_unsigned && !await signedNote(db, visit.id)) {
        throw new ConflictException('The SOAP note is unsigned. Confirm checkout without a signed note or return to Visit notes.');
      }
      const missing = await missedCharges(db, appointmentId);
      if (missing.length && !input.acknowledge_missed_charges) {
        throw new ConflictException('Add the missed charges or acknowledge them before checkout.');
      }
      for (const provider of new Set(input.lines.map(line => line.provider_id))) await validateLineProvider(db, provider);
      const { tax_exempt } = await clientAccountSettings(db, visit.client_id, true);
      const approved = await currentEstimate(db, appointmentId, visit.today);
      const draft = await charges(db, appointmentId);
      const seen = new Set(input.charge_ids);
      if (input.estimate_version !== (approved?.version ?? null) || seen.size !== draft.length
        || draft.some(row => !seen.has(row.id))) {
        throw new ConflictException('Charges or the approved estimate changed. Review the current checkout before recording payment.');
      }
      if (draft.some(row => row.estimate_version !== null && row.estimate_version !== approved?.version)) {
        throw new ConflictException('Exclude converted lines from the superseded or expired estimate before recording payment.');
      }
      const review = approved ? variance(approved, draft, input.lines, tax_exempt) : null;
      if (review?.overage && !user.permissions.includes('estimate.read')) {
        throw new ConflictException('This payment requires estimate review. Ask a staff member with estimate access to complete checkout.');
      }
      if (review?.overage && !input.acknowledge_variance) throw new ConflictException('Review and acknowledge the estimate overage before recording payment.');
      const cover = new Map<string, number>();
      if (input.wellness) {
        const context = await wellnessForCheckout(db, visit.patient_id, visit.client_id, visit.visit_date, true);
        const expected = new Map(input.wellness.redemptions.map(row => [row.charge_id + ':' + row.component, row.quantity]));
        const current = context ? wellnessRedemptions(context, draft, tax_exempt) : [];
        if (context?.enrollment_id !== input.wellness.enrollment_id || expected.size !== input.wellness.redemptions.length
          || expected.size !== current.length || current.some(row => expected.get(row.charge_id + ':' + row.component) !== row.quantity)) {
          throw new ConflictException('Wellness benefits changed. Review the current checkout before applying them.');
        }
        for (const row of current) cover.set(row.charge_id + ':' + row.component, row.quantity);
      }
      const posted = [
        ...draft.flatMap(row => checkoutParts(row).map(part => {
          const covered = cover.get(row.id + ':' + part.component) ?? 0;
          return { ...part, id: row.id, description: part.price.description, provider_id: row.provider_id,
            unit_price_minor: part.price.unit_price_minor, override_reason: part.price.override_reason ?? null, covered,
            ...wellnessAmount(part.price, part.quantity, covered, tax_exempt) };
        })),
        ...input.lines.map(row => ({ ...row, id: null, component: 0, price: null, fee_minor: 0, discount_minor: 0, tax_minor: 0,
          total_minor: row.quantity * row.unit_price_minor, item_id: null, covered: 0, savings_minor: 0 })),
      ];
      const total = posted.reduce((sum, row) => sum + row.total_minor, 0);
      if (input.expected_total_minor !== undefined && total !== input.expected_total_minor) {
        throw new ConflictException('The invoice total changed. Review the current checkout before recording payment.');
      }
      if (!posted.length) throw new ConflictException('Add at least one invoice line before checkout.');
      if (total > 0 && !input.method && !input.payments) throw new ConflictException('Select a payment method before checkout.');
      const payments = input.payments ?? (input.method && total > 0 ? [{ method: input.method, amount_minor: total }] : []);
      const { rows: [invoice] } = await db.query(`
        INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor,estimate_version,estimate_variance,tax_exempt)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [...scope, visit.id, visit.currency, total, approved?.version ?? null, review, tax_exempt]);
      for (const [index, line] of posted.entries()) {
        await db.query(`INSERT INTO billing.invoice_line
          (tenant_id,location_id,invoice_id,position,description,quantity,unit_price_minor,charge_id,price_snapshot,
            override_reason,fee_minor,discount_minor,tax_minor,report_category,charge_component,provider_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,COALESCE($14,(
            SELECT i.category FROM billing.charge c JOIN billing.catalog_item i
              ON (i.tenant_id,i.location_id,i.id)=(c.tenant_id,c.location_id,c.item_id)
            WHERE (c.tenant_id,c.location_id,c.id)=($1,$2,$8)
          )),$15,$16)`, [...scope, invoice.id, index + 1, line.description,
          line.quantity, line.unit_price_minor, line.id, line.price, line.override_reason, line.fee_minor, line.discount_minor,
          line.tax_minor, line.price?.category, line.component, line.provider_id ?? visit.provider_id]);
        if (line.covered && input.wellness) {
          await db.query(`INSERT INTO billing.wellness_redemption
            (tenant_id,location_id,invoice_id,position,enrollment_id,item_id,quantity,savings_minor)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [...scope, invoice.id, index + 1, input.wellness.enrollment_id,
            line.item_id, line.covered, line.savings_minor]);
        }
      }
      if (cover.size && input.wellness) await audit(db, user.id, 'wellness.benefits_redeemed', input.wellness.enrollment_id,
        { subjectType: 'wellness_enrollment', metadata: { invoice_id: invoice.id } });
      if (input.lines.length) await audit(db, user.id, 'invoice.custom_charges', invoice.id);
      if (missing.length) await audit(db, user.id, 'invoice.missed_charges_acknowledged', invoice.id,
        { metadata: { source_actions: missing.map(row => row.source_action) } });
      if (review?.overage) await audit(db, user.id, 'invoice.variance_acknowledged', invoice.id);
      await emitWebhookEvent('invoice.created', { id: invoice.id, visit_id: visit.id }, db);
      await recordPayments(db, user.id, invoice.id, visit.client_id, total, payments);
      const completedBundles = approved ? convertedBundles(approved.version, estimateLines(approved), draft)
        .filter(bundle => bundle.parts.every(({ charge, perBundle }) => (charge?.quantity ?? 0) >= perBundle)) : [];
      await createInvoiceRecalls(db, user.id, visit, appointmentId, [
        ...draft.flatMap(line => [line.item_id, ...(line.price.components?.map(part => part.item_id) ?? [])]),
        ...completedBundles.map(bundle => bundle.item_id),
      ]);
      await db.query("UPDATE scheduling.appointment SET status='checked_out',status_at=now(),version=version+1 WHERE tenant_id=$1 AND location_id=$2 AND id=$3",
        [...scope, appointmentId]);
      await audit(db, user.id, total > 0 ? 'invoice.posted' : 'invoice.closed_no_payment', invoice.id);
      await recordTransition(db, user.id, appointmentId, visit.version + 1, 'checked_out');
      return receipt(db, visit.id);
    });
  }
}
