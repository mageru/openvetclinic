import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpException, HttpCode,
  Post, Query, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { loadBranding } from './admin.js';
import { Public } from './auth.js';
import { eligibleStaff, findClinicConflict, lockClinicSettings, requiredEquipment, selectAppointmentResources } from './clinic-availability.js';
import { pool, scope, tenant, transaction } from './db.js';
import { devLinks, requirePortalSession } from './portal.js';
import { clinicalEmailProvider, reminderProviders } from './reminder-providers.js';
import { bookingConflict, createAppointment, hasPatientOverlap, localStart, lockStaffMembers } from './scheduling.js';
import { date, found, id, parse, required, text } from './validation.js';

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const phone = z.string().max(40).transform(value => value.replace(/[\s().-]/g, '')).pipe(z.e164());
const codeRequest = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('email'), contact: email }),
  z.object({ channel: z.literal('sms'), contact: phone }),
]);
const slotRequest = z.object({ type_id: required(40), date, provider_id: id.transform(value => value.toLowerCase()).optional() });
const visit = slotRequest.extend({ time: z.iso.time({ precision: -1 }), reason: required(500) });
const guest = z.object({
  verification_id: id.transform(value => value.toLowerCase()),
  code: z.string().regex(/^\d{6}$/, 'Enter the six-digit code.'),
  client_name: required(100), email: email.optional(), phone: phone.optional(),
  pets: z.array(z.object({ name: required(100), species: required(80), breed: text(100).default('') })).min(1).max(10),
});
const portalPets = z.array(id.transform(value => value.toLowerCase())).min(1).max(10);
const petPreflight = visit.omit({ reason: true }).extend({ patient_ids: portalPets });

async function requireOwnedPets(db: PoolClient, clientId: string, ids: string[]) {
  const { rowCount } = await db.query(`SELECT id FROM registry.patient
    WHERE (tenant_id,client_id)=($1,$2) AND id=ANY($3::uuid[])`, [tenant, clientId, ids]);
  if (rowCount !== new Set(ids).size) throw new BadRequestException('Choose pets from your own account.');
}
const codeSecret = process.env.ONLINE_BOOKING_CODE_SECRET || randomBytes(32);
const codeHash = (id: string, code: string) => createHmac('sha256', codeSecret).update(id + ':' + code).digest('hex');

type Staff = { id: string; name: string };
type OnlineType = {
  id: string; name: string; duration_minutes: number; requires_technician: boolean; is_telemedicine: boolean;
  online_allow_new_clients: boolean; online_lead_time_hours: number; online_max_days_ahead: number;
  online_deposit_cents: number; required_room_category: string | null; required_equipment_ids: string[]; providers: Staff[];
  eligible_technician_ids: string[];
};
const typeQuery = `SELECT t.id,t.name,t.duration_minutes,t.requires_technician,t.is_telemedicine,
  t.online_allow_new_clients,t.online_lead_time_hours,t.online_max_days_ahead,t.online_deposit_cents,
  t.required_room_category,${requiredEquipment},${eligibleStaff('assisting')} AS eligible_technician_ids,
  COALESCE((SELECT json_agg(json_build_object('id',s.id,'name',s.name) ORDER BY s.name,s.id)
    FROM identity.staff s
    WHERE (s.tenant_id,s.location_id)=(t.tenant_id,$2) AND s.active AND s.role=t.provider_role
      AND (cardinality(${eligibleStaff()})=0 OR s.id=ANY(${eligibleStaff('primary')}))
      AND (NOT EXISTS (SELECT 1 FROM scheduling.appointment_type_provider ap
        WHERE (ap.tenant_id,ap.location_id,ap.type_id)=(t.tenant_id,$2,t.id))
      OR EXISTS (SELECT 1 FROM scheduling.appointment_type_provider ap
        WHERE (ap.tenant_id,ap.location_id,ap.type_id,ap.provider_id)=(t.tenant_id,$2,t.id,s.id)))), '[]') AS providers
  FROM scheduling.appointment_type t WHERE t.tenant_id=$1 AND t.active AND t.online_bookable`;

async function getType(db: PoolClient, query: z.output<typeof slotRequest>) {
  const { rows: [type] } = await db.query<OnlineType>(typeQuery + ' AND t.id=$3', [...scope, query.type_id]);
  const selected = found(type, 'Online visit type');
  if (query.provider_id && !selected.providers.some(provider => provider.id === query.provider_id)) {
    throw new BadRequestException('That provider is not available for this visit type.');
  }
  return selected;
}

type Candidate = { time: string; starts_at: Date; ends_at: Date; available_staff: string[] };
async function findSlots(db: PoolClient, type: OnlineType, query: z.output<typeof slotRequest>, time?: string) {
  const providers = type.providers.filter(provider => !query.provider_id || provider.id === query.provider_id);
  const technicians = type.requires_technician ? (await db.query<Staff>(`SELECT id,name FROM identity.staff
    WHERE (tenant_id,location_id)=($1,$2) AND role='technician' AND active
      AND (cardinality($3::uuid[])=0 OR id=ANY($3::uuid[])) ORDER BY name,id`, [...scope, type.eligible_technician_ids])).rows : [];
  const staffIds = [...new Set([...providers, ...technicians].map(staff => staff.id))];
  if (time) await lockStaffMembers(db, staffIds);
  const { rows } = await db.query<Candidate>(`
    WITH possible AS (
      SELECT l.time_zone,s.local_start,s.local_start AT TIME ZONE l.time_zone AS starts_at
      FROM identity.location l JOIN scheduling.clinic_hours h ON (h.tenant_id,h.location_id)=(l.tenant_id,l.id)
      CROSS JOIN LATERAL generate_series($3::date + h.open_time,$3::date + h.close_time,interval '15 minutes') s(local_start)
      WHERE (l.tenant_id,l.id)=($1,$2) AND NOT h.is_closed AND h.weekday=extract(dow FROM $3::date)
        AND $3::date BETWEEN (now() AT TIME ZONE l.time_zone)::date AND (now() AT TIME ZONE l.time_zone)::date+$4::integer
        AND ($8::time IS NULL OR s.local_start::time=$8)
    ), windows AS (
      SELECT *,starts_at+make_interval(mins=>$6) AS ends_at FROM possible
      WHERE starts_at AT TIME ZONE time_zone=local_start
        AND starts_at>clock_timestamp() AND starts_at>=clock_timestamp()+make_interval(hours=>$5)
    )
    SELECT to_char(w.local_start,'HH24:MI') AS time,w.starts_at,w.ends_at,
      ARRAY(SELECT s.id FROM identity.staff s
        WHERE (s.tenant_id,s.location_id)=($1,$2) AND s.active AND s.id=ANY($7::uuid[])
          AND EXISTS (SELECT 1 FROM scheduling.staff_shift sh
            WHERE (sh.tenant_id,sh.location_id,sh.staff_id,sh.shift_date)=($1,$2,s.id,$3)
              AND sh.kind IN ('shift','on_call') AND tsrange(sh.shift_date+sh.start_time,sh.shift_date+sh.end_time)
                @> tsrange(w.local_start,w.ends_at AT TIME ZONE w.time_zone))
          AND NOT EXISTS (SELECT 1 FROM scheduling.staff_shift sh
            WHERE (sh.tenant_id,sh.location_id,sh.staff_id,sh.shift_date)=($1,$2,s.id,$3)
              AND sh.kind IN ('break','time_off') AND tsrange(sh.shift_date+sh.start_time,sh.shift_date+sh.end_time)
                && tsrange(w.local_start,w.ends_at AT TIME ZONE w.time_zone))
          AND NOT EXISTS (SELECT 1 FROM scheduling.appointment a
            WHERE (a.tenant_id,a.location_id)=($1,$2) AND s.id IN (a.provider_id,a.technician_id)
              AND a.status NOT IN ('cancelled','no_show') AND tstzrange(a.starts_at,a.ends_at) && tstzrange(w.starts_at,w.ends_at)))
        AS available_staff
    FROM windows w WHERE w.ends_at AT TIME ZONE w.time_zone > w.local_start ORDER BY w.local_start`,
  [...scope, query.date, type.online_max_days_ahead, type.online_lead_time_hours, type.duration_minutes, staffIds, time ?? null]);
  const slots = [];
  for (const row of rows) {
    const onDuty = new Set(row.available_staff);
    const matches = providers.flatMap(provider => {
      if (!onDuty.has(provider.id)) return [];
      const tech = technicians.find(tech => tech.id !== provider.id && onDuty.has(tech.id));
      return !type.requires_technician || tech ? [{ provider, technician: tech }] : [];
    });
    if (!matches.length || await findClinicConflict(db, row.starts_at, row.ends_at)) continue;
    if (!time) {
      try {
        await selectAppointmentResources(db, {}, type.required_room_category, type.required_equipment_ids,
          row.starts_at, row.ends_at, undefined, undefined, false);
      } catch (error) {
        if (error instanceof ConflictException) continue;
        throw error;
      }
    }
    slots.push({ ...row, matches });
  }
  return slots;
}

type Contact = { contact_channel: 'email' | 'sms'; contact_value: string };
async function verifiedGuest(db: PoolClient, input: z.output<typeof guest>) {
  const { rows: [verification] } = await db.query<Contact & { code_hash: string }>(`
    SELECT contact_channel,contact_value,code_hash FROM portal.booking_verification
    WHERE (tenant_id,location_id,id)=($1,$2,$3) AND used_at IS NULL AND attempts<5 AND expires_at>clock_timestamp()
    FOR UPDATE`, [...scope, input.verification_id]);
  if (!verification) return null;
  const expected = verification.contact_channel === 'email' ? input.email : input.phone;
  if (expected !== verification.contact_value || !timingSafeEqual(Buffer.from(verification.code_hash, 'hex'),
    Buffer.from(codeHash(input.verification_id, input.code), 'hex'))) {
    await db.query('UPDATE portal.booking_verification SET attempts=attempts+1 WHERE (tenant_id,location_id,id)=($1,$2,$3)',
      [...scope, input.verification_id]);
    return null;
  }
  await db.query('UPDATE portal.booking_verification SET used_at=clock_timestamp() WHERE (tenant_id,location_id,id)=($1,$2,$3)',
    [...scope, input.verification_id]);
  return verification;
}

async function guestPets(db: PoolClient, input: z.output<typeof guest>, contact: Contact, allowNew: boolean) {
  const isEmail = contact.contact_channel === 'email';
  const value = isEmail ? contact.contact_value : contact.contact_value.slice(1);
  const localNumber = !isEmail && /^1\d{10}$/.test(value) ? value.slice(1) : value;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['online-booking-guest:' + contact.contact_value]);
  const { rows: clients } = await db.query<{ id: string }>(`SELECT c.id FROM registry.client c WHERE c.tenant_id=$1
    AND ${isEmail ? 'lower(c.email)=$2' : 'c.phone_digits IN ($2,$3)'} ORDER BY c.id LIMIT 2 FOR NO KEY UPDATE`,
  isEmail ? [tenant, value] : [tenant, value, localNumber]);
  if (clients.length > 1) throw new ConflictException('We cannot match your contact details. Please call the clinic to book.');
  let clientId = clients[0]?.id;
  if (!clientId) {
    if (!allowNew) throw new ForbiddenException('This visit is only for current clients. Sign in or call the clinic.');
    if (isEmail && (await db.query(`SELECT 1 FROM registry.client c WHERE c.tenant_id=$1 AND EXISTS (
        SELECT 1 FROM unnest(c.additional_emails) e WHERE lower(e)=$2)
      UNION ALL SELECT 1 FROM registry.household_member WHERE tenant_id=$1 AND lower(email)=$2 AND 'primary'=ANY(roles)
      LIMIT 1`, [tenant, value])).rowCount) {
      throw new ConflictException('Please sign in to the client portal to book with this email.');
    }
    const { rows: [client] } = await db.query<{ id: string }>(`INSERT INTO registry.client (tenant_id,name,email,phone)
      VALUES ($1,$2,$3,$4) RETURNING id`, [tenant, input.client_name, isEmail ? value : '', isEmail ? '' : contact.contact_value]);
    clientId = client.id;
  }
  const ids: string[] = [];
  const names = new Set<string>();
  for (const pet of input.pets) {
    const key = JSON.stringify([pet.name.toLowerCase(), pet.species.toLowerCase()]);
    if (names.has(key)) throw new BadRequestException('Enter each pet once. If your pets share a name, call the clinic to book.');
    names.add(key);
    const { rows: [species] } = await db.query<{ name: string }>(
      'SELECT name FROM registry.species WHERE tenant_id=$1 AND lower(name)=lower($2) AND active', [tenant, pet.species]);
    if (!species) throw new BadRequestException('Choose a pet type from the list.');
    const { rows: pets } = await db.query<{ id: string }>(`
      SELECT id FROM registry.patient WHERE (tenant_id,client_id)=($1,$2)
        AND lower(name)=lower($3) AND lower(species)=lower($4) ORDER BY id LIMIT 2`, [tenant, clientId, pet.name, species.name]);
    if (pets.length > 1) throw new ConflictException('Please sign in to choose the right pet or call the clinic.');
    if (pets.length) ids.push(pets[0].id);
    else {
      const { rows: [patient] } = await db.query<{ id: string }>(`INSERT INTO registry.patient
        (tenant_id,client_id,name,species,breed) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [tenant, clientId, pet.name, species.name, pet.breed]);
      ids.push(patient.id);
    }
  }
  return { clientId, ids };
}

@Public()
@Controller('online-booking')
export class OnlineBookingController {
  @Get('config')
  async config() {
    const [branding, { rows: [clinic] }, { rows: types }, { rows: species }] = await Promise.all([
      loadBranding(),
      pool.query(`SELECT time_zone,currency,locale,date_format,time_format,(now() AT TIME ZONE time_zone)::date::text AS today
        FROM identity.location WHERE (tenant_id,id)=($1,$2)`, scope),
      pool.query<OnlineType>(typeQuery + ' ORDER BY t.name,t.id', scope),
      pool.query<{ name: string }>('SELECT name FROM registry.species WHERE tenant_id=$1 AND active ORDER BY sort_order,name', [tenant]),
    ]);
    return { branding, ...found(clinic, 'Clinic'), species: species.map(row => row.name), types: types.map(({
      required_room_category, required_equipment_ids, requires_technician, eligible_technician_ids, ...type
    }) => type) };
  }

  @Get('slots')
  slots(@Query() raw: unknown) {
    const input = parse(slotRequest, raw);
    return transaction(async db => {
      await lockClinicSettings(db);
      const type = await getType(db, input);
      const slots = await findSlots(db, type, input);
      return { slots: slots.map(slot => ({ time: slot.time, providers: slot.matches.map(match => match.provider) })) };
    });
  }

  @Post('request-code')
  @HttpCode(200)
  async requestCode(@Req() req: Request, @Body() raw: unknown) {
    const { channel, contact } = parse(codeRequest, raw);
    const emailProvider = channel === 'email' ? clinicalEmailProvider(process.env) : undefined;
    const smsProvider = channel === 'sms' && process.env.TWILIO_ACCOUNT_SID ? reminderProviders(process.env).sms : undefined;
    const hasProvider = Boolean(emailProvider || smsProvider);
    const demo = !hasProvider && devLinks(req, false);
    if (!hasProvider && !demo) throw new ServiceUnavailableException('We cannot send a code this way. Try another option or call the clinic.');
    const code = String(randomInt(1000000)).padStart(6, '0');
    const verificationId = randomUUID();
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    await transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['online-code-clinic:' + scope.join(':')]);
      const { rowCount } = await db.query(`INSERT INTO portal.booking_verification
        (tenant_id,location_id,id,contact_channel,contact_value,requester_ip,code_hash,expires_at,created_at)
        SELECT $1,$2,$3,$4,$5,$6,$7,statement_timestamp()+interval '15 minutes',statement_timestamp()
        FROM (SELECT count(*) AS clinic_count,
          count(*) FILTER (WHERE (contact_channel,contact_value)=($4,$5)) AS contact_count
          FROM portal.booking_verification WHERE (tenant_id,location_id)=($1,$2)
            AND created_at>statement_timestamp()-interval '15 minutes') limits
        WHERE clinic_count<50 AND contact_count<4`,
      [...scope, verificationId, channel, contact, ip, codeHash(verificationId, code)]);
      if (!rowCount) throw new HttpException('Too many codes requested. Please wait 15 minutes and try again.', 429);
    });
    if (hasProvider) {
      const { clinic_name } = await loadBranding();
      const message = `Your code to book a visit with ${clinic_name} is ${code}. It expires in 15 minutes.`;
      try {
        if (emailProvider) await emailProvider({ to: contact, clinic: clinic_name, subject: 'Your booking code', text: message });
        if (smsProvider) await smsProvider({ id: verificationId, to: contact, body: message, clinic: clinic_name,
          kind: 'booking_code', logo: null, primary: null, sidebar: null, accent: null });
      } catch {
        throw new ServiceUnavailableException('We could not send your code. Try again or call the clinic.');
      }
    }
    return { verification_id: verificationId, ...(demo ? { dev_code: code } : {}) };
  }

  @Post('check-pet-overlap')
  @HttpCode(200)
  checkPetOverlap(@Req() req: Request, @Body() raw: unknown) {
    return transaction(async db => {
      await db.query('SET TRANSACTION READ ONLY');
      const session = await requirePortalSession(db, req);
      const input = parse(petPreflight, raw);
      await requireOwnedPets(db, session.client_id, input.patient_ids);
      const type = await getType(db, input);
      const start = await localStart(db, input.date, input.time);
      const end = new Date(start.getTime() + type.duration_minutes * 60000);
      return { overlap: await hasPatientOverlap(db, input.patient_ids, start, end, undefined, session.client_id) };
    });
  }

  @Post('book')
  async book(@Req() req: Request, @Body() raw: unknown) {
    const input = parse(visit, raw);
    const sessionBooking = typeof raw === 'object' && raw !== null && 'patient_ids' in raw;
    const patientIds = sessionBooking ? parse(z.object({ patient_ids: portalPets }), raw).patient_ids : undefined;
    const guestInput = sessionBooking ? undefined : parse(guest, raw);
    const booked = await transaction(async db => {
      const session = patientIds ? await requirePortalSession(db, req, true) : undefined;
      const verified = guestInput ? await verifiedGuest(db, guestInput) : undefined;
      if (verified === null) return null;
      await lockClinicSettings(db);
      const type = await getType(db, input);
      const [slot] = await findSlots(db, type, input, input.time);
      if (!slot) throw new ConflictException('This time is no longer open. Please choose another time.');
      const { clientId, ids } = guestInput && verified ? await guestPets(db, guestInput, verified, type.online_allow_new_clients)
        : { clientId: session!.client_id, ids: patientIds! };
      if (session) await requireOwnedPets(db, clientId, ids);
      const { provider, technician } = slot.matches[0];
      const appointment = await createAppointment(db, null, { ...input, patient_id: ids[0],
        additional_patient_ids: ids.slice(1), starts_at: slot.starts_at, ends_at: slot.ends_at,
        provider_id: provider.id, technician_id: technician?.id ?? null }, undefined, false,
      { clientId, deposit: type.online_deposit_cents });
      const room = appointment.room_id ? (await db.query<{ name: string }>(`SELECT name FROM scheduling.resource
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, appointment.room_id])).rows[0]?.name : null;
      return { ...appointment, date: input.date, time: input.time, provider, room, type: type.name };
    }).catch(bookingConflict);
    if (!booked) throw new UnauthorizedException('That code is wrong or has expired. Try again or ask for a new code.');
    return booked;
  }
}
