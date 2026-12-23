import type { PoolClient } from 'pg';
import type { MissedCharge } from '../shared/billing.js';
import { scope } from './db.js';

export async function missedCharges(db: PoolClient, appointmentId: string) {
  const { rows } = await db.query<MissedCharge>(`
    WITH charted AS (
      SELECT t.id AS source_action, 'dental' AS kind,
        'Tooth ' || t.tooth_number || ' · ' || COALESCE(NULLIF(t.procedure_label,''),NULLIF(t.procedure_code,''),'Dental procedure') AS description,
        t.catalog_item_id,t.provider_id
      FROM clinical.dental_tooth_entry t WHERE (t.tenant_id,t.location_id,t.appointment_id)=($1,$2,$3)
        AND (t.procedure_code<>'' OR t.procedure_label<>'' OR t.catalog_item_id IS NOT NULL)
      UNION ALL
      SELECT a.appointment_id,'anesthesia','Anesthesia',a.catalog_item_id,a.provider_id FROM clinical.anesthesia_record a
      WHERE (a.tenant_id,a.location_id,a.appointment_id)=($1,$2,$3)
        AND (a.pre_med<>'[]'::jsonb OR a.induction<>'[]'::jsonb OR a.maintenance<>'[]'::jsonb OR EXISTS (
          SELECT FROM clinical.anesthesia_monitoring m
          WHERE (m.tenant_id,m.location_id,m.appointment_id)=(a.tenant_id,a.location_id,a.appointment_id)))
      UNION ALL
      SELECT v.id,'vaccination',v.vaccine_name,v.catalog_item_id,v.administered_by FROM clinical.vaccination v
      WHERE (v.tenant_id,v.location_id,v.appointment_id)=($1,$2,$3)
    ), active AS (
      SELECT c.id,c.source_action,c.item_id,c.price,i.category,i.code,i.description
      FROM billing.charge c JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(c.tenant_id,c.location_id,c.item_id)
      WHERE (c.tenant_id,c.location_id,c.appointment_id)=($1,$2,$3) AND c.excluded_at IS NULL
    )
    SELECT t.* FROM charted t WHERE NOT EXISTS (
      SELECT FROM active c WHERE c.source_action=t.source_action OR c.item_id=t.catalog_item_id
        OR (t.kind='anesthesia' AND (lower(c.category)='anesthesia' OR lower(c.price->>'category')='anesthesia'))
        OR EXISTS (SELECT FROM jsonb_array_elements(COALESCE(c.price->'components','[]')) p
          WHERE p->>'item_id'=t.catalog_item_id::text OR (t.kind='anesthesia' AND lower(p->'price'->>'category')='anesthesia'))
        OR (t.kind='vaccination' AND (
          (t.catalog_item_id IS NULL AND lower(t.description) IN (lower(c.description),lower(c.code)))
          OR EXISTS (SELECT FROM inventory.vaccination_charge v
            WHERE (v.tenant_id,v.location_id,v.vaccination_id,v.charge_id)=($1,$2,t.source_action,c.id))))
    )
    ORDER BY t.kind,t.description,t.source_action`, [...scope, appointmentId]);
  return rows;
}
