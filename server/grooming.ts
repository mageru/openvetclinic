import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { localStart } from './scheduling.js';
import { date, found, id, parse, required, text, version } from './validation.js';

const service = z.object({
  name: required(100), description: text(500), default_duration_min: z.number().int().min(5).max(480),
  price_minor: z.number().int().min(0).max(10000000), species_allowed: text(50), notes: text(500), active: z.boolean(),
});
const createService = service.extend({ description: text(500).default(''), species_allowed: text(50).default(''),
  notes: text(500).default(''), active: z.boolean().default(true) });
const booking = z.object({
  patient_id: id, groomer_staff_id: id, service_id: id, date, time: z.iso.time({ precision: -1 }),
  duration_min: z.number().int().min(5).max(480).optional(),
  coat_notes: text(500).default(''), style_instructions: text(500).default(''), special_handling: text(500).default(''),
});
const editBooking = booking.extend({ version });
const steps = ['scheduled', 'checked_in', 'bathing', 'drying', 'styling', 'ready_for_pickup', 'picked_up'] as const;
const statusChange = z.object({
  version, status: z.enum([...steps.slice(1), 'cancelled']), cancel_reason: required(500).optional(),
}).refine(v => v.status !== 'cancelled' || v.cancel_reason, { message: 'Enter a cancellation reason.' });
const serviceFields = 'id,name,description,default_duration_min,price_minor,species_allowed,notes,active';
const appointmentFields = 'id,client_id,patient_id,groomer_staff_id,service_id,starts_at,ends_at,status,version,pickup_ready_at,picked_up_at,cancel_reason';

function groomingConflict(error: unknown): never {
  const code = (error as { code?: string }).code;
  if (code === '23P01') throw new ConflictException('The groomer or patient already has an overlapping grooming appointment.');
  if (code === '23505') throw new ConflictException('A grooming service with that name already exists.');
  throw error;
}

async function bookingDetails(db: PoolClient, input: z.infer<typeof booking>, currentService?: string) {
  const { rows: [patient] } = await db.query<{client_id: string; species: string; deceased: boolean}>(`
    SELECT client_id,species,deceased FROM registry.patient WHERE tenant_id=$1 AND id=$2 FOR SHARE`, [tenant, input.patient_id]);
  const pet = found(patient, 'Patient');
  if (pet.deceased) throw new ConflictException('Cannot book grooming for a deceased patient.');
  const { rows: [spec] } = await db.query<{active: boolean; species_allowed: string; default_duration_min: number}>(`
    SELECT active,species_allowed,default_duration_min FROM grooming.service WHERE tenant_id=$1 AND id=$2 FOR SHARE`,
  [tenant, input.service_id]);
  const offering = found(spec, 'Grooming service');
  if (!offering.active && currentService !== input.service_id) throw new BadRequestException('Select an active grooming service.');
  if (offering.species_allowed && offering.species_allowed.toLowerCase() !== pet.species.trim().toLowerCase()) {
    throw new BadRequestException('The grooming service is not offered for this patient’s species.');
  }
  const { rowCount } = await db.query(`SELECT 1 FROM identity.staff
    WHERE (tenant_id,location_id,id)=($1,$2,$3) AND active FOR SHARE`, [...scope, input.groomer_staff_id]);
  if (!rowCount) throw new BadRequestException('Select an active staff member as groomer.');
  return { clientId: pet.client_id, start: await localStart(db, input.date, input.time),
    duration: input.duration_min ?? offering.default_duration_min };
}

@Controller('grooming')
export class GroomingController {
  @RequirePermission('boarding.read')
  @Get('services')
  async services() {
    return (await pool.query(`SELECT ${serviceFields} FROM grooming.service WHERE tenant_id=$1 ORDER BY active DESC,name`, [tenant])).rows;
  }

  @RequirePermission('schedules.manage')
  @Post('services')
  addService(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    return this.saveService(user.id, raw);
  }

  @RequirePermission('schedules.manage')
  @Patch('services/:serviceId')
  editService(@CurrentUser() user: AuthUser, @Param('serviceId') key: string, @Body() raw: unknown) {
    return this.saveService(user.id, raw, parse(id, key));
  }

  private saveService(actor: string, raw: unknown, serviceId?: string) {
    const input = serviceId ? parse(service.partial(), raw) : parse(createService, raw);
    const args = [tenant, input.name, input.description, input.default_duration_min, input.price_minor, input.species_allowed, input.notes, input.active];
    return transaction(async db => {
      const { rows } = serviceId ? await db.query(`UPDATE grooming.service SET name=COALESCE($2,name),
        description=COALESCE($3,description),default_duration_min=COALESCE($4,default_duration_min),price_minor=COALESCE($5,price_minor),
        species_allowed=COALESCE($6,species_allowed),notes=COALESCE($7,notes),active=COALESCE($8,active)
        WHERE tenant_id=$1 AND id=$9 RETURNING ${serviceFields}`, [...args, serviceId])
        : await db.query(`INSERT INTO grooming.service
          (tenant_id,name,description,default_duration_min,price_minor,species_allowed,notes,active)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${serviceFields}`, args);
      const row = found(rows[0], 'Grooming service');
      await audit(db, actor, serviceId ? 'grooming.service_updated' : 'grooming.service_created', row.id, { subjectType: 'grooming_service' });
      return row;
    }).catch(groomingConflict);
  }

  @RequirePermission('boarding.read')
  @Get('appointments')
  async day(@Query('date') raw: string) {
    const day = parse(date, raw);
    return (await pool.query(`SELECT a.id,a.patient_id,a.client_id,a.groomer_staff_id,a.service_id,a.starts_at,a.ends_at,
      a.status,a.version,a.pickup_ready_at,a.picked_up_at,a.cancel_reason,a.coat_notes,a.style_instructions,a.special_handling,
      p.name AS patient,p.species,c.name AS client,s.name AS service,g.name AS groomer,
      to_char(a.starts_at AT TIME ZONE l.time_zone,'HH24:MI') AS local_time,
      to_char(a.ends_at AT TIME ZONE l.time_zone,'HH24:MI') AS local_end_time,
      (extract(epoch FROM a.ends_at-a.starts_at)/60)::int AS duration_min
      FROM grooming.appointment a JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
      JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
      JOIN grooming.service s ON (s.tenant_id,s.id)=(a.tenant_id,a.service_id)
      JOIN identity.staff g ON (g.tenant_id,g.location_id,g.id)=(a.tenant_id,a.location_id,a.groomer_staff_id)
      JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
      WHERE (a.tenant_id,a.location_id)=($1,$2)
        AND a.starts_at >= ($3::date::timestamp AT TIME ZONE l.time_zone)
        AND a.starts_at < (($3::date+1)::timestamp AT TIME ZONE l.time_zone)
      ORDER BY a.starts_at,p.name`, [...scope, day])).rows;
  }

  @RequirePermission('boarding.manage')
  @Get('groomers')
  async groomers() {
    return (await pool.query(`SELECT id,name FROM identity.staff
      WHERE (tenant_id,location_id)=($1,$2) AND active ORDER BY name`, scope)).rows;
  }

  @RequirePermission('boarding.manage')
  @Post('appointments')
  book(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(booking, raw);
    return transaction(async db => {
      const details = await bookingDetails(db, input);
      const { rows: [row] } = await db.query(`INSERT INTO grooming.appointment
        (tenant_id,location_id,client_id,patient_id,groomer_staff_id,service_id,starts_at,ends_at,coat_notes,style_instructions,special_handling)
        VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$7::timestamptz+make_interval(mins=>$8),$9,$10,$11)
        RETURNING ${appointmentFields}`, [...scope, details.clientId, input.patient_id, input.groomer_staff_id, input.service_id,
        details.start, details.duration, input.coat_notes, input.style_instructions, input.special_handling]);
      await audit(db, user.id, 'grooming.booked', row.id, { subjectType: 'grooming_appointment' });
      return row;
    }).catch(groomingConflict);
  }

  @RequirePermission('boarding.manage')
  @Patch('appointments/:appointmentId')
  edit(@CurrentUser() user: AuthUser, @Param('appointmentId') key: string, @Body() raw: unknown) {
    const appointmentId = parse(id, key);
    const input = parse(editBooking, raw);
    return transaction(async db => {
      const { rows: [current] } = await db.query(`SELECT status,version,service_id,patient_id FROM grooming.appointment
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, appointmentId]);
      const row = found(current, 'Grooming appointment');
      if (row.status !== 'scheduled' || row.version !== input.version) {
        throw new ConflictException('Only unchanged, scheduled grooming appointments can be edited. Refresh the board.');
      }
      if (row.patient_id !== input.patient_id) throw new BadRequestException('Cancel and rebook to change the patient.');
      const details = await bookingDetails(db, input, row.service_id);
      const { rows: [updated] } = await db.query(`UPDATE grooming.appointment SET groomer_staff_id=$4,service_id=$5,
        starts_at=$6::timestamptz,ends_at=$6::timestamptz+make_interval(mins=>$7),coat_notes=$8,style_instructions=$9,
        special_handling=$10,version=version+1 WHERE (tenant_id,location_id,id)=($1,$2,$3) AND version=$11
        RETURNING ${appointmentFields}`, [...scope, appointmentId, input.groomer_staff_id, input.service_id,
        details.start, details.duration, input.coat_notes, input.style_instructions, input.special_handling, input.version]);
      if (!updated) throw new ConflictException('This grooming appointment changed. Refresh the board.');
      await audit(db, user.id, 'grooming.updated', appointmentId, { subjectType: 'grooming_appointment' });
      return updated;
    }).catch(groomingConflict);
  }

  @RequirePermission('boarding.manage')
  @Post('appointments/:appointmentId/status')
  @HttpCode(200)
  transition(@CurrentUser() user: AuthUser, @Param('appointmentId') key: string, @Body() raw: unknown) {
    const appointmentId = parse(id, key);
    const input = parse(statusChange, raw);
    return transaction(async db => {
      const { rows: [existing] } = await db.query<{ status: typeof steps[number] | 'cancelled'; version: number }>(`
        SELECT status,version FROM grooming.appointment WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, appointmentId]);
      const current = found(existing, 'Grooming appointment');
      if (current.version !== input.version) throw new ConflictException('This grooming appointment changed. Refresh the board.');
      if (current.status === 'cancelled' || current.status === 'picked_up'
        || (input.status !== 'cancelled' && steps[steps.indexOf(current.status) + 1] !== input.status)) {
        throw new ConflictException('That status change is not available for this grooming appointment.');
      }
      const reason = input.status === 'cancelled' ? input.cancel_reason : '';
      const { rows: [row] } = await db.query(`UPDATE grooming.appointment
        SET status=$4,version=version+1,cancel_reason=$5,
          pickup_ready_at=CASE WHEN $4='ready_for_pickup' THEN now() ELSE pickup_ready_at END,
          picked_up_at=CASE WHEN $4='picked_up' THEN now() ELSE picked_up_at END
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${appointmentFields}`, [...scope, appointmentId, input.status, reason]);
      await audit(db, user.id, 'grooming.' + input.status, appointmentId, { subjectType: 'grooming_appointment', reason });
      return row;
    });
  }
}
