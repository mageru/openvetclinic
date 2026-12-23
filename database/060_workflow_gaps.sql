ALTER TABLE clinical.discharge_delivery
  ADD COLUMN channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email','sms')),
  DROP CONSTRAINT discharge_delivery_pkey,
  ADD PRIMARY KEY (tenant_id,location_id,instruction_id,channel);

ALTER TABLE billing.estimate_decision
  ALTER COLUMN recorded_by DROP NOT NULL,
  ADD COLUMN source text NOT NULL DEFAULT 'clinic' CHECK (source IN ('clinic','remote')),
  ADD CHECK ((source='clinic') = (recorded_by IS NOT NULL));

CREATE TABLE billing.estimate_link (
  tenant_id uuid,
  location_id uuid,
  appointment_id uuid,
  version integer,
  token_hash text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_by uuid NOT NULL,
  PRIMARY KEY (tenant_id,location_id,token_hash),
  FOREIGN KEY (tenant_id,location_id,appointment_id,version) REFERENCES billing.estimate_revision,
  FOREIGN KEY (tenant_id,location_id,created_by) REFERENCES identity.staff
);

ALTER TABLE billing.charge
  ADD COLUMN estimate_bundle_id uuid,
  ADD FOREIGN KEY (tenant_id,location_id,estimate_bundle_id) REFERENCES billing.catalog_item,
  ADD CHECK (estimate_bundle_id IS NULL OR estimate_version IS NOT NULL);

CREATE UNIQUE INDEX charge_estimate_bundle_component ON billing.charge
  (tenant_id,location_id,appointment_id,estimate_version,estimate_bundle_id,item_id)
  WHERE estimate_bundle_id IS NOT NULL AND excluded_at IS NULL;

ALTER TABLE scheduling.appointment
  ADD COLUMN physical_location text,
  ADD COLUMN location_updated_at timestamptz;
