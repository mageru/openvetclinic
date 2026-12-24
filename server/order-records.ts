import type { PoolClient } from 'pg';
import type { ClinicalOrder } from '../shared/billing.js';
import { scope } from './db.js';

export async function listClinicalOrders(db: PoolClient, appointmentId: string,
  filter: { orderId?: string; pending?: boolean; includeNotes?: boolean } = {}) {
  const { rows } = await db.query<ClinicalOrder>(`
    SELECT o.*,s.name AS provider_name,i.code AS catalog_code,i.description AS catalog_description,
      CASE WHEN c.id IS NULL THEN NULL WHEN c.excluded_at IS NULL THEN 'included' ELSE 'excluded' END AS charge_status
    FROM clinical.clinical_order o
    LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(o.tenant_id,o.location_id,o.provider_id)
    LEFT JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(o.tenant_id,o.location_id,o.catalog_item_id)
    LEFT JOIN billing.charge c ON (c.tenant_id,c.location_id,c.id)=(o.tenant_id,o.location_id,o.charge_id)
    WHERE (o.tenant_id,o.location_id,o.appointment_id)=($1,$2,$3) AND ($4::uuid IS NULL OR o.id=$4)
      AND (NOT $5 OR o.status IN ('ordered','in_progress'))
    ORDER BY o.created_at,o.id`, [...scope, appointmentId, filter.orderId ?? null, filter.pending ?? false]);
  return filter.includeNotes ? rows : rows.map(row => ({ ...row, notes: '' }));
}
