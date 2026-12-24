CREATE TABLE clinical.clinical_order (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  order_type text NOT NULL CHECK (order_type IN ('lab', 'procedure', 'prescription', 'service')),
  status text NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered', 'in_progress', 'completed', 'cancelled')),
  description text NOT NULL,
  catalog_item_id uuid,
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 999),
  price_snapshot jsonb,
  estimate_version integer,
  estimate_line_item_id uuid,
  estimate_bundle_id uuid,
  provider_id uuid,
  notes text NOT NULL DEFAULT '',
  cancelled_reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  completed_by uuid,
  cancelled_at timestamptz,
  cancelled_by uuid,
  charge_id uuid,
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, catalog_item_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, appointment_id, estimate_version) REFERENCES billing.estimate_revision,
  FOREIGN KEY (tenant_id, location_id, estimate_line_item_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, estimate_bundle_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, completed_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, cancelled_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, charge_id) REFERENCES billing.charge
);

CREATE INDEX clinical_order_appointment ON clinical.clinical_order (tenant_id, location_id, appointment_id);
CREATE INDEX clinical_order_status ON clinical.clinical_order (tenant_id, location_id, status);

DROP INDEX billing.included_estimate_charge;
CREATE UNIQUE INDEX included_estimate_charge ON billing.charge (tenant_id, location_id, appointment_id, item_id)
  WHERE estimate_version IS NOT NULL AND estimate_bundle_id IS NULL AND excluded_at IS NULL;
