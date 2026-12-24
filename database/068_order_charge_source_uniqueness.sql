DROP INDEX billing.included_estimate_charge;
CREATE UNIQUE INDEX included_estimate_charge ON billing.charge (tenant_id, location_id, appointment_id, item_id)
  WHERE estimate_version IS NOT NULL AND estimate_bundle_id IS NULL AND excluded_at IS NULL
    AND (source_action IS NULL OR source_action NOT LIKE 'order:%');
