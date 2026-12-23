import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { weekday, weekdayIndex } from './coverage-rules.js';
import { audit, pool, scope, transaction } from './db.js';
import { addDays, flagAffectedAppointments, shiftConflict } from './roster.js';
import { notifyShift } from './shift-notifications.js';
import { date, found, id, parse, required, text } from './validation.js';

export const shiftTime = z.iso.time({ precision: -1 });
const workKind = z.enum(['shift', 'on_call']);
const slotSchema = z.object({
  week_index: z.number().int().min(0).max(7), weekday, start_time: shiftTime, end_time: shiftTime,
  kind: workKind.default('shift'), notes: text(300).default(''),
}).refine(slot => slot.end_time > slot.start_time, 'End time must be after start time.');
const templateFields = z.object({
  name: required(100), cycle_weeks: z.number().int().min(1).max(8),
  notes: text(300), active: z.boolean(), slots: z.array(slotSchema).min(1).max(224),
});
const createTemplate = templateFields.extend({ notes: text(300).default(''), active: z.boolean().default(true) });
type Template = z.output<typeof templateFields> & { id: string };
const applySchema = z.object({ staff_id: id.transform(value => value.toLowerCase()), start_date: date, weeks: z.number().int().min(1).max(12) });

async function templates(db: typeof pool | PoolClient, templateId: string | null = null) {
  const { rows } = await db.query<Template>(`SELECT t.id, t.name, t.cycle_weeks, t.notes, t.active,
    COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'week_index',s.week_index,'weekday',s.weekday,'start_time',to_char(s.start_time,'HH24:MI'),
      'end_time',to_char(s.end_time,'HH24:MI'),'kind',s.kind,'notes',s.notes)
      ORDER BY s.week_index,s.weekday,s.start_time)
      FROM scheduling.shift_rotation_slot s WHERE (s.tenant_id,s.location_id,s.template_id)=(t.tenant_id,t.location_id,t.id)),
      '[]'::jsonb) AS slots
    FROM scheduling.shift_rotation_template t
    WHERE (t.tenant_id,t.location_id)=($1,$2) AND ($3::uuid IS NULL OR t.id=$3) ORDER BY t.name,t.id`,
    [...scope, templateId]);
  return rows;
}

async function writeSlots(db: PoolClient, templateId: string, input: z.output<typeof templateFields>) {
  const slots = [...input.slots].sort((a, b) => a.start_time.localeCompare(b.start_time));
  const ends = new Map<number, string>();
  for (const slot of slots) {
    if (slot.week_index >= input.cycle_weeks) throw new BadRequestException('Every slot must fall within the rotation cycle.');
    const key = slot.week_index * 7 + slot.weekday;
    if (slot.start_time < (ends.get(key) ?? '')) throw new BadRequestException('Rotation slots cannot overlap within the same day.');
    ends.set(key, slot.end_time);
  }
  await db.query(`DELETE FROM scheduling.shift_rotation_slot WHERE (tenant_id,location_id,template_id)=($1,$2,$3)`, [...scope, templateId]);
  await db.query(`INSERT INTO scheduling.shift_rotation_slot
    (tenant_id,location_id,template_id,week_index,weekday,start_time,end_time,kind,notes)
    SELECT $1,$2,$3,s.* FROM jsonb_to_recordset($4::jsonb) AS s
      (week_index smallint,weekday smallint,start_time time,end_time time,kind text,notes text)`,
    [...scope, templateId, JSON.stringify(input.slots)]);
}

export async function lockSchedulingStaff(db: PoolClient, staffIds: string[]) {
  const { rows } = await db.query<{ id: string; name: string; active: boolean }>(
    `SELECT id,name,active FROM identity.staff WHERE (tenant_id,location_id)=($1,$2)
      AND id=ANY($3::uuid[]) ORDER BY id FOR UPDATE`, [...scope, staffIds]);
  return new Map(rows.map(staff => [staff.id, staff]));
}

export function activeSchedulingStaff(staff: { id: string; name: string; active: boolean } | undefined) {
  const member = found(staff, 'Staff member');
  if (!member.active) throw new BadRequestException('Cannot schedule shifts for an inactive staff member.');
  return member;
}

export async function insertRotatedShift(db: PoolClient, staffId: string, day: string, input: {
  start_time: string; end_time: string; kind: z.output<typeof workKind>; notes: string;
}) {
  const { rows: [shift] } = await db.query<{ id: string }>(`INSERT INTO scheduling.staff_shift
    (tenant_id,location_id,staff_id,shift_date,start_time,end_time,kind,notes)
    SELECT $1,$2,$3,$4::date,$5::time,$6::time,$7,$8
    WHERE NOT EXISTS (
      SELECT 1 FROM scheduling.staff_shift
      WHERE (tenant_id,location_id,staff_id,shift_date)=($1,$2,$3,$4::date)
        AND kind IN ('shift','on_call','time_off') AND start_time < $6::time AND end_time > $5::time
    ) RETURNING id`, [...scope, staffId, day, input.start_time, input.end_time, input.kind, input.notes]);
  return shift;
}

@Controller('staff-rotations')
export class StaffRotationsController {
  @RequirePermission('schedules.read')
  @Get()
  async list() {
    return { templates: await templates(pool) };
  }

  @RequirePermission('schedules.manage')
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(createTemplate, raw);
    return transaction(async db => {
      const { rows: [template] } = await db.query<{ id: string }>(`INSERT INTO scheduling.shift_rotation_template
        (tenant_id,location_id,name,cycle_weeks,notes,active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [...scope, input.name, input.cycle_weeks, input.notes, input.active]);
      await writeSlots(db, template.id, input);
      await audit(db, user.id, 'shift_rotation.created', template.id);
      return (await templates(db, template.id))[0];
    });
  }

  @RequirePermission('schedules.manage')
  @Patch(':id')
  async update(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const templateId = parse(id, rawId);
    const changes = parse(templateFields.partial(), raw);
    return transaction(async db => {
      await db.query(`SELECT id FROM scheduling.shift_rotation_template WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`,
        [...scope, templateId]);
      const input = { ...found((await templates(db, templateId))[0], 'Shift rotation'), ...changes };
      await db.query(`UPDATE scheduling.shift_rotation_template SET name=$4,cycle_weeks=$5,notes=$6,active=$7
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, templateId, input.name, input.cycle_weeks, input.notes, input.active]);
      await writeSlots(db, templateId, input);
      await audit(db, user.id, 'shift_rotation.updated', templateId);
      return (await templates(db, templateId))[0];
    });
  }

  @RequirePermission('schedules.manage')
  @Delete(':id')
  async remove(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const templateId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [template] } = await db.query(`DELETE FROM scheduling.shift_rotation_template
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id`, [...scope, templateId]);
      found(template, 'Shift rotation');
      await audit(db, user.id, 'shift_rotation.deleted', templateId);
      return { deleted: true };
    });
  }

  @RequirePermission('schedules.manage')
  @Post(':id/apply')
  async apply(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const templateId = parse(id, rawId);
    const input = parse(applySchema, raw);
    return transaction(async db => {
      const template = found((await templates(db, templateId))[0], 'Shift rotation');
      if (!template.active) throw new BadRequestException('Cannot apply an inactive shift rotation.');
      const staff = activeSchedulingStaff((await lockSchedulingStaff(db, [input.staff_id])).get(input.staff_id));
      const startWeekday = weekdayIndex(input.start_date);
      let created = 0;
      let skipped = 0;
      const affectedDays = new Set<string>();
      for (let week = 0; week < input.weeks; week++) {
        for (const slot of template.slots.filter(slot => slot.week_index === week % template.cycle_weeks)) {
          const day = addDays(input.start_date, week * 7 + (slot.weekday - startWeekday + 7) % 7);
          const shift = await insertRotatedShift(db, staff.id, day, { ...slot, notes: slot.notes || template.notes });
          if (!shift) { skipped++; continue; }
          created++;
          affectedDays.add(day);
          await audit(db, user.id, 'staff_shift.created', shift.id);
          await notifyShift(db, user.id, staff.id, shift.id, day, 'shift_created', 'Rotation entry added',
            `${template.name}: ${slot.kind === 'on_call' ? 'on call' : 'shift'} on ${day}, ${slot.start_time}–${slot.end_time}.`);
        }
      }
      const flagged_appointments = [];
      for (const day of affectedDays) {
        flagged_appointments.push(...await flagAffectedAppointments(db, staff.id, staff.name, day, user.id));
      }
      await audit(db, user.id, 'shift_rotation.applied', templateId, { metadata: { staff_id: staff.id, created, skipped } });
      return { created, skipped, flagged_appointments };
    }).catch(shiftConflict);
  }
}
