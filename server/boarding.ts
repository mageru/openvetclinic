import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { publishBoardChange } from './scheduling.js';
import { date, found, id, parse, required, text, version } from './validation.js';

const kennelSize = z.enum(['small', 'medium', 'large', 'cat_condo', 'isolation']);
const speciesAllowed = z.enum(['any', 'dog', 'cat', 'exotic']);
type KennelSize = z.infer<typeof kennelSize>;
type KennelFit = { id: string; code: string; size: KennelSize; species_allowed: z.infer<typeof speciesAllowed>; active: boolean };
const regularSizes = ['small', 'medium', 'large'] as const;
const blockType = z.enum(['cleaning', 'maintenance', 'inpatient']);
const careCategory = z.enum(['feeding', 'medication', 'walk', 'observation']);
const careStatus = z.enum(['completed', 'skipped']);
const optionalId = z.union([id, z.literal(''), z.null()]).optional().transform(v => (v ? v : null));

const kennelSchema = z.object({
  code: required(20),
  name: required(100),
  size: kennelSize,
  species_allowed: speciesAllowed.default('any'),
  daily_rate_minor: z.number().int().min(0).max(10000000).default(0),
  active: z.boolean().default(true),
  notes: text(300).default(''),
});

const createReservationSchema = z.object({
  patient_id: id,
  kennel_id: id,
  assigned_staff_id: optionalId,
  check_in_date: date,
  check_out_date: date,
  feeding_instructions: text(500).default(''),
  medication_instructions: text(500).default(''),
  belongings: text(500).default(''),
  emergency_contact: text(200).default(''),
  vaccines_verified: z.boolean().default(false),
  notes: text(500).default(''),
}).refine(v => v.check_out_date > v.check_in_date, { message: 'Check-out date must be after check-in date.' });

const updateReservationSchema = z.object({
  kennel_id: id,
  assigned_staff_id: optionalId,
  check_in_date: date,
  check_out_date: date,
  feeding_instructions: text(500).default(''),
  medication_instructions: text(500).default(''),
  belongings: text(500).default(''),
  emergency_contact: text(200).default(''),
  vaccines_verified: z.boolean().default(false),
  notes: text(500).default(''),
  version,
}).refine(v => v.check_out_date > v.check_in_date, { message: 'Check-out date must be after check-in date.' });

const matchQuery = z.object({ patient_id: id, check_in_date: date, check_out_date: date, reservation_id: id.optional() })
  .refine(v => v.check_out_date > v.check_in_date, { message: 'Check-out date must be after check-in date.' });

const reservationStatusSchema = z.object({
  version,
  status: z.enum(['checked_in', 'checked_out', 'cancelled']),
  cancel_reason: text(500).optional(),
}).refine(v => v.status !== 'cancelled' || v.cancel_reason, { message: 'Enter a cancellation reason.' });

const createBlockSchema = z.object({
  kennel_id: id,
  starts_on: date,
  ends_on: date,
  block_type: blockType,
  reason: text(300).default(''),
}).refine(v => v.ends_on > v.starts_on, { message: 'End date must be after start date.' });

const createCareLogSchema = z.object({
  category: careCategory,
  status: careStatus.default('completed'),
  notes: text(500).default(''),
});

const reservationTransitions: Record<string, readonly string[]> = {
  reserved: ['checked_in', 'cancelled'],
  checked_in: ['checked_out', 'cancelled'],
  checked_out: [],
  cancelled: [],
};

function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function speciesRestriction(allowed: string, patientSpecies: string) {
  const normalized = patientSpecies.trim().toLowerCase();
  if (allowed === 'dog' && normalized !== 'dog') return 'is restricted to dogs';
  if (allowed === 'cat' && normalized !== 'cat') return 'is restricted to cats';
  if (allowed === 'exotic' && (normalized === 'dog' || normalized === 'cat')) return 'is reserved for exotic patients';
}

export function checkSpeciesCompatible(kennelCode: string, allowed: string, patientSpecies: string) {
  const restriction = speciesRestriction(allowed, patientSpecies);
  if (restriction) throw new BadRequestException(`Kennel ${kennelCode} ${restriction}.`);
}

async function latestBoardingWeight(db: PoolClient, patientId: string) {
  const { rows: [row] } = await db.query<{ weight_kg: number }>(`
    SELECT n.weight_kg::float8 AS weight_kg
    FROM clinical.visit v
    JOIN clinical.note n ON (n.tenant_id,n.location_id,n.visit_id)=(v.tenant_id,v.location_id,v.id)
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    WHERE v.tenant_id=$1 AND v.location_id=$2 AND v.patient_id=$3 AND n.weight_kg IS NOT NULL
    ORDER BY COALESCE(n.weight_recorded_at,a.starts_at) DESC,a.id DESC LIMIT 1`, [...scope, patientId]);
  return row?.weight_kg ?? null;
}

function patientSize(species: string, weight: number | null) {
  const normalized = species.trim().toLowerCase();
  if (normalized === 'cat') return 'cat_condo';
  if (normalized !== 'dog' || weight === null) return null;
  return weight <= 10 ? 'small' : weight <= 25 ? 'medium' : 'large';
}

function kennelFit(kennel: KennelFit, species: string, tier: ReturnType<typeof patientSize>) {
  const restriction = speciesRestriction(kennel.species_allowed, species);
  if (restriction) return { error: restriction, rank: 0 };
  const size = kennel.size;
  if (size === 'cat_condo') return tier === 'cat_condo' ? { rank: 0 } : { error: 'is a cat condo', rank: 0 };
  if (size === 'isolation') return { rank: 9 };
  const sizeIndex = regularSizes.indexOf(size);
  if (tier === 'cat_condo') return { rank: sizeIndex + 1 };
  if (tier === null) return { rank: kennel.species_allowed === 'any' ? 1 : 0 };
  const minimum = regularSizes.indexOf(tier);
  return sizeIndex < minimum ? { error: `is too small; select a ${tier} kennel or larger`, rank: 0 } : { rank: sizeIndex - minimum };
}

async function assertBoardingFit(db: PoolClient, kennel: KennelFit, patientId: string, species: string) {
  const tier = patientSize(species, await latestBoardingWeight(db, patientId));
  const fit = kennelFit(kennel, species, tier);
  if (fit.error) throw new BadRequestException(`Kennel ${kennel.code} ${fit.error}.`);
}

function boardingConflict(error: unknown): never {
  const code = (error as { code?: string }).code;
  if (code === '23P01') {
    throw new ConflictException('This kennel or patient already has an overlapping boarding reservation or block for those dates.');
  }
  if (code === '23505') {
    throw new ConflictException('A kennel with this code already exists.');
  }
  throw error;
}

async function assertNoKennelBlocks(db: PoolClient, kennelId: string, checkIn: string, checkOut: string) {
  const { rows: [block] } = await db.query<{ block_type: string; starts_on: string; ends_on: string }>(`
    SELECT block_type, starts_on::text AS starts_on, ends_on::text AS ends_on
    FROM boarding.kennel_block
    WHERE tenant_id=$1 AND location_id=$2 AND kennel_id=$3
      AND daterange(starts_on, ends_on, '[)') && daterange($4::date, $5::date, '[)')
    LIMIT 1`, [...scope, kennelId, checkIn, checkOut]);
  if (block) {
    throw new ConflictException(`This kennel is blocked for ${block.block_type} (${block.starts_on} to ${block.ends_on}).`);
  }
}

async function assertKennelHasNoInpatient(db: PoolClient, kennelId: string) {
  const inpatient = await db.query(`SELECT 1 FROM inpatient.admission
    WHERE (tenant_id,location_id,kennel_id)=($1,$2,$3) AND status='admitted'`, [...scope, kennelId]);
  if (inpatient.rowCount) throw new ConflictException('This kennel is still occupied by an inpatient.');
}

@Controller('boarding')
export class BoardingController {
  @RequirePermission('boarding.read')
  @Get('kennels/match')
  matchKennels(@Query() raw: unknown) {
    const input = parse(matchQuery, raw);
    return transaction(async db => {
      const { rows: [patient] } = await db.query<{ species: string; deceased: boolean }>(
        'SELECT species,deceased FROM registry.patient WHERE tenant_id=$1 AND id=$2', [scope[0], input.patient_id]);
      const pet = found(patient, 'Patient');
      if (pet.deceased) throw new ConflictException('Cannot reserve boarding for a deceased patient.');
      const weight = await latestBoardingWeight(db, input.patient_id);
      const size = patientSize(pet.species, weight);
      const { rows } = await db.query<KennelFit & { name: string }>(`
        WITH current_reservation AS (
          SELECT id,kennel_id,status FROM boarding.reservation WHERE (tenant_id,location_id,patient_id,id)=($1,$2,$3,$6)
            AND status IN ('reserved','checked_in')
        )
        SELECT k.id,k.name,k.code,k.size,k.species_allowed,k.active FROM boarding.kennel k
        JOIN identity.location l ON (l.tenant_id,l.id)=(k.tenant_id,k.location_id)
        CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE l.time_zone)::date AS today) clinic
        WHERE (k.tenant_id,k.location_id)=($1,$2)
          AND (k.active OR k.id IN (SELECT kennel_id FROM current_reservation))
          AND NOT EXISTS (
            SELECT FROM boarding.reservation r WHERE (r.tenant_id,r.location_id)=(k.tenant_id,k.location_id)
              AND (r.kennel_id=k.id OR r.patient_id=$3)
              AND NOT EXISTS (SELECT FROM current_reservation c WHERE c.id=r.id)
              AND r.status IN ('reserved','checked_in')
              AND daterange(r.check_in_date,r.check_out_date,'[)') && daterange($4::date,$5::date,'[)')
          ) AND NOT EXISTS (
            SELECT FROM boarding.kennel_block b WHERE (b.tenant_id,b.location_id,b.kennel_id)=(k.tenant_id,k.location_id,k.id)
              AND daterange(b.starts_on,b.ends_on,'[)') && daterange($4::date,$5::date,'[)')
          ) AND NOT EXISTS (
            SELECT FROM inpatient.admission a WHERE (a.tenant_id,a.location_id,a.kennel_id)=(k.tenant_id,k.location_id,k.id)
              AND a.status='admitted'
              AND (($4::date<=clinic.today AND $5::date>clinic.today)
                OR EXISTS (SELECT FROM current_reservation WHERE status='checked_in'))
          ) ORDER BY k.code`, [...scope, input.patient_id, input.check_in_date, input.check_out_date, input.reservation_id ?? null]);
      const kennels = rows.map(kennel => ({ kennel, ...kennelFit(kennel, pet.species, size) }))
        .filter(fit => !fit.error)
        .sort((a, b) => a.rank - b.rank).map(fit => fit.kennel);
      return { species: pet.species, weight_kg: weight, size_tier: size, kennels };
    });
  }

  @RequirePermission('boarding.read')
  @Get('kennels')
  async listKennels() {
    return (await pool.query(`
      SELECT id, code, name, size, species_allowed, daily_rate_minor::text AS daily_rate_minor, active, notes
      FROM boarding.kennel
      WHERE tenant_id=$1 AND location_id=$2
      ORDER BY active DESC, code`, scope)).rows;
  }

  @RequirePermission('schedules.manage')
  @Post('kennels')
  async createKennel(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(kennelSchema, raw);
    return transaction(async db => {
      const { rows: [created] } = await db.query(`
        INSERT INTO boarding.kennel (tenant_id, location_id, code, name, size, species_allowed, daily_rate_minor, active, notes)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING id, code, name, size, species_allowed, daily_rate_minor::text AS daily_rate_minor, active, notes`,
        [...scope, input.code, input.name, input.size, input.species_allowed, input.daily_rate_minor, input.active, input.notes]);
      await audit(db, user.id, 'boarding.kennel_created', created.id);
      return created;
    }).catch(boardingConflict);
  }

  @RequirePermission('schedules.manage')
  @Patch('kennels/:kennelId')
  async updateKennel(@CurrentUser() user: AuthUser, @Param('kennelId') rawId: string, @Body() raw: unknown) {
    const kennelId = parse(id, rawId);
    const input = parse(kennelSchema, raw);
    return transaction(async db => {
      const { rows: [updated] } = await db.query(`
        UPDATE boarding.kennel
        SET code=$4, name=$5, size=$6, species_allowed=$7, daily_rate_minor=$8, active=$9, notes=$10
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3
        RETURNING id, code, name, size, species_allowed, daily_rate_minor::text AS daily_rate_minor, active, notes`,
        [...scope, kennelId, input.code, input.name, input.size, input.species_allowed, input.daily_rate_minor, input.active, input.notes]);
      const row = found(updated, 'Kennel');
      await audit(db, user.id, 'boarding.kennel_updated', row.id);
      return row;
    }).catch(boardingConflict);
  }

  @RequirePermission('boarding.read')
  @Get('calendar')
  async calendar(@Query('start') rawStart?: string, @Query('end') rawEnd?: string) {
    const startInput = parse(date.optional(), rawStart);
    const endInput = parse(date.optional(), rawEnd);
    const { rows: [loc] } = await pool.query<{ today: string }>(
      'SELECT (now() AT TIME ZONE time_zone)::date::text AS today FROM identity.location WHERE tenant_id=$1 AND id=$2',
      scope,
    );
    const today = found(loc, 'Clinic location').today;
    const start = startInput ?? today;
    const end = endInput ?? addDays(start, 7);
    if (end <= start) throw new BadRequestException('End date must be after start date.');

    const [{ rows: kennels }, { rows: reservations }, { rows: blocks }, { rows: [todayStats] }] = await Promise.all([
      pool.query<{ id: string; code: string; name: string; size: string; species_allowed: string; daily_rate_minor: string; active: boolean; notes: string }>(`
        SELECT id, code, name, size, species_allowed, daily_rate_minor::text AS daily_rate_minor, active, notes
        FROM boarding.kennel
        WHERE tenant_id=$1 AND location_id=$2
        ORDER BY active DESC, code`, scope),
      pool.query(`
        SELECT r.id, r.patient_id, r.client_id, r.kennel_id, r.assigned_staff_id,
          r.check_in_date::text AS check_in_date, r.check_out_date::text AS check_out_date,
          r.status, r.feeding_instructions, r.medication_instructions, r.belongings,
          r.emergency_contact, r.vaccines_verified, r.notes, r.cancel_reason, r.version,
          r.checked_in_at, r.checked_out_at,
          p.name AS patient, p.species, p.breed, p.alerts,
          c.name AS client, c.phone AS client_phone,
          k.code AS kennel_code, k.name AS kennel_name, k.daily_rate_minor::text AS daily_rate_minor,
          s.name AS assigned_staff
        FROM boarding.reservation r
        JOIN registry.patient p ON (p.tenant_id, p.id) = (r.tenant_id, r.patient_id)
        JOIN registry.client c ON (c.tenant_id, c.id) = (r.tenant_id, r.client_id)
        JOIN boarding.kennel k ON (k.tenant_id, k.location_id, k.id) = (r.tenant_id, r.location_id, r.kennel_id)
        LEFT JOIN identity.staff s ON (s.tenant_id, s.location_id, s.id) = (r.tenant_id, r.location_id, r.assigned_staff_id)
        WHERE r.tenant_id=$1 AND r.location_id=$2
          AND (
            (r.check_in_date < $4::date AND r.check_out_date > $3::date)
            OR (r.status = 'checked_in' AND r.check_in_date < $4::date AND r.check_out_date >= $3::date)
          )
        ORDER BY r.check_in_date, k.code`, [...scope, start, end]),
      pool.query(`
        SELECT b.id, b.kennel_id, b.starts_on::text AS starts_on, b.ends_on::text AS ends_on,
          b.block_type, b.reason, b.created_by, s.name AS created_by_name, k.code AS kennel_code
        FROM boarding.kennel_block b
        JOIN boarding.kennel k ON (k.tenant_id, k.location_id, k.id) = (b.tenant_id, b.location_id, b.kennel_id)
        JOIN identity.staff s ON (s.tenant_id, s.location_id, s.id) = (b.tenant_id, b.location_id, b.created_by)
        WHERE b.tenant_id=$1 AND b.location_id=$2
          AND b.starts_on < $4::date AND b.ends_on > $3::date
        ORDER BY b.starts_on, k.code`, [...scope, start, end]),
      pool.query<{ checked_in: string; arriving_today: string; departing_today: string; occupied_today: string; blocked_today: string }>(`
        SELECT
          (SELECT count(*) FROM boarding.reservation WHERE tenant_id=$1 AND location_id=$2 AND status='checked_in')::text AS checked_in,
          (SELECT count(*) FROM boarding.reservation WHERE tenant_id=$1 AND location_id=$2 AND status='reserved' AND check_in_date=$3::date)::text AS arriving_today,
          (SELECT count(*) FROM boarding.reservation WHERE tenant_id=$1 AND location_id=$2 AND status='checked_in' AND check_out_date=$3::date)::text AS departing_today,
          (SELECT count(DISTINCT kennel_id) FROM boarding.reservation WHERE tenant_id=$1 AND location_id=$2 AND status IN ('reserved', 'checked_in') AND check_in_date <= $3::date AND check_out_date > $3::date)::text AS occupied_today,
          (SELECT count(DISTINCT kennel_id) FROM boarding.kennel_block WHERE tenant_id=$1 AND location_id=$2 AND starts_on <= $3::date AND ends_on > $3::date)::text AS blocked_today`,
        [...scope, today]),
    ]);

    const activeKennels = kennels.filter(k => k.active).length;
    const occupiedToday = Number(todayStats?.occupied_today ?? 0);
    const blockedToday = Number(todayStats?.blocked_today ?? 0);

    return {
      start,
      end,
      today,
      kennels,
      reservations,
      blocks,
      summary: {
        checked_in: Number(todayStats?.checked_in ?? 0),
        arriving_today: Number(todayStats?.arriving_today ?? 0),
        departing_today: Number(todayStats?.departing_today ?? 0),
        active_kennels: activeKennels,
        occupied_today: occupiedToday,
        blocked_today: blockedToday,
        available_today: Math.max(0, activeKennels - occupiedToday - blockedToday),
      },
    };
  }

  @RequirePermission('boarding.manage')
  @Post('reservations')
  async createReservation(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(createReservationSchema, raw);
    return transaction(async db => {
      const { rows: [kennel] } = await db.query<KennelFit>(
        'SELECT id, code, size, species_allowed, active FROM boarding.kennel WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [...scope, input.kennel_id],
      );
      const k = found(kennel, 'Kennel');
      if (!k.active) throw new BadRequestException(`Kennel ${k.code} is inactive.`);

      const { rows: [patient] } = await db.query<{ id: string; client_id: string; species: string; deceased: boolean }>(
        'SELECT id, client_id, species, deceased FROM registry.patient WHERE tenant_id=$1 AND id=$2 FOR SHARE',
        [scope[0], input.patient_id],
      );
      const p = found(patient, 'Patient');
      if (p.deceased) throw new ConflictException('Cannot reserve boarding for a deceased patient.');
      await assertBoardingFit(db, k, p.id, p.species);

      const { rows: [{ today }] } = await db.query<{ today: string }>(`SELECT (now() AT TIME ZONE time_zone)::date::text AS today
        FROM identity.location WHERE (tenant_id,id)=($1,$2)`, scope);
      if (input.check_in_date <= today && input.check_out_date > today) await assertKennelHasNoInpatient(db, k.id);

      if (input.assigned_staff_id) {
        const { rows: [staff] } = await db.query<{ id: string; active: boolean }>(
          'SELECT id, active FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3',
          [...scope, input.assigned_staff_id],
        );
        if (!staff || !staff.active) throw new BadRequestException('Select an active staff member.');
      }

      await assertNoKennelBlocks(db, k.id, input.check_in_date, input.check_out_date);

      const { rows: [created] } = await db.query(`
        INSERT INTO boarding.reservation (
          tenant_id, location_id, client_id, patient_id, kennel_id, assigned_staff_id,
          check_in_date, check_out_date, feeding_instructions, medication_instructions,
          belongings, emergency_contact, vaccines_verified, notes
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::date, $9, $10, $11, $12, $13, $14)
        RETURNING id, status, version, check_in_date::text AS check_in_date, check_out_date::text AS check_out_date`,
        [
          ...scope, p.client_id, p.id, k.id, input.assigned_staff_id,
          input.check_in_date, input.check_out_date,
          input.feeding_instructions, input.medication_instructions,
          input.belongings, input.emergency_contact, input.vaccines_verified, input.notes,
        ]);
      await audit(db, user.id, 'boarding.reserved', created.id);
      return created;
    }).catch(boardingConflict);
  }

  @RequirePermission('boarding.manage')
  @Patch('reservations/:reservationId')
  async updateReservation(@CurrentUser() user: AuthUser, @Param('reservationId') rawId: string, @Body() raw: unknown) {
    const reservationId = parse(id, rawId);
    const input = parse(updateReservationSchema, raw);
    return transaction(async db => {
      const { rows: [existing] } = await db.query<{
        id: string;
        kennel_id: string;
        patient_id: string;
        species: string;
        status: string;
        version: number;
        today: string;
      }>(`
        SELECT r.id, r.kennel_id, r.patient_id, p.species, r.status, r.version,
          (now() AT TIME ZONE l.time_zone)::date::text AS today
        FROM boarding.reservation r
        JOIN registry.patient p ON (p.tenant_id, p.id) = (r.tenant_id, r.patient_id)
        JOIN identity.location l ON (l.tenant_id,l.id) = (r.tenant_id,r.location_id)
        WHERE r.tenant_id=$1 AND r.location_id=$2 AND r.id=$3 FOR UPDATE OF r`, [...scope, reservationId]);
      const res = found(existing, 'Boarding reservation');
      if (res.version !== input.version) {
        throw new ConflictException('This reservation changed. Refresh and try again.');
      }
      if (!['reserved', 'checked_in'].includes(res.status)) {
        throw new ConflictException('Completed or cancelled boarding stays cannot be edited.');
      }

      const { rows: [kennel] } = await db.query<KennelFit>(
        'SELECT id, code, size, species_allowed, active FROM boarding.kennel WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [...scope, input.kennel_id],
      );
      const k = found(kennel, 'Kennel');
      if (!k.active && k.id !== res.kennel_id) throw new BadRequestException(`Kennel ${k.code} is inactive.`);
      await assertBoardingFit(db, k, res.patient_id, res.species);
      if (res.status === 'checked_in' || (input.check_in_date <= res.today && input.check_out_date > res.today)) {
        await assertKennelHasNoInpatient(db, k.id);
      }

      if (input.assigned_staff_id) {
        const { rows: [staff] } = await db.query<{ id: string; active: boolean }>(
          'SELECT id, active FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3',
          [...scope, input.assigned_staff_id],
        );
        if (!staff || !staff.active) throw new BadRequestException('Select an active staff member.');
      }

      await assertNoKennelBlocks(db, k.id, input.check_in_date, input.check_out_date);

      const { rows: [updated] } = await db.query(`
        UPDATE boarding.reservation
        SET kennel_id=$4, assigned_staff_id=$5, check_in_date=$6::date, check_out_date=$7::date,
          feeding_instructions=$8, medication_instructions=$9, belongings=$10,
          emergency_contact=$11, vaccines_verified=$12, notes=$13, version=version+1
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 AND version=$14
        RETURNING id, status, version, check_in_date::text AS check_in_date, check_out_date::text AS check_out_date`,
        [
          ...scope, reservationId, k.id, input.assigned_staff_id,
          input.check_in_date, input.check_out_date,
          input.feeding_instructions, input.medication_instructions,
          input.belongings, input.emergency_contact, input.vaccines_verified, input.notes,
          input.version,
        ]);
      if (!updated) throw new ConflictException('This reservation changed. Refresh and try again.');
      await audit(db, user.id, 'boarding.updated', reservationId);
      if (res.status === 'checked_in') await publishBoardChange(db);
      return updated;
    }).catch(boardingConflict);
  }

  @RequirePermission('boarding.manage')
  @Post('reservations/:reservationId/status')
  @HttpCode(200)
  async updateStatus(@CurrentUser() user: AuthUser, @Param('reservationId') rawId: string, @Body() raw: unknown) {
    const reservationId = parse(id, rawId);
    const input = parse(reservationStatusSchema, raw);
    return transaction(async db => {
      const { rows: [existing] } = await db.query<{ id: string; kennel_id: string; patient_id: string; status: string; version: number }>(
        'SELECT id, kennel_id, patient_id, status, version FROM boarding.reservation WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [...scope, reservationId],
      );
      const res = found(existing, 'Boarding reservation');
      if (res.version !== input.version) {
        throw new ConflictException('This reservation changed. Refresh and try again.');
      }
      if (!reservationTransitions[res.status]?.includes(input.status)) {
        throw new ConflictException('This status transition is not allowed from the current boarding state.');
      }
      if (input.status === 'checked_in') {
        const { rows: [kennel] } = await db.query<{ id: string; code: string }>(
          'SELECT id, code FROM boarding.kennel WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
          [...scope, res.kennel_id],
        );
        await assertKennelHasNoInpatient(db, res.kennel_id);
        await db.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2) FOR NO KEY UPDATE', [scope[0], res.patient_id]);
        const inpatient = await db.query(`SELECT 1 FROM inpatient.admission
          WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) AND status='admitted'`, [...scope, res.patient_id]);
        if (inpatient.rowCount) throw new ConflictException('Discharge the inpatient before checking this patient into boarding.');
        const { rows: [occupant] } = await db.query<{ patient: string }>(
          `SELECT p.name AS patient
           FROM boarding.reservation r
           JOIN registry.patient p ON (p.tenant_id, p.id) = (r.tenant_id, r.patient_id)
           WHERE r.tenant_id=$1 AND r.location_id=$2 AND r.kennel_id=$3
             AND r.id<>$4 AND r.status='checked_in'
           LIMIT 1`,
          [...scope, res.kennel_id, reservationId],
        );
        if (occupant) {
          throw new ConflictException(`Kennel ${kennel?.code ?? ''} is still occupied by ${occupant.patient}. Check them out before checking in the next boarder.`);
        }
      }
      const { rows: [updated] } = await db.query(`
        UPDATE boarding.reservation
        SET status=$4,
          cancel_reason=CASE WHEN $4='cancelled' THEN $5 ELSE cancel_reason END,
          checked_in_at=CASE WHEN $4='checked_in' THEN now() ELSE checked_in_at END,
          checked_out_at=CASE WHEN $4='checked_out' THEN now() ELSE checked_out_at END,
          version=version+1
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3
        RETURNING id, status, version, checked_in_at, checked_out_at`,
        [...scope, reservationId, input.status, input.cancel_reason ?? null]);
      await audit(db, user.id, 'boarding.' + input.status, reservationId);
      if (input.status === 'checked_in' || input.status === 'checked_out') await publishBoardChange(db);
      return updated;
    }).catch(boardingConflict);
  }

  @RequirePermission('boarding.read')
  @Get('reservations/:reservationId/care-logs')
  async listCareLogs(@Param('reservationId') rawId: string) {
    const reservationId = parse(id, rawId);
    const { rows: [res] } = await pool.query(
      'SELECT id FROM boarding.reservation WHERE tenant_id=$1 AND location_id=$2 AND id=$3',
      [...scope, reservationId],
    );
    found(res, 'Boarding reservation');
    return (await pool.query(`
      SELECT l.id, l.category, l.status, l.notes, l.recorded_at, s.name AS recorded_by
      FROM boarding.care_log l
      JOIN identity.staff s ON (s.tenant_id, s.location_id, s.id) = (l.tenant_id, l.location_id, l.recorded_by)
      WHERE l.tenant_id=$1 AND l.location_id=$2 AND l.reservation_id=$3
      ORDER BY l.recorded_at DESC`, [...scope, reservationId])).rows;
  }

  @RequirePermission('boarding.manage')
  @Post('reservations/:reservationId/care-logs')
  async addCareLog(@CurrentUser() user: AuthUser, @Param('reservationId') rawId: string, @Body() raw: unknown) {
    const reservationId = parse(id, rawId);
    const input = parse(createCareLogSchema, raw);
    return transaction(async db => {
      const { rows: [res] } = await db.query<{ id: string; status: string }>(
        'SELECT id, status FROM boarding.reservation WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [...scope, reservationId],
      );
      const current = found(res, 'Boarding reservation');
      if (current.status === 'cancelled') {
        throw new ConflictException('Cannot log care for a cancelled boarding reservation.');
      }
      const { rows: [log] } = await db.query(`
        INSERT INTO boarding.care_log (tenant_id, location_id, reservation_id, category, status, notes, recorded_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING id, category, status, notes, recorded_at`,
        [...scope, reservationId, input.category, input.status, input.notes, user.id]);
      await audit(db, user.id, 'boarding.care_logged', reservationId);
      return { ...log, recorded_by: user.name };
    });
  }

  @RequirePermission('boarding.manage')
  @Post('blocks')
  async createBlock(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(createBlockSchema, raw);
    return transaction(async db => {
      const { rows: [kennel] } = await db.query<{ id: string; code: string }>(
        'SELECT id, code FROM boarding.kennel WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [...scope, input.kennel_id],
      );
      const k = found(kennel, 'Kennel');
      const { rows: [conflict] } = await db.query<{ patient: string }>(`
        SELECT p.name AS patient
        FROM boarding.reservation r
        JOIN registry.patient p ON (p.tenant_id, p.id) = (r.tenant_id, r.patient_id)
        WHERE r.tenant_id=$1 AND r.location_id=$2 AND r.kennel_id=$3
          AND r.status IN ('reserved', 'checked_in')
          AND daterange(r.check_in_date, r.check_out_date, '[)') && daterange($4::date, $5::date, '[)')
        LIMIT 1`, [...scope, k.id, input.starts_on, input.ends_on]);
      if (conflict) {
        throw new ConflictException(`Kennel ${k.code} already has a boarding reservation for ${conflict.patient} during those dates.`);
      }
      const { rows: [block] } = await db.query(`
        INSERT INTO boarding.kennel_block (tenant_id, location_id, kennel_id, starts_on, ends_on, block_type, reason, created_by)
        VALUES ($1, $2, $3, $4::date, $5::date, $6, $7, $8)
        RETURNING id, kennel_id, starts_on::text AS starts_on, ends_on::text AS ends_on, block_type, reason`,
        [...scope, k.id, input.starts_on, input.ends_on, input.block_type, input.reason, user.id]);
      await audit(db, user.id, 'boarding.block_created', block.id);
      return { ...block, kennel_code: k.code, created_by_name: user.name };
    }).catch(boardingConflict);
  }

  @RequirePermission('boarding.manage')
  @Delete('blocks/:blockId')
  async deleteBlock(@CurrentUser() user: AuthUser, @Param('blockId') rawId: string) {
    const blockId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [removed] } = await db.query(
        'DELETE FROM boarding.kennel_block WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING id',
        [...scope, blockId],
      );
      found(removed, 'Kennel block');
      await audit(db, user.id, 'boarding.block_deleted', blockId);
      return { deleted: true };
    }).catch(error => {
      if (error.code === '23503') throw new ConflictException('Discharge the inpatient to release this kennel block.');
      throw error;
    });
  }
}
