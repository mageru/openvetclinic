import { Body, ConflictException, Controller, Get, Param, Post, Put, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { examSystems, soapSections, type Exam, type ExamStatus, type SoapText } from '../shared/clinical.js';
import { claimStatuses, claimTransitions, type InsuranceClaim, type InsurancePolicy } from '../shared/insurance.js';
import { CurrentUser, RequireAnyPermission, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { clinicalPdf } from './pdf.js';
import { clientAccountSettings } from './payments.js';
import { date, found, id, parse, required, text, version } from './validation.js';

const policySchema = z.object({ insurer: required(120), policy_number: required(100), holder: text(100).default(''),
  starts_on: date.nullish(), ends_on: date.nullish() });
const validCoverage = (value: z.infer<typeof policySchema>) => !value.starts_on || !value.ends_on || value.starts_on <= value.ends_on;
const policyFields = 'id,insurer,policy_number,holder,starts_on::text,ends_on::text,version';
const claimFields = 'id,policy_id,insurer,policy_number,status,claim_reference,notes,created_at,updated_at,version';
const claimUpdate = z.object({ status: z.enum(claimStatuses), claim_reference: text(120), notes: text(2000), version });
const examLabels: Record<ExamStatus, string> = { normal: 'Normal', abnormal: 'Abnormal', not_examined: 'Not examined' };
const visitDay = '(a.starts_at AT TIME ZONE l.time_zone)::date';

function claimSnapshotAvailable(invoice: string, insurer: string, number: string, except?: string) {
  return `NOT EXISTS (
    SELECT FROM billing.insurance_claim s
    WHERE (s.tenant_id,s.location_id,s.invoice_id)=($1,$2,${invoice})
      AND lower(btrim(s.insurer))=lower(btrim(${insurer}))
      AND lower(btrim(s.policy_number))=lower(btrim(${number}))
      ${except ? `AND s.id<>${except}` : ''}
  )`;
}

@Controller('patients/:patientId/insurance-policies')
export class InsurancePoliciesController {
  @RequireAnyPermission('billing.read', 'billing.write')
  @Get()
  async list(@Param('patientId') rawPatient: string) {
    const patient = parse(id, rawPatient);
    found((await pool.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2)', [tenant, patient])).rows[0], 'Patient');
    return (await pool.query<InsurancePolicy>(`SELECT ${policyFields} FROM billing.insurance_policy
      WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) ORDER BY insurer,policy_number,id`, [...scope, patient])).rows;
  }

  @RequirePermission('billing.write')
  @Post()
  create(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Body() raw: unknown) {
    const value = parse(policySchema.refine(validCoverage, 'Coverage end must not precede the start.'), raw);
    return this.save(user.id, parse(id, rawPatient), value);
  }

  @RequirePermission('billing.write')
  @Put(':policyId')
  update(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('policyId') rawPolicy: string, @Body() raw: unknown) {
    const value = parse(policySchema.extend({ version }).refine(validCoverage, 'Coverage end must not precede the start.'), raw);
    return this.save(user.id, parse(id, rawPatient), value, { id: parse(id, rawPolicy), version: value.version });
  }

  private save(actor: string, patient: string, value: z.infer<typeof policySchema>, existing?: { id: string; version: number }) {
    return transaction(async db => {
      found((await db.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2) FOR UPDATE', [tenant, patient])).rows[0], 'Patient');
      const params = [...scope, patient, value.insurer, value.policy_number, value.holder, value.starts_on, value.ends_on];
      const { rowCount } = await db.query(`SELECT id FROM billing.insurance_policy
        WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) AND lower(insurer)=lower($4) AND lower(policy_number)=lower($5)
          AND ($6::uuid IS NULL OR id<>$6)`, [...params.slice(0, 5), existing?.id ?? null]);
      if (rowCount) throw new ConflictException('That insurer and policy number are already recorded for this patient.');
      const { rows: [policy] } = existing
        ? await db.query<InsurancePolicy>(`UPDATE billing.insurance_policy SET insurer=$4,policy_number=$5,
          holder=$6,starts_on=$7,ends_on=$8,version=version+1 WHERE (tenant_id,location_id,patient_id,id,version)=($1,$2,$3,$9,$10)
          RETURNING ${policyFields}`, [...params, existing.id, existing.version])
        : await db.query<InsurancePolicy>(`INSERT INTO billing.insurance_policy
          (tenant_id,location_id,patient_id,insurer,policy_number,holder,starts_on,ends_on)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${policyFields}`, params);
      if (!policy) throw new ConflictException('Policy changed. Reopen it before saving.');
      if (existing) {
        await db.query(`SELECT i.id FROM billing.invoice i
          JOIN billing.insurance_claim c ON (c.tenant_id,c.location_id,c.invoice_id)=(i.tenant_id,i.location_id,i.id)
          WHERE (c.tenant_id,c.location_id,c.policy_id)=($1,$2,$3) AND c.status='draft'
          ORDER BY i.id FOR NO KEY UPDATE OF i`, [...scope, policy.id]);
        await db.query(`UPDATE billing.insurance_claim c
          SET insurer=$4,policy_number=$5,holder=$6,updated_at=now(),version=c.version+1
          FROM billing.invoice i
          JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(i.tenant_id,i.location_id,i.visit_id)
          JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
          JOIN identity.location l ON (l.tenant_id,l.id)=(i.tenant_id,i.location_id)
          WHERE (c.tenant_id,c.location_id,c.policy_id)=($1,$2,$3) AND c.status='draft'
            AND (i.tenant_id,i.location_id,i.id)=(c.tenant_id,c.location_id,c.invoice_id)
            AND (c.insurer,c.policy_number,c.holder) IS DISTINCT FROM ($4,$5,$6)
            AND ($7::date IS NULL OR $7::date<=${visitDay}) AND ($8::date IS NULL OR $8::date>=${visitDay})
            AND ${claimSnapshotAvailable('c.invoice_id', '$4', '$5', 'c.id')}`,
        [...scope, policy.id, policy.insurer, policy.policy_number, policy.holder, policy.starts_on, policy.ends_on]);
      }
      await audit(db, actor, existing ? 'insurance.policy_updated' : 'insurance.policy_created', policy.id,
        { subjectType: 'insurance_policy', metadata: { patient_id: patient } });
      return policy;
    });
  }
}

type ClaimInvoice = { id: string; invoice_number: string; visit_id: string; patient_id: string; patient: string; species: string; client_id: string;
  client: string; clinic: string; visit_day: string; currency: string; total_minor: string; voided_at: string | null };
async function invoice(db: PoolClient, invoiceId: string) {
  return found((await db.query<ClaimInvoice>(`
    SELECT i.id,i.invoice_number,v.id AS visit_id,v.patient_id,p.name AS patient,p.species,c.name AS client,
      a.client_id,t.name AS clinic,${visitDay}::text AS visit_day,i.currency,i.total_minor,
      i.voided_at
    FROM billing.invoice_account i JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(i.tenant_id,i.location_id,i.visit_id)
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
    JOIN identity.location l ON (l.tenant_id,l.id)=(i.tenant_id,i.location_id)
    JOIN identity.tenant t ON t.id=i.tenant_id
    WHERE (i.tenant_id,i.location_id,i.id)=($1,$2,$3)`, [...scope, invoiceId])).rows[0], 'Invoice');
}

async function eligiblePolicies(db: PoolClient, bill: ClaimInvoice, selected?: string) {
  return (await db.query<InsurancePolicy>(`SELECT ${policyFields} FROM billing.insurance_policy
    WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) AND (starts_on IS NULL OR starts_on<=$4::date)
      AND (ends_on IS NULL OR ends_on>=$4::date) AND ($5::uuid IS NULL OR id=$5)
    ORDER BY insurer,policy_number,id` + (selected ? ' FOR SHARE' : ''), [...scope, bill.patient_id, bill.visit_day, selected ?? null])).rows;
}

@Controller('invoices/:invoiceId/insurance-claims')
export class InsuranceClaimsController {
  @RequireAnyPermission('billing.read', 'billing.write')
  @Get()
  list(@Param('invoiceId') rawInvoice: string) {
    const invoiceId = parse(id, rawInvoice);
    return transaction(async db => {
      const bill = await invoice(db, invoiceId);
      const { rows: claims } = await db.query<InsuranceClaim>(`SELECT ${claimFields} FROM billing.insurance_claim
        WHERE (tenant_id,location_id,invoice_id)=($1,$2,$3) ORDER BY created_at,id`, [...scope, invoiceId]);
      return { patient_id: bill.patient_id, voided: Boolean(bill.voided_at), policies: await eligiblePolicies(db, bill), claims };
    });
  }

  @RequirePermission('billing.write')
  @Post()
  create(@CurrentUser() user: AuthUser, @Param('invoiceId') rawInvoice: string, @Body() raw: unknown) {
    const invoiceId = parse(id, rawInvoice);
    const { policy_id, notes } = parse(z.object({ policy_id: id, notes: text(2000).default('') }), raw);
    return transaction(async db => {
      const bill = await invoice(db, invoiceId);
      await clientAccountSettings(db, bill.client_id, true);
      const voided = await db.query('SELECT 1 FROM billing.invoice_void WHERE (tenant_id,location_id,invoice_id)=($1,$2,$3)', [...scope, invoiceId]);
      if (voided.rowCount) throw new ConflictException('A voided invoice cannot start a claim.');
      const policy = found((await eligiblePolicies(db, bill, policy_id))[0], 'Policy covering this patient on the visit date');
      await db.query('SELECT id FROM billing.invoice WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR NO KEY UPDATE', [...scope, invoiceId]);
      const { rows: [claim] } = await db.query<InsuranceClaim>(`INSERT INTO billing.insurance_claim
        (tenant_id,location_id,invoice_id,policy_id,insurer,policy_number,holder,notes)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8 WHERE ${claimSnapshotAvailable('$3', '$5', '$6')}
        ON CONFLICT (tenant_id,location_id,invoice_id,policy_id) DO NOTHING RETURNING ${claimFields}`,
      [...scope, invoiceId, policy.id, policy.insurer, policy.policy_number, policy.holder, notes]);
      if (!claim) throw new ConflictException('A claim already exists for this invoice and policy.');
      await audit(db, user.id, 'insurance.claim_created', claim.id, { subjectType: 'insurance_claim', metadata: { invoice_id: invoiceId } });
      return claim;
    });
  }

  @RequirePermission('billing.write')
  @Put(':claimId')
  update(@CurrentUser() user: AuthUser, @Param('invoiceId') rawInvoice: string, @Param('claimId') rawClaim: string, @Body() raw: unknown) {
    const keys = [...scope, parse(id, rawInvoice), parse(id, rawClaim)];
    const next = parse(claimUpdate, raw);
    return transaction(async db => {
      const previous = found((await db.query<InsuranceClaim>(`SELECT ${claimFields} FROM billing.insurance_claim
        WHERE (tenant_id,location_id,invoice_id,id)=($1,$2,$3,$4) FOR UPDATE`, keys)).rows[0], 'Claim');
      if (previous.version !== next.version) throw new ConflictException('Claim changed. Reopen it before saving.');
      if (next.status !== previous.status && !claimTransitions[previous.status].includes(next.status)) {
        throw new ConflictException('That claim status change is not allowed.');
      }
      const { rows: [claim] } = await db.query<InsuranceClaim>(`UPDATE billing.insurance_claim
        SET status=$5,claim_reference=$6,notes=$7,updated_at=now(),version=version+1
        WHERE (tenant_id,location_id,invoice_id,id)=($1,$2,$3,$4) RETURNING ${claimFields}`,
      [...keys, next.status, next.claim_reference, next.notes]);
      await audit(db, user.id, previous.status === claim.status ? 'insurance.claim_updated' : 'insurance.claim_status_changed', claim.id,
        { subjectType: 'insurance_claim', metadata: { invoice_id: keys[2], from: previous.status, to: claim.status } });
      return claim;
    });
  }

  @RequirePermission('billing.read', 'clinical.read', 'clinical.export')
  @Get(':claimId/form.pdf')
  async form(@CurrentUser() user: AuthUser, @Param('invoiceId') rawInvoice: string, @Param('claimId') rawClaim: string, @Res() res: Response) {
    const invoiceId = parse(id, rawInvoice), claimId = parse(id, rawClaim);
    const pdf = await transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const bill = await invoice(db, invoiceId);
      const claim = found((await db.query<InsuranceClaim & { holder: string }>(`SELECT ${claimFields},holder FROM billing.insurance_claim
        WHERE (tenant_id,location_id,invoice_id,id)=($1,$2,$3,$4)`, [...scope, invoiceId, claimId])).rows[0], 'Claim');
      const { rows: lines } = await db.query<{ description: string; quantity: number; amount_minor: string }>(`
        SELECT description,quantity,amount_minor FROM billing.invoice_line
        WHERE (tenant_id,location_id,invoice_id)=($1,$2,$3) ORDER BY position`, [...scope, invoiceId]);
      const { rows: [note] } = await db.query<SoapText & { exam: Partial<Exam>; signer_name: string; signed_at: string }>(`
        SELECT subjective,objective,assessment,plan,exam,signer_name,signed_at::text FROM clinical.note
        WHERE (tenant_id,location_id,visit_id)=($1,$2,$3) AND signed_at IS NOT NULL`, [...scope, bill.visit_id]);
      const { rows: addenda } = note ? await db.query(`SELECT author_name,body,signed_at::text FROM clinical.note_addendum
        WHERE (tenant_id,location_id,visit_id)=($1,$2,$3) ORDER BY signed_at,id`, [...scope, bill.visit_id]) : { rows: [] };
      const money = (minor: string) => (Number(minor) / 100).toFixed(2) + ' ' + bill.currency;
      const exam = note ? (Object.keys(examSystems) as (keyof Exam)[]).flatMap(key => {
        const status = note.exam?.[key];
        return status ? [examSystems[key] + ': ' + examLabels[status]] : [];
      }) : [];
      const result = await clinicalPdf('Pet insurance claim form', [
        bill.clinic, 'Insurer: ' + claim.insurer, 'Policy number: ' + claim.policy_number,
        'Policyholder: ' + (claim.holder || bill.client), 'Patient: ' + bill.patient + ' (' + bill.species + ')',
        'Visit date: ' + bill.visit_day, 'Claim reference: ' + (claim.claim_reference || 'Not recorded'),
        '', 'Invoice #' + bill.invoice_number + (bill.voided_at ? ' (VOIDED)' : ''),
        ...lines.map(line => line.quantity + ' × ' + line.description + ' — ' + money(line.amount_minor)),
        'Invoice total: ' + money(bill.total_minor), '', 'Visit records',
        ...(note ? ['Signed by: ' + note.signer_name + ' · ' + note.signed_at,
          ...soapSections.filter(section => note[section]).map(section => section[0].toUpperCase() + section.slice(1) + ': ' + note[section]),
          ...(exam.length ? ['Physical exam', ...exam] : []),
          ...addenda.map(entry => 'Signed addendum — ' + entry.author_name + ' · ' + entry.signed_at + '\n' + entry.body)]
          : ['No signed visit note is available.']),
      ]);
      await audit(db, user.id, 'insurance.claim_form_exported', claimId,
        { subjectType: 'insurance_claim', metadata: { invoice_id: invoiceId } });
      return result;
    });
    res.attachment('pet-insurance-claim.pdf').type('application/pdf').send(pdf);
  }
}
