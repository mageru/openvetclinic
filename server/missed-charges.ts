import type { PoolClient } from 'pg';
import { convertedBundles, type Charge, type EstimateLine, type MissedCharge } from '../shared/billing.js';
import { scope } from './db.js';

export async function missedCharges(db: PoolClient, appointmentId: string) {
  const { rows: [{ charted, active, revisions }] } = await db.query<{
    charted: MissedCharge[];
    active: (Charge & { source_action: string | null;
      category: string; code: string; description: string; vaccinations: string[] })[];
    revisions: { version: number; lines: EstimateLine[] }[];
  }>(`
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
      SELECT c.id,c.source_action,c.item_id,c.quantity,c.price,c.estimate_version,c.estimate_bundle_id,i.category,i.code,i.description,
        ARRAY(SELECT v.vaccination_id FROM inventory.vaccination_charge v
          WHERE (v.tenant_id,v.location_id,v.charge_id)=(c.tenant_id,c.location_id,c.id)) AS vaccinations
      FROM billing.charge c JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(c.tenant_id,c.location_id,c.item_id)
      WHERE (c.tenant_id,c.location_id,c.appointment_id)=($1,$2,$3) AND c.excluded_at IS NULL
    )
    SELECT COALESCE((SELECT json_agg(charted ORDER BY kind,description,source_action) FROM charted),'[]') AS charted,
      COALESCE((SELECT json_agg(active ORDER BY id) FROM active),'[]') AS active,
      COALESCE((SELECT json_agg(e ORDER BY e.version DESC) FROM (
        SELECT version,lines FROM billing.estimate_revision
        WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3)
          AND version IN (SELECT estimate_version FROM active WHERE estimate_bundle_id IS NOT NULL)
      ) e),'[]') AS revisions`, [...scope, appointmentId]);
  const available = active.map(charge => ({
    ...charge,
    components: (charge.price.components ?? []).map(part => ({
      item: part.item_id, category: part.price.category, perBundle: part.quantity, remaining: part.quantity * charge.quantity,
    })),
  }));
  const bundles = revisions.flatMap(({ version, lines }) => convertedBundles(version, lines, available));
  function takeBundle(item: string) {
    const bundle = bundles.find(row => row.item_id === item &&
      row.parts.every(({ charge, perBundle }) => (charge?.quantity ?? 0) >= perBundle));
    if (!bundle) return false;
    for (const { charge, perBundle } of bundle.parts) if (charge) charge.quantity -= perBundle;
    return true;
  }
  function take(charge: typeof available[number], item?: string | null) {
    if (item && item !== charge.item_id) {
      const part = charge.components.find(component => component.item === item && component.remaining > 0);
      if (!part) return false;
      part.remaining--;
      return true;
    }
    if (!charge.quantity || charge.components.some(part => part.remaining < part.perBundle)) return false;
    charge.quantity--;
    for (const part of charge.components) part.remaining -= part.perBundle;
    return true;
  }
  const unmatched = charted.filter(treatment => !available.some(charge =>
    charge.source_action === treatment.source_action && (take(charge, treatment.catalog_item_id) || take(charge))));
  const unlinked = unmatched.filter(treatment => treatment.kind !== 'vaccination' || !available.some(charge =>
    charge.vaccinations.includes(treatment.source_action) && take(charge, treatment.catalog_item_id)));
  const needsFallback = unlinked.filter(treatment => !treatment.catalog_item_id ||
    !(available.some(charge => take(charge, treatment.catalog_item_id)) || takeBundle(treatment.catalog_item_id)));
  return needsFallback.filter(treatment => !available.some(charge => {
    if (treatment.kind === 'anesthesia') {
      if ([charge.category, charge.price.category].some(category => category?.toLowerCase() === 'anesthesia') && take(charge)) return true;
      const part = charge.components.find(component => component.category?.toLowerCase() === 'anesthesia' && component.remaining > 0);
      if (part) return take(charge, part.item);
    }
    return treatment.kind === 'vaccination' && !treatment.catalog_item_id
      && [charge.code, charge.description].some(name => name.toLowerCase() === treatment.description.toLowerCase()) && take(charge);
  }));
}
