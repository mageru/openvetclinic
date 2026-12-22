import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Param, Post, Query, Sse } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { interval, map, merge, Subject } from 'rxjs';
import { z } from 'zod';
import { actor, audit, pool, scope, tenant, transaction } from './db.js';
import { date, found, id, parse, required, text, version } from './validation.js';

const transitions = {
  booked: ['confirmed', 'checked_in', 'no_show', 'cancelled'],
  confirmed: ['checked_in', 'no_show', 'cancelled'],
  checked_in: ['in_room', 'with_doctor', 'cancelled'],
  in_room: ['with_doctor', 'ready_for_checkout'],
  with_doctor: ['ready_for_checkout'],
  ready_for_checkout: ['with_doctor'],
  checked_out: [], no_show: [], cancelled: [],
} as const;
type Status = keyof typeof transitions;
const booking = z.object({
  patient_id: id, provider_id: id, type_id: required(40),
  date, time: z.iso.time({ precision: -1 }), reason: required(500),
});
const change = z.object({
  version, status: z.enum(['confirmed', 'checked_in', 'in_room', 'with_doctor', 'ready_for_checkout', 'no_show', 'cancelled']),
  reason: text(500).optional(),
}).refine((value) => value.status !== 'cancelled' || value.reason, { message: 'Enter a cancellation reason.' });

const appointments = `
  SELECT a.id, a.starts_at, a.ends_at, a.reason, a.status, a.status_at, a.version,
    p.id AS patient_id, p.name AS patient, p.species, p.breed, p.alerts, c.name AS client, c.id AS client_id,
    s.name AS provider, t.name AS type,
    EXISTS (SELECT FROM clinical.visit v WHERE (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)) AS has_visit
  FROM scheduling.appointment a
  JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
  JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
  JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(a.tenant_id,a.location_id,a.provider_id)
  JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(a.tenant_id,a.type_id)
  JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
  WHERE a.tenant_id=$1 AND a.location_id=$2`;

const changes = new Subject<{ type: string; data: string }>();
export async function listenForBoardChanges() {
  const listener = await pool.connect();
  listener.on('notification', () => changes.next({ type: 'board', data: 'refresh' }));
  listener.on('error', (error: Error) => console.error('Board listener disconnected:', error.message));
  await listener.query('LISTEN ovc_board');
}

export async function publishBoardChange(db: PoolClient) {
  await db.query("SELECT pg_notify('ovc_board', '')");
}

export async function recordTransition(db: PoolClient, appointmentId: string, revision: number, status: Status, reason?: string) {
  await db.query(`INSERT INTO scheduling.transition (tenant_id, location_id, appointment_id, version, actor_id, status, reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [...scope, appointmentId, revision, actor, status, reason]);
  await audit(db, 'appointment.' + status, appointmentId);
  await publishBoardChange(db);
}

@Controller()
export class SchedulingController {
  @Get('clinic')
  async clinic() {
    const [{ rows: [clinic] }, { rows: providers }, { rows: types }] = await Promise.all([
      pool.query(`SELECT t.name, l.name AS location, l.time_zone, l.currency,
        (now() AT TIME ZONE l.time_zone)::date::text AS today
        FROM identity.location l JOIN identity.tenant t ON t.id=l.tenant_id
        WHERE l.tenant_id=$1 AND l.id=$2`, scope),
      pool.query("SELECT id, name FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND role='veterinarian' ORDER BY name", scope),
      pool.query('SELECT id, name, duration_minutes FROM scheduling.appointment_type WHERE tenant_id=$1 ORDER BY name', [tenant]),
    ]);
    return { ...found(clinic, 'Clinic'), providers, types };
  }

  @Get('appointments')
  async list(@Query('date') rawDate?: string) {
    const day = parse(date.optional(), rawDate);
    return (await pool.query(appointments + `
      AND a.starts_at >= COALESCE($3::date, (now() AT TIME ZONE l.time_zone)::date)::timestamp AT TIME ZONE l.time_zone
      AND a.starts_at < (COALESCE($3::date, (now() AT TIME ZONE l.time_zone)::date) + 1)::timestamp AT TIME ZONE l.time_zone
      ORDER BY a.starts_at, a.id`, [...scope, day])).rows;
  }

  @Get('appointments/:appointmentId')
  async appointment(@Param('appointmentId') rawId: string) {
    return found((await pool.query(appointments + ' AND a.id=$3', [...scope, parse(id, rawId)])).rows[0], 'Appointment');
  }

  @Sse('board/events')
  events() {
    return merge(changes, interval(15000).pipe(map(() => ({ type: 'board', data: 'refresh' }))));
  }

  @Get('board')
  async board() {
    return (await pool.query(appointments + `
      AND (
        a.status IN ('checked_in', 'in_room', 'with_doctor', 'ready_for_checkout')
        OR (a.status IN ('booked', 'confirmed')
          AND (a.starts_at AT TIME ZONE l.time_zone)::date = (now() AT TIME ZONE l.time_zone)::date)
        OR (a.status = 'checked_out'
          AND (a.status_at AT TIME ZONE l.time_zone)::date = (now() AT TIME ZONE l.time_zone)::date)
      )
      ORDER BY a.starts_at, a.id`, scope)).rows;
  }

  @Post('appointments')
  async book(@Body() raw: unknown) {
    const entry = parse(booking, raw);
    try {
      return await transaction(async (db) => {
        const { rows: [slot] } = await db.query<{ starts_at: Date; valid: boolean }>(`
          SELECT local_time AT TIME ZONE time_zone AS starts_at,
            (local_time AT TIME ZONE time_zone) AT TIME ZONE time_zone = local_time AS valid
          FROM identity.location CROSS JOIN (SELECT $3::date + $4::time AS local_time) slot
          WHERE tenant_id=$1 AND id=$2`, [...scope, entry.date, entry.time]);
        if (!found(slot, 'Clinic location').valid) {
          throw new BadRequestException('This local time is skipped when the clocks change. Choose another time.');
        }
        const { rows: [result] } = await db.query(`
          INSERT INTO scheduling.appointment (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason)
          SELECT $1,$2,p.client_id,p.id,s.id,t.id, $6::timestamptz,
            $6::timestamptz + make_interval(mins => t.duration_minutes), $7
          FROM identity.location l
          JOIN registry.patient p ON p.tenant_id=l.tenant_id AND p.id=$3
          JOIN identity.staff s ON (s.tenant_id,s.location_id)=(l.tenant_id,l.id) AND s.id=$4 AND s.role='veterinarian'
          JOIN scheduling.appointment_type t ON t.tenant_id=l.tenant_id AND t.id=$5
          WHERE l.tenant_id=$1 AND l.id=$2 RETURNING id, status, version`,
          [...scope, entry.patient_id, entry.provider_id, entry.type_id, slot.starts_at, entry.reason]);
        const row = found(result, 'Patient, provider or appointment type');
        await recordTransition(db, row.id, row.version, 'booked');
        return row;
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23P01') {
        throw new ConflictException('This provider or patient is already booked at that time. Choose another slot.');
      }
      throw error;
    }
  }

  @Post('appointments/:appointmentId/status')
  @HttpCode(200)
  advance(@Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const next = parse(change, raw);
    return transaction(async (db) => {
      const values = [...scope, appointmentId];
      const { rows: [result] } = await db.query<{ status: Status; version: number; patient_id: string }>(
        'SELECT status, version, patient_id FROM scheduling.appointment WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE', values);
      const row = found(result, 'Appointment');
      if (row.version !== next.version) throw new ConflictException('Appointment changed. Refresh and try again.');
      if (!(transitions[row.status] as readonly Status[]).includes(next.status)) {
        throw new ConflictException('This move is not available from the current status.');
      }
      const { rows: [updated] } = await db.query(`UPDATE scheduling.appointment SET status=$4,status_at=now(),version=version+1
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING id,status,version`, [...values, next.status]);
      if (next.status === 'checked_in') {
        await db.query('INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id) VALUES ($1,$2,$3,$4)',
          [...values, row.patient_id]);
      }
      await recordTransition(db, appointmentId, updated.version, next.status, next.reason);
      return updated;
    });
  }
}
