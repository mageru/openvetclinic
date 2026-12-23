import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Param, Patch, Post, Put } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequireAnyPermission, type AuthUser } from './auth.js';
import { closureWindow, eligibleProviderGroups, lockClinicSettings, requiredEquipment } from './clinic-availability.js';
import { audit, location, scope, tenant, transaction } from './db.js';
import { localStart, publishBoardChange } from './scheduling.js';
import { date, found, id, parse, required, text } from './validation.js';

const time = z.iso.time({ precision: -1 });
const duration = z.number().int().min(5).max(480);
const hoursSchema = z.object({
  hours: z.array(z.object({
    weekday: z.number().int().min(0).max(6), is_closed: z.boolean(),
    open_time: time, close_time: time,
  }).refine(row => row.is_closed || row.open_time < row.close_time, {
    message: 'Closing time must be later than opening time.',
  })).length(7).refine(rows => new Set(rows.map(row => row.weekday)).size === 7, {
    message: 'Provide opening hours for each weekday exactly once.',
  }),
});
const closureSchema = z.object({
  closure_date: date, all_day: z.boolean().default(true), start_time: time.nullish(), end_time: time.nullish(),
  reason: required(300),
}).refine(row => row.all_day ? !row.start_time && !row.end_time : row.start_time && row.end_time && row.start_time < row.end_time, {
  message: 'For a partial-day closure, enter a start and later end time. For an all-day closure, leave times blank.',
});
const resourceFields = z.object({
  name: required(100), kind: z.enum(['room', 'equipment']), category: required(60),
  active: z.boolean(), notes: text(500),
});
const resourceCreate = resourceFields.extend({
  category: resourceFields.shape.category.default('exam'),
  active: resourceFields.shape.active.default(true),
  notes: resourceFields.shape.notes.default(''),
});
const typeId = required(40);
const onlineTypeFields = {
  is_telemedicine: z.boolean(),
  online_bookable: z.boolean(),
  online_allow_new_clients: z.boolean(),
  online_lead_time_hours: z.number().int().min(0).max(168),
  online_max_days_ahead: z.number().int().min(1).max(180),
  online_deposit_cents: z.number().int().min(0).max(2147483647),
  online_provider_ids: z.array(id).max(100),
};
const appointmentTypeFields = z.object({
  name: required(100), duration_minutes: duration, provider_role: z.enum(['veterinarian', 'technician']),
  requires_technician: z.boolean(), color: z.string().regex(/^#[0-9a-f]{6}$/i),
  is_procedure: z.boolean(), required_room_category: required(60).nullable(),
  required_equipment_ids: z.array(id).max(100), active: z.boolean(),
  eligible_provider_ids: z.array(id).max(100),
  ...onlineTypeFields,
});
const appointmentTypeCreate = appointmentTypeFields.extend({
  id: typeId,
  provider_role: appointmentTypeFields.shape.provider_role.default('veterinarian'),
  requires_technician: appointmentTypeFields.shape.requires_technician.default(false),
  color: appointmentTypeFields.shape.color.default('#286348'),
  is_procedure: appointmentTypeFields.shape.is_procedure.default(false),
  required_room_category: appointmentTypeFields.shape.required_room_category.default(null),
  required_equipment_ids: appointmentTypeFields.shape.required_equipment_ids.default([]),
  eligible_provider_ids: appointmentTypeFields.shape.eligible_provider_ids.default([]),
  active: appointmentTypeFields.shape.active.default(true),
  is_telemedicine: onlineTypeFields.is_telemedicine.default(false),
  online_bookable: onlineTypeFields.online_bookable.default(false),
  online_allow_new_clients: onlineTypeFields.online_allow_new_clients.default(true),
  online_lead_time_hours: onlineTypeFields.online_lead_time_hours.default(2),
  online_max_days_ahead: onlineTypeFields.online_max_days_ahead.default(30),
  online_deposit_cents: onlineTypeFields.online_deposit_cents.default(0),
  online_provider_ids: onlineTypeFields.online_provider_ids.default([]),
});
type AppointmentType = z.output<typeof appointmentTypeCreate>;
type Resource = z.output<typeof resourceFields>;
const clinicTypes = `SELECT t.id,t.name,t.duration_minutes,t.provider_role,t.requires_technician,t.color,t.is_procedure,
  t.required_room_category,t.active,${requiredEquipment},t.is_telemedicine,t.online_bookable,t.online_allow_new_clients,
  t.online_lead_time_hours,t.online_max_days_ahead,t.online_deposit_cents,
  ${eligibleProviderGroups},
  ARRAY(SELECT provider_id FROM scheduling.appointment_type_provider
    WHERE (tenant_id,location_id,type_id)=(t.tenant_id,$2,t.id) ORDER BY provider_id) AS online_provider_ids
  FROM scheduling.appointment_type t WHERE t.tenant_id=$1`;
const typeValues = (type: AppointmentType) => [
  tenant, type.id, type.name, type.duration_minutes, type.provider_role, type.requires_technician,
  type.color, type.is_procedure, type.required_room_category, type.active, type.is_telemedicine,
  type.online_bookable, type.online_allow_new_clients, type.online_lead_time_hours,
  type.online_max_days_ahead, type.online_deposit_cents,
];
const hoursQuery = `SELECT weekday,is_closed,to_char(open_time,'HH24:MI') AS open_time,to_char(close_time,'HH24:MI') AS close_time
  FROM scheduling.clinic_hours WHERE (tenant_id,location_id)=($1,$2) ORDER BY weekday`;
const closureFields = `id,closure_date::text,all_day,to_char(start_time,'HH24:MI') AS start_time,
  to_char(end_time,'HH24:MI') AS end_time,reason,created_at`;
const resourceColumns = 'id,name,kind,category,active,notes,created_at';

function clinicSettingsConflict(error: unknown): never {
  const { constraint } = error as { constraint?: string };
  if (constraint === 'resource_location_name') throw new ConflictException('A resource with that name already exists.');
  if (constraint === 'appointment_type_pkey') throw new ConflictException('An appointment type with that ID already exists.');
  throw error;
}

async function saveTypeEquipment(db: PoolClient, type: AppointmentType, validate: boolean) {
  const ids = [...new Set(type.required_equipment_ids.map(value => value.toLowerCase()))];
  if (validate && ids.length) {
    const { rowCount } = await db.query(`SELECT id FROM scheduling.resource
      WHERE (tenant_id,location_id)=($1,$2) AND id=ANY($3::uuid[]) AND kind='equipment' AND active`, [...scope, ids]);
    if (rowCount !== ids.length) throw new BadRequestException('Select active equipment for the appointment type.');
  }
  await db.query(`DELETE FROM scheduling.appointment_type_equipment
    WHERE (tenant_id,location_id,type_id)=($1,$2,$3) AND NOT (resource_id=ANY($4::uuid[]))`, [...scope, type.id, ids]);
  if (ids.length) await db.query(`INSERT INTO scheduling.appointment_type_equipment (tenant_id,location_id,type_id,resource_id)
    SELECT $1,$2,$3,resource_id FROM unnest($4::uuid[]) resource_id ON CONFLICT DO NOTHING`, [...scope, type.id, ids]);
}

async function saveTypeProviders(db: PoolClient, type: AppointmentType) {
  const ids = [...new Set(type.online_provider_ids.map(value => value.toLowerCase()))];
  if (ids.length) {
    const { rowCount } = await db.query(`SELECT id FROM identity.staff
      WHERE (tenant_id,location_id)=($1,$2) AND id=ANY($3::uuid[]) AND role=$4 AND active`,
    [...scope, ids, type.provider_role]);
    if (rowCount !== ids.length) throw new BadRequestException('Select active online providers with the required role.');
  }
  await db.query(`DELETE FROM scheduling.appointment_type_provider
    WHERE (tenant_id,location_id,type_id)=($1,$2,$3)`, [...scope, type.id]);
  await db.query(`INSERT INTO scheduling.appointment_type_provider (tenant_id,location_id,type_id,provider_id)
    SELECT $1,$2,$3,provider_id FROM unnest($4::uuid[]) provider_id`, [...scope, type.id, ids]);
}

async function saveEligibleProviders(db: PoolClient, type: AppointmentType) {
  const ids = [...new Set(type.eligible_provider_ids.map(value => value.toLowerCase()))];
  if (ids.length) {
    const { rows } = await db.query<{ role: string }>(`SELECT role FROM identity.staff
      WHERE (tenant_id,location_id)=($1,$2) AND id=ANY($3::uuid[]) AND role IN ($4,'technician') AND active`,
    [...scope, ids, type.provider_role]);
    if (rows.length !== ids.length) throw new BadRequestException('Select active eligible staff with the required provider role or technician role.');
    if (!rows.some(staff => staff.role === type.provider_role)) {
      throw new BadRequestException('Select at least one active eligible staff member with the required primary provider role.');
    }
    if (type.provider_role === 'technician' && type.requires_technician && rows.length < 2) {
      throw new BadRequestException('Select at least two distinct active eligible technicians for the primary and assisting roles.');
    }
  }
  await db.query(`DELETE FROM scheduling.appointment_type_eligible_provider
    WHERE (tenant_id,location_id,type_id)=($1,$2,$3)`, [...scope, type.id]);
  await db.query(`INSERT INTO scheduling.appointment_type_eligible_provider (tenant_id,location_id,type_id,staff_id)
    SELECT $1,$2,$3,staff_id FROM unnest($4::uuid[]) staff_id`, [...scope, type.id, ids]);
}

@Controller('clinic-settings')
export class ClinicSettingsController {
  @RequireAnyPermission('appointments.read', 'schedules.read', 'branding.manage')
  @Get()
  list() {
    return transaction(async db => {
      await lockClinicSettings(db);
      const { rows: hours } = await db.query(hoursQuery, scope);
      const { rows: closures } = await db.query(`SELECT ${closureFields} FROM scheduling.clinic_closure
        WHERE (tenant_id,location_id)=($1,$2) ORDER BY closure_date,start_time,id`, scope);
      const { rows: resources } = await db.query(`SELECT ${resourceColumns} FROM scheduling.resource
        WHERE (tenant_id,location_id)=($1,$2) ORDER BY kind,name,id`, scope);
      const { rows: appointment_types } = await db.query(clinicTypes + ' ORDER BY t.name,t.id', scope);
      const { rows: online_staff } = await db.query(`SELECT id,name,role,active FROM identity.staff
        WHERE (tenant_id,location_id)=($1,$2) AND role IN ('veterinarian','technician') ORDER BY name,id`, scope);
      return { hours, closures, resources, appointment_types, online_staff };
    });
  }

  @RequireAnyPermission('branding.manage', 'schedules.manage')
  @Put('hours')
  hours(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const { hours } = parse(hoursSchema, raw);
    return transaction(async db => {
      await lockClinicSettings(db, true);
      await db.query(`INSERT INTO scheduling.clinic_hours (tenant_id,location_id,weekday,is_closed,open_time,close_time)
        SELECT $1,$2,weekday,is_closed,open_time,close_time
        FROM jsonb_to_recordset($3) AS h(weekday smallint,is_closed boolean,open_time time,close_time time)
        ON CONFLICT (tenant_id,location_id,weekday) DO UPDATE SET
          is_closed=EXCLUDED.is_closed,open_time=EXCLUDED.open_time,close_time=EXCLUDED.close_time`,
      [...scope, JSON.stringify(hours)]);
      await audit(db, user.id, 'clinic.hours.updated', location, { subjectType: 'location' });
      return { hours: (await db.query(hoursQuery, scope)).rows };
    });
  }

  @RequireAnyPermission('branding.manage', 'schedules.manage')
  @Post('closures')
  addClosure(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(closureSchema, raw);
    return transaction(async db => {
      await lockClinicSettings(db, true);
      if (input.start_time && input.end_time) {
        await localStart(db, input.closure_date, input.start_time);
        await localStart(db, input.closure_date, input.end_time);
      }
      const { rows: [closure] } = await db.query(`INSERT INTO scheduling.clinic_closure
        (tenant_id,location_id,closure_date,all_day,start_time,end_time,reason)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${closureFields}`,
      [...scope, input.closure_date, input.all_day, input.start_time ?? null, input.end_time ?? null, input.reason]);
      const { rows: flagged_appointments } = await db.query(`UPDATE scheduling.appointment a
        SET needs_scheduling_review=true,scheduling_review_note=$4,version=a.version+1
        FROM scheduling.clinic_closure c
        JOIN identity.location l ON (l.tenant_id,l.id)=(c.tenant_id,c.location_id)
        WHERE (c.tenant_id,c.location_id,c.id)=($1,$2,$3) AND (a.tenant_id,a.location_id)=($1,$2)
          AND a.status IN ('booked','confirmed') AND tstzrange(a.starts_at,a.ends_at) && ${closureWindow}
        RETURNING a.id,a.version`,
      [...scope, closure.id, `Clinic closure on ${input.closure_date}: ${input.reason}. Review or reschedule this appointment.`]);
      await audit(db, user.id, 'clinic.closure.created', closure.id, {
        subjectType: 'clinic_closure', reason: input.reason, metadata: { flagged_appointments: flagged_appointments.map(row => row.id) },
      });
      if (flagged_appointments.length) await publishBoardChange(db);
      return { ...closure, flagged_appointments };
    });
  }

  @RequireAnyPermission('branding.manage', 'schedules.manage')
  @Delete('closures/:id')
  removeClosure(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const closureId = parse(id, rawId);
    return transaction(async db => {
      await lockClinicSettings(db, true);
      const { rows: [closure] } = await db.query(`DELETE FROM scheduling.clinic_closure
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING reason`, [...scope, closureId]);
      await audit(db, user.id, 'clinic.closure.deleted', closureId, {
        subjectType: 'clinic_closure', reason: found(closure, 'Clinic closure').reason,
      });
      return { deleted: true };
    });
  }

  @RequireAnyPermission('branding.manage', 'schedules.manage')
  @Post('resources')
  addResource(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(resourceCreate, raw);
    return transaction(async db => {
      await lockClinicSettings(db, true);
      const { rows: [resource] } = await db.query(`INSERT INTO scheduling.resource
        (tenant_id,location_id,name,kind,category,active,notes) VALUES ($1,$2,$3,$4,$5,$6,$7)
        RETURNING ${resourceColumns}`, [...scope, input.name, input.kind, input.category, input.active, input.notes]);
      await audit(db, user.id, 'clinic.resource.created', resource.id, { subjectType: 'resource' });
      return resource;
    }).catch(clinicSettingsConflict);
  }

  @RequireAnyPermission('branding.manage', 'schedules.manage')
  @Patch('resources/:id')
  updateResource(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const resourceId = parse(id, rawId);
    const input = parse(resourceFields.partial(), raw);
    return transaction(async db => {
      await lockClinicSettings(db, true);
      const params = [...scope, resourceId];
      const { rows: [current] } = await db.query<Resource>(`SELECT ${resourceColumns} FROM scheduling.resource
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, params);
      const next = { ...found(current, 'Resource'), ...input };
      if (current.kind !== next.kind) {
        const { rows: [{ in_use }] } = await db.query(`SELECT
          EXISTS (SELECT FROM scheduling.appointment WHERE (tenant_id,location_id,room_id)=($1,$2,$3)) OR
          EXISTS (SELECT FROM scheduling.appointment_resource WHERE (tenant_id,location_id,resource_id)=($1,$2,$3)) OR
          EXISTS (SELECT FROM scheduling.appointment_type_equipment WHERE (tenant_id,location_id,resource_id)=($1,$2,$3)) AS in_use`, params);
        if (in_use) throw new ConflictException('A resource assigned to appointments or appointment types cannot change kind.');
      }
      const { rows: [resource] } = await db.query(`UPDATE scheduling.resource SET name=$4,kind=$5,category=$6,active=$7,notes=$8
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${resourceColumns}`,
      [...params, next.name, next.kind, next.category, next.active, next.notes]);
      await audit(db, user.id, 'clinic.resource.updated', resource.id, { subjectType: 'resource' });
      return resource;
    }).catch(clinicSettingsConflict);
  }

  @RequireAnyPermission('branding.manage', 'schedules.manage')
  @Post('appointment-types')
  addType(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(appointmentTypeCreate, raw);
    return transaction(async db => {
      await lockClinicSettings(db, true);
      await db.query(`INSERT INTO scheduling.appointment_type
        (tenant_id,id,name,duration_minutes,provider_role,requires_technician,color,is_procedure,required_room_category,active,
          is_telemedicine,online_bookable,online_allow_new_clients,online_lead_time_hours,online_max_days_ahead,online_deposit_cents)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`, typeValues(input));
      await saveTypeEquipment(db, input, true);
      await saveTypeProviders(db, input);
      await saveEligibleProviders(db, input);
      await audit(db, user.id, 'clinic.appointment_type.created', location, {
        subjectType: 'location', metadata: { appointment_type_id: input.id },
      });
      return (await db.query(clinicTypes + ' AND t.id=$3', [...scope, input.id])).rows[0];
    }).catch(clinicSettingsConflict);
  }

  @RequireAnyPermission('branding.manage', 'schedules.manage')
  @Patch('appointment-types/:id')
  updateType(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const appointmentTypeId = parse(typeId, rawId);
    const input = parse(appointmentTypeFields.partial(), raw);
    return transaction(async db => {
      await lockClinicSettings(db, true);
      const { rows: [current] } = await db.query<AppointmentType>(clinicTypes + ' AND t.id=$3', [...scope, appointmentTypeId]);
      const next = { ...found(current, 'Appointment type'), ...input };
      await db.query(`UPDATE scheduling.appointment_type SET
        name=$3,duration_minutes=$4,provider_role=$5,requires_technician=$6,color=$7,is_procedure=$8,required_room_category=$9,active=$10,
        is_telemedicine=$11,online_bookable=$12,online_allow_new_clients=$13,online_lead_time_hours=$14,
        online_max_days_ahead=$15,online_deposit_cents=$16 WHERE (tenant_id,id)=($1,$2)`, typeValues(next));
      if (input.required_equipment_ids !== undefined) await saveTypeEquipment(db, next, true);
      if (input.online_provider_ids !== undefined || input.provider_role !== undefined && input.provider_role !== current.provider_role) {
        await saveTypeProviders(db, next);
      }
      if (input.eligible_provider_ids !== undefined || next.provider_role !== current.provider_role ||
          next.provider_role === 'technician' && next.requires_technician && !current.requires_technician) {
        await saveEligibleProviders(db, next);
      }
      await audit(db, user.id, 'clinic.appointment_type.updated', location, {
        subjectType: 'location', metadata: { appointment_type_id: appointmentTypeId },
      });
      return (await db.query(clinicTypes + ' AND t.id=$3', [...scope, appointmentTypeId])).rows[0];
    });
  }
}
