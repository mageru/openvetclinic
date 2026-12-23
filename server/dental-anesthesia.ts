import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { dentalProcedures, dentalSpecies, dentalSpeciesFor, monitoringFields, teethFor, type ClinicalBillingOptions,
  type DentalChart, type DentalEntry, type MonitoringField } from '../shared/dental-anesthesia.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { reverseChargeStock } from './inventory.js';
import { found, id, parse, required, text } from './validation.js';

const chartInput = z.object({ species: z.enum(dentalSpecies), notes: text(4000).default('') });
const toothInput = z.object({
  tooth_number: z.number().int(), finding: text(120).default(''), procedure_code: text(80).default(''),
  procedure_label: text(160).default(''), catalog_item_id: id.nullish(), provider_id: id.nullish(), notes: text(4000).default(''),
}).refine(entry => entry.finding || entry.procedure_code || entry.procedure_label || entry.catalog_item_id || entry.notes,
  { message: 'Enter a finding, procedure or note for the tooth.' });
const timestamp = z.iso.datetime({ offset: true });
const drug = z.object({ drug: required(120), dose: required(120), route: required(80), time: timestamp });
const anesthesiaInput = z.object({
  expected_updated_at: timestamp.optional(),
  asa_status: z.number().int().min(1).max(5).nullable().default(null),
  pre_med: z.array(drug).max(50).default([]), induction: z.array(drug).max(50).default([]), maintenance: z.array(drug).max(50).default([]),
  airway_notes: text(4000).default(''), fluid_rate_ml_hr: z.number().min(0).max(100000).nullable().default(null),
  recovery_status: text(120).default(''), extubated_at: timestamp.nullable().default(null), recovery_notes: text(4000).default(''),
  provider_id: id.nullish(), catalog_item_id: id.nullish(),
});
const metricKeys = Object.keys(monitoringFields) as MonitoringField[];
const monitoringInput = z.object({
  ...Object.fromEntries(metricKeys.map(key => {
    const { max, step } = monitoringFields[key];
    const schema = z.number().min(0).max(max);
    return [key, (step === 1 ? schema.int() : schema).nullish()];
  })) as Record<MonitoringField, z.ZodOptional<z.ZodNullable<z.ZodNumber>>>,
  recorded_at: timestamp.optional(), plane: text(120).default(''), notes: text(4000).default(''),
}).refine(row => metricKeys.some(key => row[key] != null) || row.plane || row.notes,
  { message: 'Enter at least one vital, plane or monitoring note.' });
const toothFields = 'id,tooth_number,finding,procedure_code,procedure_label,catalog_item_id,provider_id,notes,recorded_by,recorded_at';
const chartFields = 'species,notes,recorded_by,updated_at';
const recordFields = 'asa_status,pre_med,induction,maintenance,airway_notes,fluid_rate_ml_hr,recovery_status,extubated_at,recovery_notes,provider_id,catalog_item_id,recorded_by,updated_at';
const monitoringColumns = metricKeys.join(',');
const logFields = 'id,recorded_at,' + monitoringColumns + ',plane,notes,recorded_by';
const visitScope = '(tenant_id,location_id,appointment_id)=($1,$2,$3)';

async function chartVisit(db: PoolClient, appointmentId: string, lock = false) {
  const visit = found((await db.query<{ species: string; status: string }>(`
    SELECT p.species,a.status FROM clinical.visit v
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
    WHERE (v.tenant_id,v.location_id,v.appointment_id)=($1,$2,$3)` + (lock ? ' FOR UPDATE OF a' : ''),
  [...scope, appointmentId])).rows[0], 'Visit (check in the patient first)');
  if (lock && ['checked_out', 'cancelled', 'no_show'].includes(visit.status)) {
    throw new ConflictException('This appointment is closed.');
  }
  return visit;
}

async function chart(db: PoolClient, appointmentId: string) {
  return (await db.query<NonNullable<DentalChart['chart']>>(`SELECT ${chartFields} FROM clinical.dental_chart
    WHERE ${visitScope}`, [...scope, appointmentId])).rows[0] ?? null;
}

export async function billingProviders(db: PoolClient) {
  return (await db.query<ClinicalBillingOptions['providers'][number]>(`
    SELECT id,name FROM identity.staff WHERE (tenant_id,location_id)=($1,$2) AND active ORDER BY name,id`, scope)).rows;
}

export async function validateLineProvider(db: PoolClient, providerId?: string | null) {
  if (providerId && !(await db.query('SELECT FROM identity.staff WHERE (tenant_id,location_id,id)=($1,$2,$3)',
    [...scope, providerId])).rowCount) throw new BadRequestException('Select a provider at this location.');
}

async function clinicalOptions(db: PoolClient): Promise<ClinicalBillingOptions> {
  const catalog_items = (await db.query<ClinicalBillingOptions['catalog_items'][number]>(`
    SELECT id,description,code FROM billing.catalog_item WHERE (tenant_id,location_id)=($1,$2) AND active
    ORDER BY description,id`, scope)).rows;
  return { catalog_items, providers: await billingProviders(db) };
}

async function validateClinicalBilling(db: PoolClient, input: { provider_id?: string | null; catalog_item_id?: string | null }) {
  await validateLineProvider(db, input.provider_id);
  if (input.catalog_item_id && !(await db.query('SELECT FROM billing.catalog_item WHERE (tenant_id,location_id,id)=($1,$2,$3)',
    [...scope, input.catalog_item_id])).rowCount) throw new BadRequestException('Select a catalog item at this location.');
}

@Controller('appointments/:appointmentId')
export class DentalAnesthesiaController {
  @RequirePermission('clinical.read')
  @Get('dental')
  getDental(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string): Promise<DentalChart> {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      const visit = await chartVisit(db, appointmentId);
      const header = await chart(db, appointmentId);
      const { rows: entries } = await db.query<DentalEntry>(`SELECT ${toothFields} FROM clinical.dental_tooth_entry
        WHERE ${visitScope} ORDER BY tooth_number,recorded_at,id`, [...scope, appointmentId]);
      await audit(db, user.id, 'dental.viewed', appointmentId, { subjectType: 'appointment' });
      return { chart: header, species: header?.species ?? dentalSpeciesFor(visit.species), entries, ...await clinicalOptions(db) };
    });
  }

  @RequirePermission('clinical.write')
  @Put('dental')
  putDental(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(chartInput, raw);
    return transaction(async db => {
      await chartVisit(db, appointmentId, true);
      if ((await db.query(`SELECT FROM clinical.dental_tooth_entry WHERE ${visitScope}
        AND NOT (tooth_number=ANY($4::integer[]))`, [...scope, appointmentId, teethFor(input.species).map(tooth => tooth.number)])).rowCount) {
        throw new ConflictException('Remove tooth entries that do not exist in the selected species before changing charts.');
      }
      const { rows: [row] } = await db.query(`
        INSERT INTO clinical.dental_chart (tenant_id,location_id,appointment_id,species,notes,recorded_by)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,location_id,appointment_id) DO UPDATE
        SET species=EXCLUDED.species,notes=EXCLUDED.notes,recorded_by=EXCLUDED.recorded_by,updated_at=now()
        RETURNING ${chartFields}`, [...scope, appointmentId, input.species, input.notes, user.id]);
      await audit(db, user.id, 'dental.chart_saved', appointmentId);
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Post('dental/teeth')
  addTooth(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const entry = parse(toothInput, raw);
    return transaction(async db => {
      const visit = await chartVisit(db, appointmentId, true);
      const header = await chart(db, appointmentId);
      const species = header?.species ?? dentalSpeciesFor(visit.species);
      if (!species) throw new BadRequestException('Select and save a canine or feline chart first.');
      if (!teethFor(species).some(tooth => tooth.number === entry.tooth_number)) {
        throw new BadRequestException('That tooth number is not present in this species chart.');
      }
      await validateClinicalBilling(db, entry);
      if (!header) await db.query(`INSERT INTO clinical.dental_chart (tenant_id,location_id,appointment_id,species,recorded_by)
        VALUES ($1,$2,$3,$4,$5)`, [...scope, appointmentId, species, user.id]);
      const procedureLabel = entry.procedure_label || (Object.hasOwn(dentalProcedures, entry.procedure_code)
        ? dentalProcedures[entry.procedure_code as keyof typeof dentalProcedures] : '');
      const { rows: [row] } = await db.query(`INSERT INTO clinical.dental_tooth_entry
        (tenant_id,location_id,appointment_id,tooth_number,finding,procedure_code,procedure_label,catalog_item_id,provider_id,notes,recorded_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${toothFields}`,
      [...scope, appointmentId, entry.tooth_number, entry.finding, entry.procedure_code, procedureLabel,
        entry.catalog_item_id, entry.provider_id, entry.notes, user.id]);
      await audit(db, user.id, 'dental.tooth_recorded', row.id);
      return row;
    });
  }

  @RequirePermission('clinical.read')
  @Get('anesthesia')
  getAnesthesia(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      await chartVisit(db, appointmentId);
      const { rows: [record] } = await db.query(`SELECT ${recordFields} FROM clinical.anesthesia_record
        WHERE ${visitScope}`, [...scope, appointmentId]);
      const { rows: monitoring } = await db.query(`SELECT ${logFields} FROM clinical.anesthesia_monitoring
        WHERE ${visitScope} ORDER BY recorded_at,id`, [...scope, appointmentId]);
      await audit(db, user.id, 'anesthesia.viewed', appointmentId, { subjectType: 'appointment' });
      return { record: record ?? null, monitoring, ...await clinicalOptions(db) };
    });
  }

  @RequirePermission('clinical.write')
  @Put('anesthesia')
  putAnesthesia(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(anesthesiaInput, raw);
    return transaction(async db => {
      await chartVisit(db, appointmentId, true);
      if (input.expected_updated_at) {
        const { rows: [current] } = await db.query<{ updated_at: Date }>(`SELECT updated_at FROM clinical.anesthesia_record
          WHERE ${visitScope}`, [...scope, appointmentId]);
        if (current && current.updated_at.getTime() !== Date.parse(input.expected_updated_at)) {
          throw new ConflictException('The anesthesia record changed. Reopen it before saving your edits.');
        }
      }
      await validateClinicalBilling(db, input);
      const { rows: [row] } = await db.query(`INSERT INTO clinical.anesthesia_record
        (tenant_id,location_id,appointment_id,asa_status,pre_med,induction,maintenance,airway_notes,fluid_rate_ml_hr,
          recovery_status,extubated_at,recovery_notes,provider_id,catalog_item_id,recorded_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        ON CONFLICT (tenant_id,location_id,appointment_id) DO UPDATE SET
          asa_status=EXCLUDED.asa_status,pre_med=EXCLUDED.pre_med,induction=EXCLUDED.induction,maintenance=EXCLUDED.maintenance,
          airway_notes=EXCLUDED.airway_notes,fluid_rate_ml_hr=EXCLUDED.fluid_rate_ml_hr,recovery_status=EXCLUDED.recovery_status,
          extubated_at=EXCLUDED.extubated_at,recovery_notes=EXCLUDED.recovery_notes,provider_id=EXCLUDED.provider_id,
          catalog_item_id=EXCLUDED.catalog_item_id,recorded_by=EXCLUDED.recorded_by,
          updated_at=GREATEST(clock_timestamp(),date_trunc('milliseconds',anesthesia_record.updated_at)+interval '1 millisecond')
        RETURNING ${recordFields}`, [...scope, appointmentId, input.asa_status, JSON.stringify(input.pre_med),
        JSON.stringify(input.induction), JSON.stringify(input.maintenance), input.airway_notes, input.fluid_rate_ml_hr,
        input.recovery_status, input.extubated_at, input.recovery_notes, input.provider_id, input.catalog_item_id, user.id]);
      await audit(db, user.id, 'anesthesia.record_saved', appointmentId);
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Post('anesthesia/monitoring')
  addMonitoring(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(monitoringInput, raw);
    return transaction(async db => {
      await chartVisit(db, appointmentId, true);
      await db.query(`INSERT INTO clinical.anesthesia_record (tenant_id,location_id,appointment_id,recorded_by)
        VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,location_id,appointment_id) DO NOTHING`, [...scope, appointmentId, user.id]);
      const params = [...scope, appointmentId, input.recorded_at, ...metricKeys.map(key => input[key]), input.plane, input.notes, user.id];
      const { rows: [row] } = await db.query(`INSERT INTO clinical.anesthesia_monitoring
        (tenant_id,location_id,appointment_id,recorded_at,${monitoringColumns},plane,notes,recorded_by)
        VALUES (${params.map((_, index) => index === 3 ? 'COALESCE($4::timestamptz,clock_timestamp())' : '$' + (index + 1)).join(',')})
        RETURNING ${logFields}`, params);
      await audit(db, user.id, 'anesthesia.monitoring_recorded', row.id);
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Delete('dental/teeth/:entryId')
  deleteTooth(@CurrentUser() user: AuthUser, @Param('appointmentId') appointmentId: string, @Param('entryId') entryId: string) {
    return this.deleteEntry(user, appointmentId, entryId, 'clinical.dental_tooth_entry', 'dental.tooth_removed');
  }

  @RequirePermission('clinical.write')
  @Delete('anesthesia/monitoring/:entryId')
  deleteMonitoring(@CurrentUser() user: AuthUser, @Param('appointmentId') appointmentId: string, @Param('entryId') entryId: string) {
    return this.deleteEntry(user, appointmentId, entryId, 'clinical.anesthesia_monitoring', 'anesthesia.monitoring_removed');
  }

  private deleteEntry(user: AuthUser, rawId: string, rawEntryId: string,
    table: 'clinical.dental_tooth_entry' | 'clinical.anesthesia_monitoring', action: string) {
    const appointmentId = parse(id, rawId);
    const entryId = parse(id, rawEntryId);
    return transaction(async db => {
      await chartVisit(db, appointmentId, true);
      found((await db.query(`DELETE FROM ${table} WHERE ${visitScope} AND id=$4 RETURNING id`,
      [...scope, appointmentId, entryId])).rows[0], 'Chart entry');
      if (table === 'clinical.dental_tooth_entry') {
        const reason = 'Dental tooth entry deleted';
        const { rows } = await db.query<{ id: string }>(`UPDATE billing.charge
          SET excluded_at=now(),exclusion_reason=$5 WHERE ${visitScope} AND source_action=$4 AND excluded_at IS NULL
          RETURNING id`, [...scope, appointmentId, entryId, reason]);
        for (const row of rows) {
          await reverseChargeStock(db, row.id, user.id, reason);
          await audit(db, user.id, 'charge.excluded', row.id, { reason });
        }
      }
      await audit(db, user.id, action, entryId);
      return { id: entryId };
    });
  }
}
