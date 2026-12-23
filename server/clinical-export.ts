import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { entryKinds, type EntryKind } from '../shared/clinical.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { clinicalPdf } from './pdf.js';
import { date, found, id, parse } from './validation.js';

const range = z.object({ from: date.optional(), to: date.optional() })
  .refine(r => !r.from || !r.to || r.from <= r.to, 'The start date must be on or before the end date.');

type Detail = { date: string; title: string; fields: Record<string, unknown> };
const fieldLabels: Record<string, string> = {
  SOAP: 'SOAP', weight_kg: 'Weight (kg)', venom: 'VeNom code', signed_at: 'Signed at (UTC)', recorded_at: 'Recorded at (UTC)',
  alerts: 'Patient alerts',
};
function detailLines(fields: Record<string, unknown>): string[] {
  return Object.entries(fields).flatMap(([key, value]) => {
    const label = fieldLabels[key] ?? key.replaceAll('_', ' ').replace(/^./, initial => initial.toUpperCase());
    if (value === null || value === '' || value === undefined) return [];
    if (Array.isArray(value)) return value.flatMap(item => [label + ':', ...detailLines(item)]);
    if (typeof value === 'object') return Object.keys(value).length ? [label + ':', ...detailLines(value as Record<string, unknown>)] : [];
    return (label + ': ' + String(value)).split(/\r?\n/);
  });
}

@Controller('patients/:patientId/record-export')
@RequirePermission('clinical.read', 'clinical.export')
export class ClinicalExportController {
  @Get(':format')
  async download(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('format') rawFormat: string,
    @Query() rawRange: unknown, @Res() res: Response) {
    const patientId = parse(id, rawPatient);
    const format = parse(z.enum(['pdf', 'json']), rawFormat);
    const { from = null, to = null } = parse(range, rawRange);
    const record = await transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const patient = found((await db.query(`SELECT p.name,p.species,p.breed,p.sex,p.birth_date::text,p.microchip,p.alerts,
        t.name AS clinic,l.time_zone FROM registry.patient p JOIN identity.tenant t ON t.id=p.tenant_id
        JOIN identity.location l ON (l.tenant_id,l.id)=(p.tenant_id,$2) WHERE (p.tenant_id,p.id)=($1,$3)`,
      [...scope, patientId])).rows[0], 'Patient');
      const { rows } = await db.query<Detail>(`
        WITH encounters AS (
          SELECT v.tenant_id,v.location_id,v.id,a.reason,(a.starts_at AT TIME ZONE $6)::date AS day
          FROM clinical.visit v JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
          WHERE (v.tenant_id,v.location_id,v.patient_id)=($1,$2,$3)
        ), records AS (
          SELECT e.day,'Visit: ' || e.reason AS title,e.id,
            CASE WHEN n.signed_at IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
              'SOAP',jsonb_build_object('subjective',n.subjective,'objective',n.objective,'assessment',n.assessment,'plan',n.plan,
                'weight_kg',n.weight_kg,'vitals',n.vitals,'exam',n.exam,'signed_by',n.signer_name,'signed_at',n.signed_at),
              'addendum',(SELECT jsonb_agg(jsonb_build_object('author',x.author_name,'body',x.body,'signed_at',x.signed_at) ORDER BY x.signed_at,x.id)
                FROM clinical.note_addendum x WHERE (x.tenant_id,x.location_id,x.visit_id)=(e.tenant_id,e.location_id,e.id))) END AS fields
          FROM encounters e LEFT JOIN clinical.note n ON (n.tenant_id,n.location_id,n.visit_id)=(e.tenant_id,e.location_id,e.id)
          UNION ALL SELECT e.day,'Signed consent: ' || f.title,f.id,
            jsonb_build_object('body',f.body,'signed_by',f.signer_name,'capacity',f.signer_capacity,'signed_at',f.signed_at)
          FROM encounters e JOIN clinical.consent_form f ON (f.tenant_id,f.location_id,f.visit_id)=(e.tenant_id,e.location_id,e.id)
          WHERE f.signed_at IS NOT NULL
          UNION ALL SELECT e.day,'Discharge: ' || d.title,d.id,jsonb_build_object('body',d.body)
          FROM encounters e JOIN clinical.discharge_instruction d ON (d.tenant_id,d.location_id,d.visit_id)=(e.tenant_id,e.location_id,e.id)
          UNION ALL SELECT administered_on,'Vaccination: ' || vaccine_name,id,
            jsonb_build_object('antigen',antigen,'manufacturer',manufacturer,'lot_number',lot_number,'expiration_date',expiration_date,
              'dose',dose,'route',route,'site',site,'due_on',due_on,'rabies_tag',rabies_tag,'notes',notes,'signed_at',signed_at)
          FROM clinical.vaccination WHERE (tenant_id,location_id,patient_id)=($1,$2,$3)
          UNION ALL SELECT (created_at AT TIME ZONE $6)::date,'Prescription: ' || drug,id,
            jsonb_build_object('ingredients',ingredients,'strength',trim_scale(strength)::text || ' ' || strength_unit,
              'dose',trim_scale(dose)::text || ' ' || dose_unit,'route',route,'frequency',frequency,
              'duration',duration_days::text || CASE WHEN duration_days=1 THEN ' day' ELSE ' days' END,
              'quantity',trim_scale(quantity)::text || ' ' || quantity_unit,'refills',refills,'prescriber',prescriber_name)
          FROM clinical.prescription WHERE (tenant_id,location_id,patient_id)=($1,$2,$3)
          UNION ALL SELECT COALESCE(r.latest_day,(o.ordered_at AT TIME ZONE $6)::date),'Lab order: ' || o.panel_name,o.id,
            jsonb_build_object('panel_code',o.panel_code,'destination',o.destination_type,'provider',o.provider_name,
              'accession_number',o.accession_number,'specimen',o.specimen,'status',o.status,'notes',o.notes,
              'ordered_at',o.ordered_at,'collected_at',o.collected_at,'resulted_at',o.resulted_at,'reviewed_at',o.reviewed_at,
              'review_notes',o.review_notes,'results',COALESCE(r.results,'[]'::jsonb))
          FROM clinical.lab_order o
          CROSS JOIN LATERAL (
            SELECT max(d.day) AS latest_day,
              jsonb_agg(jsonb_build_object('analyte_code',x.analyte_code,'analyte',x.analyte_name,
              'value_numeric',x.value_numeric,'value_text',x.value_text,'unit',x.unit,'ref_low',x.ref_low,
              'ref_high',x.ref_high,'ref_text',x.ref_text,'flag',x.flag,'observed_at',x.observed_at)
              ORDER BY x.observed_at,x.id) AS results
            FROM clinical.lab_result x
            CROSS JOIN LATERAL (SELECT (x.observed_at AT TIME ZONE $6)::date AS day) d
            WHERE (x.tenant_id,x.location_id,x.order_id)=(o.tenant_id,o.location_id,o.id)
              AND ($4::date IS NULL OR d.day >= $4) AND ($5::date IS NULL OR d.day <= $5)
          ) r WHERE (o.tenant_id,o.location_id,o.patient_id)=($1,$2,$3)
            AND (r.latest_day IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM clinical.lab_result x WHERE (x.tenant_id,x.location_id,x.order_id)=(o.tenant_id,o.location_id,o.id)
            ))
          UNION ALL SELECT occurred_on,title,id,
            jsonb_build_object('category',kind,'detail',detail,'venom',venom_code,'resolved_at',resolved_at)
          FROM clinical.chart_entry WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) AND kind <> 'communication'
        ) SELECT day::text AS date,title,fields FROM records
          WHERE ($4::date IS NULL OR day >= $4) AND ($5::date IS NULL OR day <= $5)
          ORDER BY day DESC,title,id`, [...scope, patientId, from, to, patient.time_zone]);
      await audit(db, user.id, 'clinical_record.exported', patientId, { subjectType: 'patient', metadata: { format, from, to } });
      return { version: 1, generated_at: new Date().toISOString(), range: { from, to }, patient, records: rows };
    });
    if (format === 'json') {
      res.attachment('clinical-record.json').json(record);
      return;
    }
    const { clinic, time_zone, ...identity } = record.patient;
    const lines = [clinic, ...detailLines(identity), 'Visit dates use ' + time_zone,
      'Date range: ' + (from ?? 'Start') + ' through ' + (to ?? 'Present'), 'Exported (UTC): ' + record.generated_at, '',
      ...(record.records.length ? record.records.flatMap(entry => [
        entry.date + ' - ' + entry.title,
        ...detailLines({ ...entry.fields, category: entryKinds[entry.fields.category as EntryKind] }), '',
      ]) : ['No clinical records in this date range.'])];
    res.attachment('clinical-record.pdf').type('application/pdf').send(await clinicalPdf('Clinical record export', lines));
  }
}
