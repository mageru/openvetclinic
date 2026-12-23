import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Param, Post, Query, Req } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { depositMethods } from '../shared/billing.js';
import { vitalsFields } from '../shared/clinical.js';
import { auditPermissionDenied, CurrentUser, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { chargeInpatientTreatment, validateInpatientTreatmentPrice } from './billing.js';
import { checkSpeciesCompatible } from './boarding.js';
import { audit, pool, scope, transaction } from './db.js';
import { clientAccountSettings } from './payments.js';
import { publishBoardChange } from './scheduling.js';
import { date, found, id, noRawCardData, parse, required, text, version } from './validation.js';

const admit = z.strictObject({
  patient_id: id, appointment_id: id, kennel_id: id, ward: required(80), reason: required(500),
  attending_vet_id: id, assigned_tech_id: id.nullish(), expected_discharge_on: date, estimate_version: version.nullish(),
  deposit_id: id.nullish(),
  deposit: z.strictObject({
    amount_minor: z.number().int().positive().max(10 ** 13), method: z.enum(depositMethods),
    note: noRawCardData(text(500)).optional(),
  }).optional(),
}).refine(value => !value.deposit_id || !value.deposit, { message: 'Choose an existing deposit or record a new one, not both.' });
const categories = ['medication', 'fluids', 'feeding', 'walk', 'vitals', 'procedure'] as const;
const order = z.strictObject({
  category: z.enum(categories), title: required(160), instructions: text(2000).default(''),
  scheduled_hours: z.array(z.number().int().min(0).max(23)).min(1).max(24)
    .refine(hours => new Set(hours).size === hours.length, { message: 'Choose distinct treatment hours.' }),
  catalog_item_id: id.nullish(), quantity: z.number().int().min(1).max(999).default(1),
});
const entry = z.strictObject({
  order_id: id, scheduled_for: z.iso.datetime({ offset: true }), status: z.enum(['done', 'skipped']),
  notes: text(2000).default(''), vitals: z.object({
    ...Object.fromEntries(Object.entries(vitalsFields).map(([key, field]) =>
      [key, z.number().min(field.min).max(field.max).multipleOf(field.step).optional()])),
    mucous_membranes: text(100).optional(),
  }).strict().nullish(),
});
const openVisit = "a.status IN ('checked_in','in_room','with_doctor','ready_for_checkout')";
const slotTime = '(day.local_day + make_interval(hours => h.hour))';
const slotInstant = `(${slotTime} AT TIME ZONE l.time_zone)`;
const slotExists = `${slotInstant} AT TIME ZONE l.time_zone = ${slotTime}
  AND day.local_day >= GREATEST((a.admitted_at AT TIME ZONE l.time_zone)::date, (o.created_at AT TIME ZONE l.time_zone)::date)
  AND ${slotInstant} >= date_trunc('hour', GREATEST(a.admitted_at,o.created_at),l.time_zone)
  AND (a.discharged_at IS NULL OR ${slotInstant} < a.discharged_at)`;
const treatments = `FROM inpatient.treatment_order o CROSS JOIN unnest(o.scheduled_hours) h(hour)
  LEFT JOIN inpatient.treatment_entry e ON (e.tenant_id,e.location_id,e.order_id)=(o.tenant_id,o.location_id,o.id)
    AND e.scheduled_for=${slotInstant}
  WHERE (o.tenant_id,o.location_id,o.admission_id)=(a.tenant_id,a.location_id,a.id) AND ${slotExists}`;
const admissionFrom = `FROM inpatient.admission a
  JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
  JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
  JOIN boarding.kennel k ON (k.tenant_id,k.location_id,k.id)=(a.tenant_id,a.location_id,a.kennel_id)
  JOIN identity.staff vet ON (vet.tenant_id,vet.location_id,vet.id)=(a.tenant_id,a.location_id,a.attending_vet_id)
  LEFT JOIN identity.staff tech ON (tech.tenant_id,tech.location_id,tech.id)=(a.tenant_id,a.location_id,a.assigned_tech_id)`;
const staffFields = 'p.name AS patient,k.code AS kennel_code,k.name AS kennel,vet.name AS attending_vet,tech.name AS assigned_tech';
const overdue = `CASE WHEN a.status='admitted' THEN (SELECT count(*)::int
  FROM generate_series((a.admitted_at AT TIME ZONE l.time_zone)::date::timestamp,
    (now() AT TIME ZONE l.time_zone)::date::timestamp,interval '1 day') day(local_day)
  CROSS JOIN LATERAL (SELECT 1 ${treatments} AND o.active AND ${slotInstant} < now()
    AND COALESCE(e.status,'scheduled')='scheduled') missed) ELSE 0 END AS overdue_count`;
const admissionView = `SELECT a.*, ${staffFields},c.name AS client,d.amount_minor AS deposit_amount_minor,
  ${overdue} ${admissionFrom}
  JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
  LEFT JOIN billing.deposit d ON (d.tenant_id,d.location_id,d.id)=(a.tenant_id,a.location_id,a.deposit_id)
  WHERE (a.tenant_id,a.location_id)=($1,$2)`;
const orderFields = 'id,category,title,instructions,catalog_item_id,quantity,scheduled_hours,active';

async function activeAdmission(db: PoolClient, admissionId: string) {
  const current = found((await db.query<{ status: string; appointment_id: string; kennel_id: string; kennel_block_id: string | null }>(`
    SELECT status,appointment_id,kennel_id,kennel_block_id FROM inpatient.admission
    WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, admissionId])).rows[0], 'Admission');
  if (current.status !== 'admitted') throw new ConflictException('This patient has already been discharged.');
  return current;
}

@Controller('inpatient')
export class InpatientController {
  @RequirePermission('clinical.read')
  @Get('admissions')
  async list(@Query('status') status: unknown) {
    const filter = parse(z.enum(['admitted', 'all']).default('admitted'), status);
    return (await pool.query(`${admissionView} AND ($3='all' OR a.status='admitted') ORDER BY a.admitted_at DESC,a.id`,
      [...scope, filter])).rows;
  }

  @RequirePermission('appointments.read')
  @Get('wall')
  async wall() {
    return (await pool.query(`SELECT a.id,a.patient_id,a.ward,${staffFields},${overdue}
      ${admissionFrom} WHERE (a.tenant_id,a.location_id)=($1,$2) AND a.status='admitted'
      ORDER BY overdue_count DESC,a.ward,k.code`, scope)).rows;
  }

  @RequirePermission('clinical.write')
  @Get('admission-options')
  async options(@Query('expected_discharge_on') rawDate: unknown) {
    const day = parse(date.optional(), rawDate);
    const [{ rows: appointments }, { rows: kennels }] = await Promise.all([
      pool.query(`SELECT a.id,a.patient_id,p.name AS patient,p.species,c.name AS client,a.starts_at
        FROM scheduling.appointment a
        JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)
        JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
        WHERE (a.tenant_id,a.location_id)=($1,$2) AND a.client_id=p.client_id AND ${openVisit} AND NOT EXISTS (
          SELECT FROM inpatient.admission i WHERE (i.tenant_id,i.location_id,i.patient_id)=(a.tenant_id,a.location_id,a.patient_id)
            AND i.status='admitted') ORDER BY a.starts_at DESC,a.id`, scope),
      pool.query(`SELECT k.id,k.code,k.name,k.species_allowed
        FROM boarding.kennel k JOIN identity.location l ON (l.tenant_id,l.id)=(k.tenant_id,k.location_id)
        WHERE (k.tenant_id,k.location_id)=($1,$2) AND k.active AND NOT EXISTS (
          SELECT FROM inpatient.admission i WHERE (i.tenant_id,i.location_id,i.kennel_id)=(k.tenant_id,k.location_id,k.id)
            AND i.status='admitted') AND NOT EXISTS (
          SELECT FROM boarding.reservation r WHERE (r.tenant_id,r.location_id,r.kennel_id)=(k.tenant_id,k.location_id,k.id)
            AND (r.status='checked_in' OR (r.status='reserved' AND r.check_in_date <= COALESCE($3::date,(now() AT TIME ZONE l.time_zone)::date)
              AND r.check_out_date > (now() AT TIME ZONE l.time_zone)::date))) AND NOT EXISTS (
          SELECT FROM boarding.kennel_block b WHERE (b.tenant_id,b.location_id,b.kennel_id)=(k.tenant_id,k.location_id,k.id)
            AND b.starts_on <= COALESCE($3::date,(now() AT TIME ZONE l.time_zone)::date)
            AND b.ends_on > (now() AT TIME ZONE l.time_zone)::date) ORDER BY k.code`, [...scope, day]),
    ]);
    return { appointments, kennels };
  }

  @RequirePermission('clinical.write')
  @Get('admission-options/:appointmentId')
  async links(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    const { client_id, transferred_estimate_version } = found((await pool.query<{ client_id: string; transferred_estimate_version: number }>(`
      SELECT a.client_id,a.transferred_estimate_version FROM scheduling.appointment a
      WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3) AND ${openVisit}`,
    [...scope, appointmentId])).rows[0], 'Open appointment');
    const [{ rows: estimates }, { rows: deposits }] = await Promise.all([
      pool.query(`SELECT version,expires_on::text FROM billing.estimate_revision
        WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3) AND version>$4 ORDER BY version DESC`,
      [...scope, appointmentId, transferred_estimate_version]),
      user.permissions.includes('billing.read')
        ? pool.query(`SELECT id,amount_minor,method,recorded_at FROM billing.deposit
          WHERE (tenant_id,location_id,client_id)=($1,$2,$3) ORDER BY recorded_at DESC`, [...scope, client_id])
        : { rows: [] },
    ]);
    return { estimates, deposits };
  }

  @RequirePermission('clinical.write')
  @Post('admissions')
  async admit(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest, @Body() raw: unknown) {
    const input = parse(admit, raw);
    if (input.deposit && !user.permissions.includes('billing.write')) {
      await auditPermissionDenied(user, 'billing.write', req.method, req.path);
      throw new ForbiddenException('Recording a new deposit requires billing write permission.');
    }
    return transaction(async db => {
      const appt = found((await db.query<{ client_id: string; transferred_estimate_version: number; species: string; today: string }>(`
        SELECT a.client_id,a.transferred_estimate_version,p.species,(now() AT TIME ZONE l.time_zone)::date::text AS today
        FROM scheduling.appointment a
        JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)
        JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
        WHERE (a.tenant_id,a.location_id,a.id,a.patient_id)=($1,$2,$3,$4) AND ${openVisit} FOR UPDATE OF a`,
      [...scope, input.appointment_id, input.patient_id])).rows[0], 'Open appointment for this patient');
      if (input.expected_discharge_on < appt.today) throw new BadRequestException('Expected discharge cannot be before today.');
      const kennel = found((await db.query<{ code: string; species_allowed: string }>(`
        SELECT code,species_allowed FROM boarding.kennel WHERE (tenant_id,location_id,id)=($1,$2,$3) AND active FOR UPDATE`,
      [...scope, input.kennel_id])).rows[0], 'Active kennel');
      checkSpeciesCompatible(kennel.code, kennel.species_allowed, appt.species);
      const { client_id: currentOwner } = found((await db.query<{ client_id: string }>(`
        SELECT client_id FROM registry.patient WHERE (tenant_id,id)=($1,$2) FOR NO KEY UPDATE`,
      [scope[0], input.patient_id])).rows[0], 'Patient');
      if (appt.client_id !== currentOwner) {
        throw new ConflictException('This appointment belongs to a former owner. Use an appointment for the current owner to admit this patient.');
      }
      const staff = (await db.query<{ id: string; role: string }>(`
        SELECT id,role FROM identity.staff WHERE (tenant_id,location_id)=($1,$2) AND active AND id=ANY($3::uuid[])`,
      [...scope, [input.attending_vet_id, ...(input.assigned_tech_id ? [input.assigned_tech_id] : [])]])).rows;
      if (!staff.some(row => row.id === input.attending_vet_id && row.role === 'veterinarian') ||
          (input.assigned_tech_id && !staff.some(row => row.id === input.assigned_tech_id && row.role === 'technician'))) {
        throw new BadRequestException('Select an active veterinarian and, if assigned, an active technician.');
      }
      if (input.estimate_version != null) {
        if (input.estimate_version <= appt.transferred_estimate_version) {
          throw new ConflictException('Select an estimate for the current owner before admitting the patient.');
        }
        found((await db.query(`
          SELECT version FROM billing.estimate_revision WHERE (tenant_id,location_id,appointment_id,version)=($1,$2,$3,$4)`,
        [...scope, input.appointment_id, input.estimate_version])).rows[0], 'Estimate revision for this appointment');
      }
      let depositId = input.deposit_id ?? null;
      if (depositId) found((await db.query(`
        SELECT id FROM billing.deposit WHERE (tenant_id,location_id,id,client_id)=($1,$2,$3,$4)`,
      [...scope, depositId, appt.client_id])).rows[0], 'Deposit for this client');
      const { rowCount } = await db.query(`SELECT 1 FROM boarding.reservation
        WHERE (tenant_id,location_id)=($1,$2) AND (kennel_id=$3 OR patient_id=$4)
          AND (status='checked_in' OR (status='reserved' AND daterange(check_in_date,check_out_date,'[)')
            && daterange($5::date,$6::date+1,'[)'))) LIMIT 1`,
      [...scope, input.kennel_id, input.patient_id, appt.today, input.expected_discharge_on]);
      if (rowCount) throw new ConflictException('The kennel or patient has a conflicting boarding reservation.');
      const { rows: [block] } = await db.query<{ id: string }>(`
        INSERT INTO boarding.kennel_block (tenant_id,location_id,kennel_id,starts_on,ends_on,block_type,reason,created_by)
        VALUES ($1,$2,$3,$4::date,$5::date+1,'inpatient','Inpatient admission',$6) RETURNING id`,
      [...scope, input.kennel_id, appt.today, input.expected_discharge_on, user.id]);
      if (input.deposit) {
        await clientAccountSettings(db, appt.client_id, true);
        const { rows: [deposit] } = await db.query<{ id: string }>(`
          INSERT INTO billing.deposit (tenant_id,location_id,client_id,amount_minor,method,note,recorded_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [...scope, appt.client_id, input.deposit.amount_minor, input.deposit.method, input.deposit.note, user.id]);
        depositId = deposit.id;
        await audit(db, user.id, 'deposit.recorded', deposit.id);
      }
      const { rows: [admission] } = await db.query<{ id: string }>(`
        INSERT INTO inpatient.admission (tenant_id,location_id,patient_id,client_id,appointment_id,kennel_id,kennel_block_id,
          ward,reason,attending_vet_id,assigned_tech_id,estimate_version,deposit_id,expected_discharge_on,admitted_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [...scope, input.patient_id, appt.client_id, input.appointment_id, input.kennel_id, block.id, input.ward, input.reason,
        input.attending_vet_id, input.assigned_tech_id, input.estimate_version, depositId, input.expected_discharge_on, user.id]);
      await audit(db, user.id, 'inpatient.admitted', admission.id);
      await publishBoardChange(db);
      return (await db.query(`${admissionView} AND a.id=$3`, [...scope, admission.id])).rows[0];
    }).catch(error => {
      if (error.code === '23P01' || error.code === '23505') {
        throw new ConflictException('The patient is already admitted or the kennel is reserved or blocked.');
      }
      throw error;
    });
  }

  @RequirePermission('clinical.write')
  @Post('admissions/:admissionId/discharge')
  async discharge(@CurrentUser() user: AuthUser, @Param('admissionId') rawId: string, @Body() raw: unknown) {
    const admissionId = parse(id, rawId);
    const { discharge_notes } = parse(z.strictObject({ discharge_notes: text(2000).default('') }), raw);
    return transaction(async db => {
      const current = await activeAdmission(db, admissionId);
      await db.query('SELECT id FROM boarding.kennel WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE',
        [...scope, current.kennel_id]);
      await db.query(`UPDATE inpatient.admission SET status='discharged',discharge_notes=$4,
        discharged_by=$5,discharged_at=now(),kennel_block_id=NULL WHERE (tenant_id,location_id,id)=($1,$2,$3)`,
      [...scope, admissionId, discharge_notes, user.id]);
      if (current.kennel_block_id) {
        await db.query('DELETE FROM boarding.kennel_block WHERE (tenant_id,location_id,id)=($1,$2,$3)',
          [...scope, current.kennel_block_id]);
      }
      await audit(db, user.id, 'inpatient.discharged', admissionId);
      await publishBoardChange(db);
      return (await db.query(`${admissionView} AND a.id=$3`, [...scope, admissionId])).rows[0];
    });
  }

  @RequirePermission('clinical.read')
  @Get('admissions/:admissionId/flowsheet')
  async flowsheet(@Param('admissionId') rawId: string, @Query('date') rawDate: unknown) {
    const admissionId = parse(id, rawId);
    const day = parse(date, rawDate);
    const key = [...scope, admissionId];
    const [{ rows: [admission] }, { rows: orders }, { rows: entries }] = await Promise.all([
      pool.query(`${admissionView} AND a.id=$3`, key),
      pool.query(`SELECT ${orderFields} FROM inpatient.treatment_order WHERE (tenant_id,location_id,admission_id)=($1,$2,$3)
        ORDER BY created_at,id`, key),
      pool.query(`SELECT s.* FROM inpatient.admission a
        JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
        CROSS JOIN (SELECT $4::date AS local_day) day
        CROSS JOIN LATERAL (SELECT e.id,o.id AS order_id,h.hour,${slotInstant} AS scheduled_for,
          COALESCE(e.status,'scheduled') AS status,e.notes,e.vitals,e.completed_by,e.completed_at,e.charge_id,
          a.status='admitted' AND o.active AND COALESCE(e.status,'scheduled')='scheduled' AND ${slotInstant} < now() AS overdue
          ${treatments} AND (o.active OR e.status IN ('done','skipped'))) s
        WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3) ORDER BY s.scheduled_for,s.order_id`, [...key, day]),
    ]);
    return { admission: found(admission, 'Admission'), orders, entries };
  }

  @RequirePermission('clinical.write')
  @Post('admissions/:admissionId/orders/:orderId/stop')
  async stopOrder(@CurrentUser() user: AuthUser, @Param('admissionId') rawId: string, @Param('orderId') rawOrder: string) {
    const admissionId = parse(id, rawId);
    const orderId = parse(id, rawOrder);
    return transaction(async db => {
      await activeAdmission(db, admissionId);
      const stopped = found((await db.query(`UPDATE inpatient.treatment_order SET active=false
        WHERE (tenant_id,location_id,admission_id,id)=($1,$2,$3,$4) AND active RETURNING ${orderFields}`,
      [...scope, admissionId, orderId])).rows[0], 'Active treatment order');
      await audit(db, user.id, 'inpatient.order_stopped', orderId, { metadata: { admission_id: admissionId } });
      await publishBoardChange(db);
      return stopped;
    });
  }

  @RequirePermission('clinical.write')
  @Post('admissions/:admissionId/orders')
  async order(@CurrentUser() user: AuthUser, @Param('admissionId') rawId: string, @Body() raw: unknown) {
    const admissionId = parse(id, rawId);
    const input = parse(order, raw);
    return transaction(async db => {
      const admission = await activeAdmission(db, admissionId);
      if (input.catalog_item_id) {
        found((await db.query(`
          SELECT id FROM billing.catalog_item WHERE (tenant_id,location_id,id)=($1,$2,$3) AND active`,
        [...scope, input.catalog_item_id])).rows[0], 'Active catalog item');
        await validateInpatientTreatmentPrice(db, admission.appointment_id, input.catalog_item_id);
      }
      const { rows: [created] } = await db.query<{ id: string }>(`
        INSERT INTO inpatient.treatment_order (tenant_id,location_id,admission_id,category,title,instructions,
          scheduled_hours,catalog_item_id,quantity,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${orderFields}`,
      [...scope, admissionId, input.category, input.title, input.instructions, input.scheduled_hours,
        input.catalog_item_id, input.quantity, user.id]);
      await audit(db, user.id, 'inpatient.order_created', created.id);
      await publishBoardChange(db);
      return created;
    });
  }

  @RequirePermission('clinical.write')
  @Post('admissions/:admissionId/entries')
  async entry(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest, @Param('admissionId') rawId: string, @Body() raw: unknown) {
    const admissionId = parse(id, rawId);
    const input = parse(entry, raw);
    return transaction(async db => {
      const admission = await activeAdmission(db, admissionId);
      const scheduled = (await db.query<{ category: string; catalog_item_id: string | null; quantity: number; charge_id: string | null }>(`
        SELECT s.* FROM inpatient.admission a
        JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
        CROSS JOIN LATERAL (SELECT ($5::timestamptz AT TIME ZONE l.time_zone)::date AS local_day) day
        CROSS JOIN LATERAL (SELECT o.category,o.catalog_item_id,o.quantity,e.charge_id ${treatments}
          AND o.active AND o.id=$4 AND ${slotInstant}=$5::timestamptz AND ${slotInstant} <= now()) s
        WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3)`,
      [...scope, admissionId, input.order_id, input.scheduled_for])).rows[0];
      if (!scheduled) throw new BadRequestException('Select a scheduled treatment hour that has started for this admission.');
      if (input.vitals && scheduled.category !== 'vitals') throw new BadRequestException('Vitals belong on a vitals treatment order.');
      if (input.status === 'done' && scheduled.catalog_item_id && !scheduled.charge_id && !user.permissions.includes('charges.write')) {
        throw new ForbiddenException('Completing this treatment requires permission to record charges.');
      }
      const { rows: [saved] } = await db.query<{ id: string; charge_id: string | null }>(`
        INSERT INTO inpatient.treatment_entry (tenant_id,location_id,admission_id,order_id,scheduled_for,status,notes,vitals,
          completed_by,completed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
        ON CONFLICT (tenant_id,location_id,order_id,scheduled_for) DO UPDATE SET
          status=EXCLUDED.status,notes=EXCLUDED.notes,vitals=EXCLUDED.vitals,completed_by=EXCLUDED.completed_by,completed_at=now()
        RETURNING id,order_id,scheduled_for,status,notes,vitals,completed_by,completed_at,charge_id`,
      [...scope, admissionId, input.order_id, input.scheduled_for, input.status, input.notes, input.vitals, user.id]);
      if (saved.charge_id && input.status === 'skipped') {
        throw new ConflictException('A charged treatment cannot be marked skipped.');
      }
      let charge = null;
      if (input.status === 'done' && scheduled.catalog_item_id && !saved.charge_id) {
        charge = await chargeInpatientTreatment(db, admission.appointment_id, scheduled.catalog_item_id, scheduled.quantity, saved.id, user.id);
        saved.charge_id = charge.id;
        await db.query('UPDATE inpatient.treatment_entry SET charge_id=$4 WHERE (tenant_id,location_id,id)=($1,$2,$3)',
          [...scope, saved.id, charge.id]);
      }
      await audit(db, user.id, 'inpatient.treatment_' + input.status, saved.id, { metadata: { admission_id: admissionId } });
      await publishBoardChange(db);
      return { ...saved, charge };
    }).catch(async error => {
      if (error instanceof ForbiddenException) await auditPermissionDenied(user, 'charges.write', req.method, req.path);
      throw error;
    });
  }
}
