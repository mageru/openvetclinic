import { Body, ConflictException, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { found, id, parse, required } from './validation.js';

const defaults = { late_cancel_window_hours: 24, no_show_fee_cents: 0, late_cancel_fee_cents: 0 };
const fee = z.number().int().min(0).max(2147483647);
const policy = z.object({
  late_cancel_window_hours: z.number().int().min(0).max(168), no_show_fee_cents: fee, late_cancel_fee_cents: fee,
});

export async function recordAttendance(db: PoolClient, appointmentId: string, status: 'no_show' | 'cancelled',
  actorId: string | null, waive = false, reason = '') {
  const { rows: [event] } = await db.query(`
    INSERT INTO scheduling.attendance_event (tenant_id, location_id, client_id, patient_id, appointment_id,
      kind, occurred_at, hours_before_start, fee_cents, fee_status, waive_reason, recorded_by)
    SELECT a.tenant_id,a.location_id,a.client_id,a.patient_id,a.id,
      CASE WHEN $4='no_show' THEN 'no_show' ELSE 'late_cancel' END,
      a.status_at,GREATEST(-999999.99,LEAST(999999.99,hours)),fee,
      CASE WHEN fee=0 THEN 'none' WHEN $6::boolean THEN 'waived' ELSE 'assessed' END,
      CASE WHEN fee>0 AND $6 THEN $7 ELSE '' END,$5
    FROM scheduling.appointment a
    LEFT JOIN scheduling.attendance_policy p USING (tenant_id,location_id)
    CROSS JOIN LATERAL (SELECT EXTRACT(EPOCH FROM a.starts_at-a.status_at)/3600 AS hours,
      CASE WHEN $4='no_show' THEN COALESCE(p.no_show_fee_cents,0) ELSE COALESCE(p.late_cancel_fee_cents,0) END AS fee) calc
    WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3)
      AND CASE WHEN $4='no_show' THEN hours<=0
        ELSE COALESCE(p.late_cancel_window_hours,$8)>0 AND hours BETWEEN 0 AND COALESCE(p.late_cancel_window_hours,$8) END
    ON CONFLICT (tenant_id,location_id,appointment_id,kind) DO NOTHING RETURNING id,kind,fee_cents,fee_status`,
  [...scope, appointmentId, status, actorId, waive, reason, defaults.late_cancel_window_hours]);
  if (event) await audit(db, actorId, 'attendance.recorded', event.id, {
    subjectType: 'attendance_event', metadata: { appointment_id: appointmentId, ...event },
  });
}

const events = `SELECT e.id,e.client_id,e.patient_id,e.appointment_id,e.kind,e.occurred_at,
  e.hours_before_start::float8,e.fee_cents,e.fee_status,e.waive_reason,p.name AS patient,c.name AS client
  FROM scheduling.attendance_event e
  JOIN registry.patient p ON (p.tenant_id,p.id)=(e.tenant_id,e.patient_id)
  JOIN registry.client c ON (c.tenant_id,c.id)=(e.tenant_id,e.client_id)
  WHERE (e.tenant_id,e.location_id)=($1,$2) AND ($3::uuid IS NULL OR e.client_id=$3)
  ORDER BY e.occurred_at DESC,e.id DESC`;

@Controller('attendance')
export class AttendanceController {
  @RequirePermission('appointments.read')
  @Get('policy')
  async policy() {
    const { rows: [row] } = await pool.query(`SELECT late_cancel_window_hours,no_show_fee_cents,late_cancel_fee_cents
      FROM scheduling.attendance_policy WHERE (tenant_id,location_id)=($1,$2)`, scope);
    return row ?? defaults;
  }

  @RequirePermission('reminders.manage')
  @Put('policy')
  updatePolicy(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(policy, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`INSERT INTO scheduling.attendance_policy
        (tenant_id,location_id,late_cancel_window_hours,no_show_fee_cents,late_cancel_fee_cents,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,location_id) DO UPDATE SET
          late_cancel_window_hours=$3,no_show_fee_cents=$4,late_cancel_fee_cents=$5,updated_by=$6,updated_at=now()
        RETURNING late_cancel_window_hours,no_show_fee_cents,late_cancel_fee_cents`,
      [...scope, input.late_cancel_window_hours, input.no_show_fee_cents, input.late_cancel_fee_cents, user.id]);
      await audit(db, user.id, 'attendance.policy.updated', user.location_id, { metadata: input });
      return row;
    });
  }

  @RequirePermission('appointments.read')
  @Get('events')
  async events(@Query('client_id') rawClient: unknown) {
    const clientId = parse(id.optional(), rawClient);
    return (await pool.query(events + ' LIMIT 200', [...scope, clientId ?? null])).rows;
  }

  @RequirePermission('appointments.read')
  @Get('clients/:clientId')
  async client(@Param('clientId') rawClient: string) {
    const clientId = parse(id, rawClient);
    found((await pool.query('SELECT id FROM registry.client WHERE (tenant_id,id)=($1,$2)', [tenant, clientId])).rows[0], 'Client');
    const { rows } = await pool.query(events, [...scope, clientId]);
    return {
      no_show_count: rows.filter(event => event.kind === 'no_show').length,
      late_cancel_count: rows.filter(event => event.kind === 'late_cancel').length,
      total_assessed_fee_cents: rows.reduce((total, event) => total + (event.fee_status === 'assessed' ? event.fee_cents : 0), 0),
      events: rows,
    };
  }

  @RequirePermission('appointments.status', 'billing.override')
  @Post('events/:eventId/waive')
  @HttpCode(200)
  waive(@CurrentUser() user: AuthUser, @Param('eventId') rawEvent: string, @Body() raw: unknown) {
    const eventId = parse(id, rawEvent);
    const { reason } = parse(z.object({ reason: required(500) }), raw);
    return transaction(async db => {
      const { rows: [event] } = await db.query(`SELECT fee_status FROM scheduling.attendance_event
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, eventId]);
      if (found(event, 'Attendance event').fee_status !== 'assessed') throw new ConflictException('Only an assessed fee can be waived.');
      const { rows: [updated] } = await db.query(`UPDATE scheduling.attendance_event
        SET fee_status='waived',waive_reason=$4 WHERE (tenant_id,location_id,id)=($1,$2,$3)
        RETURNING id,kind,fee_cents,fee_status,waive_reason`, [...scope, eventId, reason]);
      await audit(db, user.id, 'attendance.fee.waived', eventId, { subjectType: 'attendance_event', reason });
      return updated;
    });
  }
}
