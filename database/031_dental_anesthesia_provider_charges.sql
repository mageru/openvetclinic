CREATE TABLE clinical.dental_chart (
  tenant_id uuid,
  location_id uuid,
  appointment_id uuid,
  species text NOT NULL CHECK (species IN ('canine', 'feline')),
  notes text NOT NULL DEFAULT '',
  recorded_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, appointment_id),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES clinical.visit (tenant_id, location_id, appointment_id),
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);

CREATE TABLE clinical.dental_tooth_entry (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL,
  tooth_number integer NOT NULL,
  finding text NOT NULL DEFAULT '',
  procedure_code text NOT NULL DEFAULT '',
  procedure_label text NOT NULL DEFAULT '',
  catalog_item_id uuid,
  provider_id uuid,
  notes text NOT NULL DEFAULT '',
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES clinical.dental_chart,
  FOREIGN KEY (tenant_id, location_id, catalog_item_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE INDEX dental_tooth_entry_chart ON clinical.dental_tooth_entry (tenant_id, location_id, appointment_id, tooth_number);

CREATE TABLE clinical.anesthesia_record (
  tenant_id uuid,
  location_id uuid,
  appointment_id uuid,
  asa_status integer CHECK (asa_status BETWEEN 1 AND 5),
  pre_med jsonb NOT NULL DEFAULT '[]',
  induction jsonb NOT NULL DEFAULT '[]',
  maintenance jsonb NOT NULL DEFAULT '[]',
  airway_notes text NOT NULL DEFAULT '',
  fluid_rate_ml_hr double precision,
  recovery_status text NOT NULL DEFAULT '',
  extubated_at timestamptz,
  recovery_notes text NOT NULL DEFAULT '',
  provider_id uuid,
  catalog_item_id uuid,
  recorded_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, appointment_id),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES clinical.visit (tenant_id, location_id, appointment_id),
  FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, catalog_item_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);

CREATE TABLE clinical.anesthesia_monitoring (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL,
  heart_rate integer,
  respiratory_rate integer,
  spo2 double precision,
  etco2 double precision,
  temp_c double precision,
  systolic_bp double precision,
  diastolic_bp double precision,
  mean_bp double precision,
  vaporizer_pct double precision,
  oxygen_l_min double precision,
  plane text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  recorded_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES clinical.anesthesia_record,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE INDEX anesthesia_monitoring_record ON clinical.anesthesia_monitoring (tenant_id, location_id, appointment_id, recorded_at, id);

ALTER TABLE billing.charge ADD COLUMN provider_id uuid,
  ADD FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff;
ALTER TABLE billing.invoice_line ADD COLUMN provider_id uuid,
  ADD FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff;

ALTER TABLE billing.charge DROP CONSTRAINT charge_tenant_id_location_id_appointment_id_source_action_key;
CREATE UNIQUE INDEX included_charge_source ON billing.charge (tenant_id, location_id, appointment_id, source_action)
  WHERE excluded_at IS NULL;
