import type { PoolClient } from 'pg';
import {
  convertedBundles, type Charge, type ChargeReconciliation, type EstimateLine, type MissedCharge, type ReconciliationCharge,
} from '../shared/billing.js';
import { scope } from './db.js';
import { listClinicalOrders } from './order-records.js';

export async function missedCharges(db: PoolClient, appointmentId: string) {
  const { rows: [{ charted, active, revisions, orders }] } = await db.query<{
    charted: Omit<MissedCharge, 'issue'>[];
    orders: MissedCharge[];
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
    ), uncharged_orders AS (
      SELECT o.id AS order_id,'order:' || o.id AS source_action,'clinical_order' AS kind,o.description,o.catalog_item_id,
        o.provider_id,CASE WHEN o.catalog_item_id IS NULL THEN 'missing_mapping' ELSE 'uncharged' END AS issue
      FROM clinical.clinical_order o
      WHERE (o.tenant_id,o.location_id,o.appointment_id)=($1,$2,$3) AND o.status='completed'
        AND NOT EXISTS (SELECT FROM billing.charge c
          WHERE (c.tenant_id,c.location_id,c.appointment_id)=(o.tenant_id,o.location_id,o.appointment_id)
            AND c.excluded_at IS NULL AND (c.id=o.charge_id OR c.source_action='order:' || o.id))
    )
    SELECT COALESCE((SELECT json_agg(charted ORDER BY kind,description,source_action) FROM charted),'[]') AS charted,
      COALESCE((SELECT json_agg(uncharged_orders ORDER BY description,order_id) FROM uncharged_orders),'[]') AS orders,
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
  const unmatchedCharted: MissedCharge[] = needsFallback.filter(treatment => !available.some(charge => {
    if (treatment.kind === 'anesthesia') {
      if ([charge.category, charge.price.category].some(category => category?.toLowerCase() === 'anesthesia') && take(charge)) return true;
      const part = charge.components.find(component => component.category?.toLowerCase() === 'anesthesia' && component.remaining > 0);
      if (part) return take(charge, part.item);
    }
    return treatment.kind === 'vaccination' && !treatment.catalog_item_id
      && [charge.code, charge.description].some(name => name.toLowerCase() === treatment.description.toLowerCase()) && take(charge);
  })).map(row => ({ ...row, issue: row.catalog_item_id ? 'uncharged' : 'missing_mapping' }));
  return [...unmatchedCharted, ...orders];
}

export async function chargeReconciliation(db: PoolClient, appointmentId: string, includeNotes: boolean): Promise<ChargeReconciliation> {
  const { rows } = await db.query<ReconciliationCharge & { duplicate: boolean }>(`
    WITH visit_charges AS (
      SELECT c.id,c.item_id,c.quantity,c.price,c.estimate_version,c.estimate_bundle_id,c.provider_id,s.name AS provider_name,
        c.source_action,c.excluded_at,c.exclusion_reason,
        count(*) FILTER (WHERE c.excluded_at IS NULL AND c.estimate_bundle_id IS NULL) OVER (PARTITION BY c.item_id) AS item_count,
        count(*) FILTER (WHERE c.excluded_at IS NULL) OVER (PARTITION BY c.source_action) AS source_count
      FROM billing.charge c LEFT JOIN identity.staff s
        ON (s.tenant_id,s.location_id,s.id)=(c.tenant_id,c.location_id,c.provider_id)
      WHERE (c.tenant_id,c.location_id,c.appointment_id)=($1,$2,$3)
    )
    SELECT id,item_id,quantity,price,estimate_version,estimate_bundle_id,provider_id,provider_name,
      source_action,excluded_at,exclusion_reason,excluded_at IS NULL AS duplicate
    FROM visit_charges WHERE excluded_at IS NOT NULL OR (estimate_bundle_id IS NULL AND item_count>1)
      OR (source_action IS NOT NULL AND source_count>1)
    ORDER BY price->>'description',id`, [...scope, appointmentId]);
  const result: ChargeReconciliation = {
    missed_charges: await missedCharges(db, appointmentId),
    pending_orders: await listClinicalOrders(db, appointmentId, { pending: true, includeNotes }),
    excluded_charges: [], duplicate_charges: [],
  };
  for (const { duplicate, ...charge } of rows) {
    (duplicate ? result.duplicate_charges : result.excluded_charges).push(charge);
  }
  return result;
}
