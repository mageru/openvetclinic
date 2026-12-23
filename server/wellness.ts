import { Body, ConflictException, Controller, ForbiddenException, Get, Param, Post, Put, Req } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { depositMethods } from '../shared/billing.js';
import type { WellnessContext, WellnessEnrollment, WellnessPlan, WellnessService } from '../shared/wellness.js';
import { auditPermissionDenied, CurrentUser, RequireAnyPermission, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { found, id, noRawCardData, parse, required, text } from './validation.js';

const planInput = z.object({
  name: required(80), price_minor: z.int().min(0).max(10000000), term_days: z.int().min(1).max(3650),
  species: text(50).default(''), renewal_terms: required(500), cancellation_terms: required(500),
  services: z.array(z.object({ item_id: id, quantity: z.int().min(1).max(999) })).min(1).max(50),
}).refine(plan => new Set(plan.services.map(service => service.item_id)).size === plan.services.length, 'Include each service only once.');
const terms = "e.starts_on::text,e.ends_on::text,e.consent_name,e.cancellation_reason";
const currentDay = '(now() AT TIME ZONE l.time_zone)::date';
const planFields = `p.id,p.name,p.price_minor,p.term_days,p.species,p.renewal_terms,p.cancellation_terms,p.active,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('item_id',s.item_id,'description',i.description,'quantity',s.quantity) ORDER BY i.description,s.item_id)
    FROM billing.wellness_plan_service s JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(s.tenant_id,s.location_id,s.item_id)
    WHERE (s.tenant_id,s.location_id,s.plan_id)=(p.tenant_id,p.location_id,p.id)),'[]') AS services`;

async function servicesRemaining(db: PoolClient, enrollment: string): Promise<WellnessContext['services']> {
  return (await db.query<WellnessService & { remaining: number }>(`
    SELECT s.item_id,i.description,s.quantity,(s.quantity-COALESCE((
      SELECT sum(r.quantity) FROM billing.wellness_redemption r
      WHERE (r.tenant_id,r.location_id,r.enrollment_id,r.item_id)=(e.tenant_id,e.location_id,e.id,s.item_id)
        AND NOT EXISTS(SELECT FROM billing.invoice_void v WHERE (v.tenant_id,v.location_id,v.invoice_id)=(r.tenant_id,r.location_id,r.invoice_id))
    ),0))::int AS remaining
    FROM billing.wellness_enrollment e JOIN billing.wellness_plan_service s ON (s.tenant_id,s.location_id,s.plan_id)=(e.tenant_id,e.location_id,e.plan_id)
    JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(s.tenant_id,s.location_id,s.item_id)
    WHERE (e.tenant_id,e.location_id,e.id)=($1,$2,$3) ORDER BY i.description,s.item_id`, [...scope, enrollment])).rows;
}

export async function wellnessForCheckout(db: PoolClient, patient: string, client: string, day: string, lock = false): Promise<WellnessContext | null> {
  const { rows: [enrollment] } = await db.query<{ enrollment_id: string; name: string }>(`
    SELECT e.id AS enrollment_id,p.name FROM billing.wellness_enrollment e
    JOIN billing.wellness_plan p ON (p.tenant_id,p.location_id,p.id)=(e.tenant_id,e.location_id,e.plan_id)
    JOIN registry.patient pet ON (pet.tenant_id,pet.id,pet.client_id)=(e.tenant_id,e.patient_id,e.client_id)
    WHERE (e.tenant_id,e.location_id,e.patient_id,e.client_id)=($1,$2,$3,$4) AND pet.status='active' AND e.cancelled_at IS NULL
      AND e.starts_on<=$5::date AND e.ends_on>$5::date` + (lock ? ' FOR UPDATE OF e' : ''), [...scope, patient, client, day]);
  return enrollment ? { ...enrollment, services: await servicesRemaining(db, enrollment.enrollment_id) } : null;
}

@Controller('wellness-plans')
export class WellnessPlansController {
  @RequireAnyPermission('billing.read', 'billing.write', 'catalog.manage')
  @Get()
  async list() {
    return (await pool.query<WellnessPlan>(`SELECT ${planFields} FROM billing.wellness_plan p
      WHERE (p.tenant_id,p.location_id)=($1,$2) ORDER BY p.active DESC,p.name,p.id`, scope)).rows;
  }

  @RequirePermission('catalog.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(planInput, raw);
    return transaction(async db => {
      const serviceIds = input.services.map(service => service.item_id);
      const valid = await db.query(`SELECT id FROM billing.catalog_item WHERE (tenant_id,location_id)=($1,$2)
        AND id=ANY($3::uuid[]) AND kind='service' AND active FOR SHARE`, [...scope, serviceIds]);
      if (valid.rowCount !== serviceIds.length) throw new ConflictException('Choose active services from the catalog.');
      const { rows: [{ id }] } = await db.query<{ id: string }>(`INSERT INTO billing.wellness_plan
        (tenant_id,location_id,name,price_minor,term_days,species,renewal_terms,cancellation_terms)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [...scope, input.name, input.price_minor, input.term_days,
        input.species, input.renewal_terms, input.cancellation_terms]);
      await db.query(`INSERT INTO billing.wellness_plan_service (tenant_id,location_id,plan_id,item_id,quantity)
        SELECT $1,$2,$3,item_id,quantity FROM unnest($4::uuid[],$5::int[]) AS s(item_id,quantity)`,
      [...scope, id, serviceIds, input.services.map(service => service.quantity)]);
      await audit(db, user.id, 'wellness.plan_created', id, { subjectType: 'wellness_plan' });
      return (await db.query<WellnessPlan>(`SELECT ${planFields} FROM billing.wellness_plan p
        WHERE (p.tenant_id,p.location_id,p.id)=($1,$2,$3)`, [...scope, id])).rows[0];
    }).catch((error: { constraint?: string }) => {
      if (error.constraint === 'wellness_plan_active_name') throw new ConflictException('An active plan already uses this name.');
      throw error;
    });
  }

  @RequirePermission('catalog.manage')
  @Put(':planId/archive')
  archive(@CurrentUser() user: AuthUser, @Param('planId') rawId: string) {
    const plan = parse(id, rawId);
    return transaction(async db => {
      found((await db.query(`UPDATE billing.wellness_plan SET active=false WHERE (tenant_id,location_id,id)=($1,$2,$3)
        RETURNING id`, [...scope, plan])).rows[0], 'Wellness plan');
      await audit(db, user.id, 'wellness.plan_archived', plan, { subjectType: 'wellness_plan' });
      return { id: plan };
    });
  }
}

const payment = z.object({ kind: z.enum(['payment', 'refund']), amount_minor: z.int().min(1).max(10000000),
  method: z.enum(depositMethods), reference: noRawCardData(required(160)) });
const lockEnrollment = async (db: PoolClient, patient: string, enrollment: string) =>
  found((await db.query<{ price_minor: number; cancelled_at: string | null; expired: boolean }>(`
    SELECT p.price_minor,e.cancelled_at,e.ends_on<=${currentDay} AS expired FROM billing.wellness_enrollment e
    JOIN billing.wellness_plan p ON (p.tenant_id,p.location_id,p.id)=(e.tenant_id,e.location_id,e.plan_id)
    JOIN identity.location l ON (l.tenant_id,l.id)=(e.tenant_id,e.location_id)
    WHERE (e.tenant_id,e.location_id,e.patient_id,e.id)=($1,$2,$3,$4) FOR UPDATE OF e`,
  [...scope, patient, enrollment])).rows[0], 'Wellness enrollment');

@Controller('patients/:patientId/wellness-enrollments')
export class WellnessEnrollmentsController {
  @RequireAnyPermission('billing.read', 'billing.write')
  @Get()
  list(@Param('patientId') rawPatient: string) {
    const patient = parse(id, rawPatient);
    return transaction(async db => {
      found((await db.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2)', [tenant, patient])).rows[0], 'Patient');
      const { rows } = await db.query<Omit<WellnessEnrollment, 'services'>>(`
        SELECT e.id,e.client_id,${terms},CASE WHEN e.cancelled_at IS NOT NULL THEN 'cancelled'
          WHEN e.ends_on<=${currentDay} THEN 'expired' ELSE 'active' END AS status,
          to_jsonb(p) AS plan,COALESCE((SELECT jsonb_agg(to_jsonb(t)-'tenant_id'-'location_id'-'enrollment_id' ORDER BY t.recorded_at,t.id)
            FROM billing.wellness_transaction t WHERE (t.tenant_id,t.location_id,t.enrollment_id)=(e.tenant_id,e.location_id,e.id)), '[]') AS transactions
        FROM billing.wellness_enrollment e JOIN identity.location l ON (l.tenant_id,l.id)=(e.tenant_id,e.location_id)
        JOIN LATERAL (SELECT ${planFields} FROM billing.wellness_plan p
          WHERE (p.tenant_id,p.location_id,p.id)=(e.tenant_id,e.location_id,e.plan_id)) p ON true
        WHERE (e.tenant_id,e.location_id,e.patient_id)=($1,$2,$3) ORDER BY e.enrolled_at DESC,e.id`, [...scope, patient]);
      return Promise.all(rows.map(async row => ({ ...row, services: await servicesRemaining(db, row.id) })));
    });
  }

  @RequirePermission('billing.write')
  @Post()
  enroll(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Body() raw: unknown) {
    const patient = parse(id, rawPatient);
    const value = parse(z.object({ plan_id: id, owner_id: id, consent_name: required(100), owner_consented: z.literal(true) }), raw);
    return transaction(async db => {
      const pet = found((await db.query<{ client_id: string; species: string; status: string }>(`
        SELECT client_id,species,status FROM registry.patient WHERE (tenant_id,id)=($1,$2) FOR UPDATE`, [tenant, patient])).rows[0], 'Patient');
      if (pet.client_id !== value.owner_id || pet.status !== 'active') throw new ConflictException('Confirm the current owner of an active patient before enrolling.');
      const plan = found((await db.query<{ term_days: number; species: string }>(`SELECT term_days,species FROM billing.wellness_plan
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND active FOR SHARE`, [...scope, value.plan_id])).rows[0], 'Active wellness plan');
      if (plan.species && plan.species.toLowerCase() !== pet.species.toLowerCase()) throw new ConflictException('This patient does not meet the species requirement.');
      const { rows: [row] } = await db.query<{ id: string }>(`INSERT INTO billing.wellness_enrollment
        (tenant_id,location_id,patient_id,client_id,plan_id,starts_on,ends_on,consent_name)
        SELECT $1,$2,$3,$4,$5,${currentDay},${currentDay} + $6::int,$7 FROM identity.location l WHERE (l.tenant_id,l.id)=($1,$2)
        RETURNING id`, [...scope, patient, pet.client_id, value.plan_id, plan.term_days, value.consent_name]);
      await audit(db, user.id, 'wellness.enrolled', row.id, { subjectType: 'wellness_enrollment', metadata: { plan_id: value.plan_id, patient_id: patient } });
      return row;
    }).catch((error: { constraint?: string }) => {
      if (error.constraint === 'wellness_enrollment_overlap') throw new ConflictException('This patient already has a plan in this term.');
      throw error;
    });
  }

  @RequirePermission('billing.write')
  @Put(':enrollmentId/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('enrollmentId') rawEnrollment: string, @Body() raw: unknown) {
    const patient = parse(id, rawPatient), enrollment = parse(id, rawEnrollment);
    const { reason } = parse(z.object({ reason: required(500) }), raw);
    return transaction(async db => {
      const row = await lockEnrollment(db, patient, enrollment);
      if (row.cancelled_at || row.expired) throw new ConflictException('Only an active enrollment may be cancelled.');
      await db.query(`UPDATE billing.wellness_enrollment SET cancelled_at=now(),cancellation_reason=$4
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, enrollment, reason]);
      await audit(db, user.id, 'wellness.cancelled', enrollment, { subjectType: 'wellness_enrollment', reason });
      return { id: enrollment };
    });
  }

  @RequirePermission('billing.write')
  @Post(':enrollmentId/transactions')
  async record(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('enrollmentId') rawEnrollment: string,
    @Body() raw: unknown, @Req() req: AuthedRequest) {
    const patient = parse(id, rawPatient), enrollment = parse(id, rawEnrollment);
    const value = parse(payment, raw);
    if (value.kind === 'refund' && !user.permissions.includes('billing.refund')) {
      await auditPermissionDenied(user, 'billing.refund', req.method, req.path);
      throw new ForbiddenException('Plan refunds require billing refund permission.');
    }
    return transaction(async db => {
      const row = await lockEnrollment(db, patient, enrollment);
      const { rows: [{ net }] } = await db.query<{ net: number }>(`SELECT COALESCE(sum(CASE WHEN kind='payment' THEN amount_minor ELSE -amount_minor END),0)::int AS net
        FROM billing.wellness_transaction WHERE (tenant_id,location_id,enrollment_id)=($1,$2,$3)`, [...scope, enrollment]);
      if (value.kind === 'refund' ? value.amount_minor > net : row.cancelled_at || net + value.amount_minor > row.price_minor) {
        throw new ConflictException('The amount exceeds the remaining plan balance or the available refund, or the plan is cancelled.');
      }
      const { rows: [entry] } = await db.query<{ id: string }>(`INSERT INTO billing.wellness_transaction
        (tenant_id,location_id,enrollment_id,kind,amount_minor,method,reference) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [...scope, enrollment, value.kind, value.amount_minor, value.method, value.reference]);
      await audit(db, user.id, 'wellness.' + value.kind + '_recorded', enrollment,
        { subjectType: 'wellness_enrollment', metadata: { transaction_id: entry.id, amount_minor: value.amount_minor } });
      return entry;
    });
  }
}
