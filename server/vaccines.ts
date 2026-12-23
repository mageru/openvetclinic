import { BadRequestException, Body, ConflictException, Controller, Get, Param, Post, StreamableFile } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, tenant, transaction } from './db.js';
import { lockStock, stockProduct, useStock } from './inventory.js';
import { certificatePdf } from './pdf.js';
import { activeRecallRule, createRecall, getRecallPatient } from './recalls.js';
import { date, found, id, parse, required, text } from './validation.js';

export const vaccination = z.object({
  appointment_id: id.nullish(), catalog_item_id: id.nullish(), stock_lot_id: id.nullish(),
  vaccine_name: required(160), antigen: text(100).default(''), manufacturer: text(120).default(''),
  lot_number: text(80).default(''), expiration_date: date.nullish(), dose: text(60).default(''),
  route: text(60).default(''), site: text(60).default(''), administered_on: date, due_on: date.nullish(),
  rabies_tag: text(60).default(''), notes: text(3000).default(''),
});
const datedVaccination = vaccination.refine(v => !v.due_on || v.due_on >= v.administered_on, 'Due date must be on or after administration.');

const rabiesWord = /(^|[^a-z0-9_])rabies([^a-z0-9_]|$)/i;
const isRabies = (name: string, antigen: string) => rabiesWord.test(name + ' ' + antigen);

export async function listVaccinations(db: PoolClient, patientId: string) {
  return (await db.query(`
    SELECT v.id,v.patient_id,v.appointment_id,v.catalog_item_id,v.stock_lot_id,v.vaccine_name,v.antigen,v.manufacturer,v.lot_number,
      v.expiration_date::text,v.dose,v.route,v.site,v.administered_on::text,v.due_on::text,v.rabies_tag,v.notes,
      v.administered_by,a.name AS administered_by_name,v.signed_by,s.name AS signed_by_name,v.signed_at,
      i.code AS catalog_code,i.description AS catalog_name
    FROM clinical.vaccination v
    JOIN identity.staff a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.administered_by)
    LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(v.tenant_id,v.location_id,v.signed_by)
    LEFT JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(v.tenant_id,v.location_id,v.catalog_item_id)
    WHERE (v.tenant_id,v.location_id,v.patient_id)=($1,$2,$3)
    ORDER BY v.administered_on DESC,v.created_at DESC,v.id`, [...scope, patientId])).rows;
}

async function certificateDetails(db: PoolClient, patientId: string, vaccineId: string, signer: string) {
  return found((await db.query(`
    SELECT v.*,v.administered_on::text,v.expiration_date::text,v.due_on::text,p.name AS patient,
      p.species,p.breed,p.sex,p.reproductive_status,p.birth_date::text,p.microchip,
      c.name AS client,c.phone,c.email,t.name AS clinic,s.name AS veterinarian,statement_timestamp() AS signing_time
    FROM clinical.vaccination v
    JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
    JOIN identity.tenant t ON t.id=v.tenant_id
    JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(v.tenant_id,v.location_id,$5)
    WHERE (v.tenant_id,v.location_id,v.patient_id,v.id)=($1,$2,$3,$4) FOR UPDATE OF v`,
  [...scope, patientId, vaccineId, signer])).rows[0], 'Vaccination');
}

export async function recordVaccination(db: PoolClient, user: AuthUser, patientId: string, v: z.infer<typeof vaccination>) {
      v = parse(datedVaccination, v);
      const { deceased } = await getRecallPatient(db, patientId, true);
      let stockLot;
      if (v.catalog_item_id) {
        await lockStock(db);
        const product = await stockProduct(db, v.catalog_item_id);
        if (product.track_stock || v.stock_lot_id) {
          if (!product.track_stock || !v.stock_lot_id) throw new BadRequestException('Select a stock lot for a tracked vaccine.');
          stockLot = found((await db.query<{ id: string; lot_number: string; expires_on: string | null }>(`
            SELECT id,lot_number,expires_on::text FROM inventory.lot WHERE (tenant_id,catalog_location_id,item_id,id)=($1,$2,$3,$4)`,
          [...scope, v.catalog_item_id, v.stock_lot_id])).rows[0], 'Vaccine stock lot');
        }
      } else if (v.stock_lot_id) throw new BadRequestException('Select the vaccine catalog item first.');
      const rabies = isRabies(v.vaccine_name, v.antigen);
      if (v.rabies_tag && !rabies) throw new BadRequestException('Enter a rabies tag only for a rabies vaccine.');
      const rule = await activeRecallRule(db, v.catalog_item_id, v.administered_on);
      const dueOn = v.due_on ?? rule?.due_on;
      const { rows: [row] } = await db.query(`
        INSERT INTO clinical.vaccination (tenant_id,location_id,patient_id,appointment_id,catalog_item_id,vaccine_name,
          antigen,manufacturer,lot_number,expiration_date,dose,route,site,administered_on,due_on,rabies_tag,notes,administered_by,stock_lot_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
      RETURNING id,patient_id,vaccine_name,antigen,administered_on::text,due_on::text,rabies_tag,signed_at,stock_lot_id,lot_number`,
      [...scope, patientId, v.appointment_id ?? null, v.catalog_item_id ?? null, v.vaccine_name, v.antigen, v.manufacturer,
        stockLot?.lot_number ?? v.lot_number, stockLot ? stockLot.expires_on : v.expiration_date ?? null,
        v.dose, v.route, v.site, v.administered_on, dueOn ?? null, v.rabies_tag, v.notes, user.id, stockLot?.id]);
      if (stockLot && v.catalog_item_id) await useStock(db, v.catalog_item_id, 1, v.administered_on,
        { actor: user.id, vaccination: row.id }, stockLot.id);
      if (v.rabies_tag) await db.query(`
        UPDATE registry.patient p SET rabies_tag=$3
        WHERE (p.tenant_id,p.id)=($1,$2) AND NOT EXISTS (
          SELECT 1 FROM clinical.vaccination v WHERE (v.tenant_id,v.patient_id)=(p.tenant_id,p.id)
            AND v.administered_on>$4 AND v.rabies_tag<>'' AND concat_ws(' ',v.vaccine_name,v.antigen) ~* $5
        )`, [tenant, patientId, v.rabies_tag, v.administered_on, rabiesWord.source]);
      if (dueOn) await createRecall(db, { patientId, deceased, actor: user.id, title: rule?.name ?? v.vaccine_name,
        dueOn, ruleId: rule?.id, itemId: v.catalog_item_id, vaccinationId: row.id,
        administeredOn: v.administered_on, vaccineName: v.vaccine_name, antigen: v.antigen });
      await audit(db, user.id, 'vaccination.created', row.id, { metadata: { patient_id: patientId } });
      return row;
}

@Controller('patients/:patientId/vaccines')
export class VaccinesController {
  @RequirePermission('clinical.read')
  @Get()
  list(@Param('patientId') rawId: string) {
    const patientId = parse(id, rawId);
    return transaction(async db => {
      await getRecallPatient(db, patientId);
      return listVaccinations(db, patientId);
    });
  }

  @RequirePermission('clinical.write')
  @Post()
  create(@CurrentUser() user: AuthUser, @Param('patientId') rawId: string, @Body() raw: unknown) {
    const patientId = parse(id, rawId);
    const v = parse(datedVaccination, raw);
    return transaction(async db => {
      if (v.appointment_id) found((await db.query(`
        SELECT id FROM scheduling.appointment WHERE (tenant_id,location_id,id,patient_id)=($1,$2,$3,$4) FOR KEY SHARE`,
      [...scope, v.appointment_id, patientId])).rows[0], 'Patient appointment');
      return recordVaccination(db, user, patientId, v);
    });
  }

  @RequirePermission('clinical.sign')
  @Post(':vaccineId/sign')
  sign(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('vaccineId') rawVaccine: string) {
    const patientId = parse(id, rawPatient);
    const vaccineId = parse(id, rawVaccine);
    return transaction(async db => {
      const v = await certificateDetails(db, patientId, vaccineId, user.id);
      if (v.signed_at) throw new ConflictException('This vaccination is already signed.');
      const title = isRabies(v.vaccine_name, v.antigen) ? 'Rabies Vaccination Certificate' : 'Vaccination Certificate';
      const lines = [
        title, v.clinic, 'Client: ' + v.client, 'Phone: ' + (v.phone || '—'), 'Email: ' + (v.email || '—'),
        'Patient: ' + v.patient, 'Species: ' + v.species, 'Breed: ' + (v.breed || '—'),
        'Sex: ' + v.sex, 'Reproductive status: ' + v.reproductive_status, 'Date of birth: ' + (v.birth_date || '—'),
        'Microchip: ' + (v.microchip || '—'), 'Rabies tag: ' + (v.rabies_tag || '—'),
        'Vaccine: ' + v.vaccine_name, 'Antigen: ' + (v.antigen || '—'), 'Manufacturer: ' + (v.manufacturer || '—'),
        'Lot number: ' + (v.lot_number || '—'), 'Expiration: ' + (v.expiration_date || '—'),
        'Dose: ' + (v.dose || '—'), 'Route: ' + (v.route || '—'), 'Site: ' + (v.site || '—'),
        'Administered on: ' + v.administered_on, 'Valid until: ' + (v.due_on || '—'),
        'Signing veterinarian: ' + v.veterinarian, 'Signed at: ' + v.signing_time.toISOString(),
      ];
      const { rows: [signed] } = await db.query(`
        UPDATE clinical.vaccination SET signed_by=$4,signed_at=$5,certificate_lines=$6
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id,signed_by,signed_at`,
      [...scope, vaccineId, user.id, v.signing_time, lines]);
      await audit(db, user.id, 'vaccination.signed', vaccineId, { metadata: { patient_id: patientId } });
      return signed;
    });
  }

  @RequirePermission('clinical.read')
  @Get(':vaccineId/certificate.pdf')
  certificate(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('vaccineId') rawVaccine: string) {
    const patientId = parse(id, rawPatient);
    const vaccineId = parse(id, rawVaccine);
    return transaction(async db => {
      const row = found((await db.query<{ certificate_lines: string[] | null }>(`
        SELECT certificate_lines FROM clinical.vaccination WHERE (tenant_id,location_id,patient_id,id)=($1,$2,$3,$4)`,
      [...scope, patientId, vaccineId])).rows[0], 'Vaccination');
      if (!row.certificate_lines) throw new ConflictException('Sign the vaccination before downloading a certificate.');
      const [title, ...lines] = row.certificate_lines;
      const pdf = certificatePdf(title, lines);
      await audit(db, user.id, 'vaccination.certificate.exported', vaccineId, { metadata: { patient_id: patientId } });
      return new StreamableFile(pdf, { type: 'application/pdf', disposition: 'attachment; filename="vaccination-certificate.pdf"' });
    });
  }
}
