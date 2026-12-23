import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { assignedEquipment, lockClinicSettings, saveAppointmentEquipment } from './clinic-availability.js';
import { audit, scope, tenant, transaction } from './db.js';
import { queueReminders, suppressReminders } from './reminders.js';
import { bookingConflict, createAppointment, localStart, offerOpenedSlot, prepareBooking, publishBoardChange } from './scheduling.js';
import { date, found, id, parse, required, text } from './validation.js';
import { expireWaitlist, queueWaitlistOffer, type WaitlistSlot } from './waitlist-offers.js';

const entryInput = z.object({
  patient_id: id, type_id: required(40), preferred_provider_id: id.nullish(), current_appointment_id: id.nullish(),
  earliest_date: date, latest_date: date, preferred_time_window: z.enum(['any', 'morning', 'afternoon']).default('any'),
  notes: text(500).default(''),
}).refine(input => input.latest_date >= input.earliest_date, { message: 'Latest date must be on or after the earliest date.' });
const offerInput = z.object({
  date, time: z.iso.time({ precision: -1 }), provider_id: id, technician_id: id.nullish(), channel: z.enum(['sms', 'email']).optional(),
});

async function currentAppointment(db: PoolClient, appointmentId: string, patientId: string, clientId: string, lock = true) {
  const { rows: [row] } = await db.query<WaitlistSlot & { id: string; status: string; inpatient: boolean; room_id: string | null }>(
  `SELECT a.id,a.type_id,a.provider_id,a.technician_id,a.starts_at,a.ends_at,a.status,a.room_id,
    EXISTS (SELECT FROM inpatient.admission i WHERE (i.tenant_id,i.location_id,i.appointment_id)=(a.tenant_id,a.location_id,a.id)
      AND i.status='admitted') AS inpatient
    FROM scheduling.appointment a
    WHERE (a.tenant_id,a.location_id,a.id,a.patient_id,a.client_id)=($1,$2,$3,$4,$5) ${lock ? 'FOR UPDATE OF a' : ''}`,
  [...scope, appointmentId, patientId, clientId]);
  if (!row || row.starts_at.getTime() <= Date.now() || !['booked', 'confirmed'].includes(row.status) || row.inpatient) {
    throw new ConflictException('The linked appointment must be upcoming for this patient and available to reschedule.');
  }
  return row;
}

async function lockOffer(db: PoolClient, offerId: string) {
  const { rows: [entryRow] } = await db.query(`SELECT e.* FROM scheduling.waitlist_entry e
    JOIN scheduling.waitlist_offer o ON (o.tenant_id,o.location_id,o.waitlist_entry_id)=(e.tenant_id,e.location_id,e.id)
    WHERE (o.tenant_id,o.location_id,o.id)=($1,$2,$3) FOR UPDATE OF e`, [...scope, offerId]);
  const entry = found(entryRow, 'Waitlist offer');
  const { rows: [offer] } = await db.query(`SELECT *,expires_at>clock_timestamp() AS active
    FROM scheduling.waitlist_offer WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, offerId]);
  if (entry.status !== 'offered' || offer.status !== 'sent' || !offer.active) {
    throw new ConflictException('This offer has not been sent or is no longer active.');
  }
  return { entry, offer };
}

@Controller('waitlist')
export class WaitlistController {
  @RequirePermission('appointments.read')
  @Get()
  list() {
    return transaction(async db => {
      await expireWaitlist(db);
      const { rows } = await db.query(`SELECT e.*,e.earliest_date::text,e.latest_date::text,p.name AS patient,c.name AS client,
        t.name AS type,s.name AS preferred_provider,a.starts_at AS current_starts_at,to_jsonb(offer) AS latest_offer
        FROM scheduling.waitlist_entry e
        JOIN registry.patient p ON (p.tenant_id,p.id)=(e.tenant_id,e.patient_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(e.tenant_id,e.client_id)
        JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(e.tenant_id,e.type_id)
        LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(e.tenant_id,e.location_id,e.preferred_provider_id)
        LEFT JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(e.tenant_id,e.location_id,e.current_appointment_id)
        LEFT JOIN LATERAL (
          SELECT o.id,o.status,o.channel,o.slot_starts_at,o.slot_ends_at,o.expires_at,o.sent_at,o.booked_appointment_id
          FROM scheduling.waitlist_offer o WHERE (o.tenant_id,o.location_id,o.waitlist_entry_id)=(e.tenant_id,e.location_id,e.id)
          ORDER BY o.created_at DESC,o.id DESC LIMIT 1
        ) offer ON true
        WHERE (e.tenant_id,e.location_id)=($1,$2) AND (e.status IN ('waiting','offered') OR e.updated_at>now()-interval '30 days')
        ORDER BY CASE e.status WHEN 'offered' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END,e.created_at,e.id`, scope);
      return rows;
    });
  }

  @RequirePermission('appointments.book')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(entryInput, raw);
    return transaction(async db => {
      const { rows: [location] } = await db.query(`SELECT (now() AT TIME ZONE time_zone)::date::text AS today
        FROM identity.location WHERE (tenant_id,id)=($1,$2)`, scope);
      if (input.latest_date < location.today) throw new BadRequestException('Latest date must be today or later.');
      const patient = found((await db.query(`SELECT client_id,deceased FROM registry.patient
        WHERE (tenant_id,id)=($1,$2) FOR SHARE`, [tenant, input.patient_id])).rows[0], 'Patient');
      if (patient.deceased) throw new ConflictException('Cannot add a deceased patient to the waitlist.');
      const type = found((await db.query(`SELECT provider_role FROM scheduling.appointment_type
        WHERE (tenant_id,id)=($1,$2)`, [tenant, input.type_id])).rows[0], 'Appointment type');
      if (input.preferred_provider_id) found((await db.query(`SELECT id FROM identity.staff
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND active AND role=$4 FOR SHARE`,
      [...scope, input.preferred_provider_id, type.provider_role])).rows[0], 'Eligible provider');
      if (input.current_appointment_id) {
        const current = await currentAppointment(db, input.current_appointment_id, input.patient_id, patient.client_id);
        if (current.type_id !== input.type_id) throw new BadRequestException('The linked appointment must match the waitlist appointment type.');
      }
      const { rows: [entry] } = await db.query(`INSERT INTO scheduling.waitlist_entry
        (tenant_id,location_id,client_id,patient_id,type_id,preferred_provider_id,current_appointment_id,
          earliest_date,latest_date,preferred_time_window,notes,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *,earliest_date::text,latest_date::text`,
      [...scope, patient.client_id, input.patient_id, input.type_id, input.preferred_provider_id ?? null, input.current_appointment_id ?? null,
        input.earliest_date, input.latest_date, input.preferred_time_window, input.notes, user.id]);
      await audit(db, user.id, 'waitlist.created', entry.id, { subjectType: 'waitlist_entry' });
      return entry;
    });
  }

  @RequirePermission('appointments.book')
  @Post(':entryId/offer')
  offer(@CurrentUser() user: AuthUser, @Param('entryId') rawId: string, @Body() raw: unknown) {
    const entryId = parse(id, rawId);
    const input = parse(offerInput, raw);
    return transaction(async db => {
      await lockClinicSettings(db);
      await expireWaitlist(db, entryId);
      const { rows: [row] } = await db.query(`SELECT * FROM scheduling.waitlist_entry
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, entryId]);
      const entry = found(row, 'Waitlist entry');
      if (entry.status !== 'waiting') throw new ConflictException('Only a waiting entry can receive an offer.');
      const previous = entry.current_appointment_id
        ? await currentAppointment(db, entry.current_appointment_id, entry.patient_id, entry.client_id, false) : null;
      const startsAt = await localStart(db, input.date, input.time);
      const { endsAt } = await prepareBooking(db, { ...input, patient_id: entry.patient_id, type_id: entry.type_id,
        technician_id: input.technician_id ?? null, starts_at: startsAt,
        ends_at: previous ? new Date(startsAt.getTime() + previous.ends_at.getTime() - previous.starts_at.getTime()) : undefined,
        equipment_ids: previous ? await assignedEquipment(db, previous.id) : undefined }, previous?.id, false, previous?.room_id);
      const offer = await queueWaitlistOffer(db, { type_id: entry.type_id, provider_id: input.provider_id,
        technician_id: input.technician_id ?? null, starts_at: startsAt, ends_at: endsAt }, entryId, input.channel ?? null);
      if (!offer) throw new ConflictException('The slot does not match the waitlist preferences or the client has no eligible contact channel.');
      await audit(db, user.id, 'waitlist.offer.queued', offer.id, { subjectType: 'waitlist_offer' });
      return offer;
    }).catch(bookingConflict);
  }

  @RequirePermission('appointments.book')
  @Post('offers/:offerId/accept')
  @HttpCode(200)
  accept(@CurrentUser() user: AuthUser, @Param('offerId') rawId: string) {
    const offerId = parse(id, rawId);
    return transaction(async db => {
      await lockClinicSettings(db);
      const { entry, offer } = await lockOffer(db, offerId);
      const { rows: [owner] } = await db.query(`SELECT client_id FROM registry.patient
        WHERE (tenant_id,id)=($1,$2) FOR SHARE`, [tenant, entry.patient_id]);
      if (owner?.client_id !== entry.client_id) throw new ConflictException('The patient ownership changed after this offer was sent.');
      const previous = entry.current_appointment_id
        ? await currentAppointment(db, entry.current_appointment_id, entry.patient_id, entry.client_id) : null;
      if (previous && previous.starts_at <= offer.slot_starts_at) {
        throw new ConflictException('The offered appointment is no longer earlier than the current appointment.');
      }
      const slot = { patient_id: entry.patient_id, type_id: entry.type_id,
        provider_id: offer.provider_id, technician_id: offer.technician_id, starts_at: offer.slot_starts_at,
        ends_at: previous ? new Date(offer.slot_starts_at.getTime() + previous.ends_at.getTime() - previous.starts_at.getTime())
          : offer.slot_ends_at };
      let appointment;
      if (previous) {
        const { roomId, equipmentIds } = await prepareBooking(db, {
          ...slot, equipment_ids: await assignedEquipment(db, previous.id),
        }, previous.id, false, previous.room_id);
        const { rows: [updated] } = await db.query(`UPDATE scheduling.appointment a SET
          starts_at=$4,ends_at=$5,provider_id=$6,technician_id=$7,room_id=$8,
          drop_off_at=$4::timestamptz+(a.drop_off_at-a.starts_at),pick_up_at=$5::timestamptz+(a.pick_up_at-a.ends_at),
          version=a.version+1,message_revision=a.message_revision+1,
          needs_scheduling_review=false,scheduling_review_note='',shift_override_reason=''
          WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3)
          RETURNING id,status,version,starts_at,ends_at,series_id,occurrence_index,drop_off_at,pick_up_at,room_id`,
        [...scope, previous.id, slot.starts_at, slot.ends_at, slot.provider_id, slot.technician_id, roomId]);
        await saveAppointmentEquipment(db, previous.id, equipmentIds);
        appointment = { ...updated, equipment_ids: equipmentIds };
        await suppressReminders(db, previous.id, 'Rescheduled to an earlier waitlist slot');
        await queueReminders(db, previous.id);
        await audit(db, user.id, 'appointment.rescheduled', previous.id);
        await publishBoardChange(db);
      } else {
        appointment = await createAppointment(db, user.id, { ...slot, reason: entry.notes || 'Appointment booked from waitlist' });
      }
      await db.query(`UPDATE scheduling.waitlist_offer SET status='accepted',responded_at=now(),booked_appointment_id=$4
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, offerId, appointment.id]);
      await db.query(`UPDATE scheduling.waitlist_entry SET status='booked',updated_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, entry.id]);
      if (previous) await offerOpenedSlot(db, previous, previous.id, user.id);
      await audit(db, user.id, 'waitlist.offer.accepted', offerId, { subjectType: 'waitlist_offer', metadata: { appointment_id: appointment.id } });
      return { id: offerId, status: 'accepted', booked_appointment_id: appointment.id, appointment };
    }).catch(bookingConflict);
  }

  @RequirePermission('appointments.book')
  @Post('offers/:offerId/decline')
  @HttpCode(200)
  decline(@CurrentUser() user: AuthUser, @Param('offerId') rawId: string) {
    const offerId = parse(id, rawId);
    return transaction(async db => {
      const { entry } = await lockOffer(db, offerId);
      await db.query(`UPDATE scheduling.waitlist_offer SET status='declined',responded_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, offerId]);
      await db.query(`UPDATE scheduling.waitlist_entry SET status='waiting',updated_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, entry.id]);
      await audit(db, user.id, 'waitlist.offer.declined', offerId, { subjectType: 'waitlist_offer' });
      return { id: offerId, status: 'declined' };
    });
  }

  @RequirePermission('appointments.book')
  @Post(':entryId/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param('entryId') rawId: string) {
    const entryId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [entry] } = await db.query(`SELECT status FROM scheduling.waitlist_entry
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, entryId]);
      if (!['waiting', 'offered'].includes(found(entry, 'Waitlist entry').status)) {
        throw new ConflictException('This waitlist entry is no longer open.');
      }
      await db.query(`UPDATE scheduling.waitlist_offer SET status='expired',responded_at=now()
        WHERE (tenant_id,location_id,waitlist_entry_id)=($1,$2,$3) AND status IN ('queued','sent')`, [...scope, entryId]);
      await db.query(`UPDATE scheduling.waitlist_entry SET status='cancelled',updated_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, entryId]);
      await audit(db, user.id, 'waitlist.cancelled', entryId, { subjectType: 'waitlist_entry' });
      return { id: entryId, status: 'cancelled' };
    });
  }
}
