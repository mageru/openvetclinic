CREATE TABLE registry.csv_import_batch (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  source text NOT NULL,
  imported_by uuid NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  client_count integer NOT NULL CHECK (client_count >= 0),
  patient_count integer NOT NULL CHECK (patient_count >= 0),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, imported_by) REFERENCES identity.staff
);
CREATE TABLE registry.csv_import_record (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  source text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('client','patient')),
  source_id text NOT NULL,
  record_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, source, kind, source_id),
  FOREIGN KEY (tenant_id, location_id, batch_id) REFERENCES registry.csv_import_batch
);
CREATE INDEX csv_import_link ON registry.csv_import_record (tenant_id, record_id, kind);
