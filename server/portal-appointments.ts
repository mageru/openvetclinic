import { Body, ConflictException, Controller, Get, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { found, id, parse, text } from './validation.js';

const decision = z.discriminatedUnion('status', [
  z.object({ status: z.literal('scheduled'), appointment_id: id, review_notes: text(1000).default('') }),
  z.object({ status: z.literal('declined'), review_notes: text(1000).default('') }),
]);

@Controller('portal-requests/appointments')
export class PortalAppointmentsController {
  @RequirePermission('appointments.read')
  @Get()
  async list() {
    return (await pool.query(`SELECT r.id,r.patient_id,r.client_id,p.name AS patient,c.name AS client,t.name AS appointment_type,
        r.preferred_date::text,r.preferred_window,r.reason,r.notes,r.status,r.created_at,
        COALESCE(booking.options,'[]') AS bookings
      FROM portal.appointment_request r
      JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
      JOIN registry.client c ON (c.tenant_id,c.id)=(r.tenant_id,r.client_id)
      JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(r.tenant_id,r.appointment_type)
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object('id',a.id,'starts_at',a.starts_at,'reason',a.reason)
          ORDER BY a.starts_at,a.id) AS options
        FROM scheduling.appointment a
        WHERE (a.tenant_id,a.location_id,a.patient_id,a.client_id)=(r.tenant_id,r.location_id,r.patient_id,r.client_id)
          AND a.type_id=r.appointment_type AND p.client_id=r.client_id AND NOT p.deceased
          AND a.starts_at>=now() AND a.status IN ('booked','confirmed')
          AND NOT EXISTS (SELECT 1 FROM portal.appointment_request linked
            WHERE (linked.tenant_id,linked.location_id,linked.appointment_id)=(a.tenant_id,a.location_id,a.id))
      ) booking ON true
      WHERE (r.tenant_id,r.location_id)=($1,$2) AND r.status='pending'
      ORDER BY r.created_at,r.id`, scope)).rows;
  }

  @RequirePermission('appointments.book')
  @Post(':id/decide')
  decide(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const requestId = parse(id, rawId);
    const input = parse(decision, raw);
    return transaction(async db => {
      const values = [...scope, requestId];
      const request = found((await db.query<{ status: string; client_id: string; patient_id: string; appointment_type: string }>(`
        SELECT status,client_id,patient_id,appointment_type FROM portal.appointment_request
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, values)).rows[0], 'Appointment request');
      const appointmentId = input.status === 'scheduled' ? input.appointment_id : null;
      if (appointmentId) {
        const { rowCount } = await db.query(`SELECT a.id FROM scheduling.appointment a
          JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
          WHERE (a.tenant_id,a.location_id,a.id,a.client_id,a.patient_id,a.type_id)=($1,$2,$3,$4,$5,$6)
            AND p.client_id=a.client_id AND NOT p.deceased AND a.starts_at>=now()
            AND a.status IN ('booked','confirmed') FOR SHARE OF a`,
        [...scope, appointmentId, request.client_id, request.patient_id, request.appointment_type]);
        if (!rowCount) throw new ConflictException('Choose an upcoming booking for this pet and appointment type.');
      }
      const { rows: [updated] } = await db.query(`UPDATE portal.appointment_request
        SET status=$4,appointment_id=$5,reviewed_by=$6,reviewed_at=clock_timestamp(),review_notes=$7
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='pending'
        RETURNING id,status,appointment_id,review_notes,reviewed_at`,
      [...values, input.status, appointmentId, user.id, input.review_notes]);
      if (!updated) throw new ConflictException('This appointment request is no longer pending.');
      await audit(db, user.id, 'portal.appointment.' + input.status, requestId, {
        subjectType: 'appointment_request', metadata: { appointment_id: appointmentId },
      });
      return updated;
    }).catch((error: { code?: string; constraint?: string }) => {
      if (error.code === '23505' && error.constraint === 'portal_appointment_fulfillment') {
        throw new ConflictException('This booking already fulfills another appointment request.');
      }
      throw error;
    });
  }
}
