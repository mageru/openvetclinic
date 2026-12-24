ALTER TABLE registry.csv_import_batch
  ADD COLUMN catalog_count integer NOT NULL DEFAULT 0 CHECK (catalog_count >= 0),
  ADD COLUMN opening_balance_count integer NOT NULL DEFAULT 0 CHECK (opening_balance_count >= 0),
  ADD COLUMN appointment_count integer NOT NULL DEFAULT 0 CHECK (appointment_count >= 0),
  ADD COLUMN reminder_count integer NOT NULL DEFAULT 0 CHECK (reminder_count >= 0);

ALTER TABLE registry.csv_import_record
  DROP CONSTRAINT csv_import_record_kind_check,
  DROP CONSTRAINT csv_import_record_pkey,
  ADD CONSTRAINT csv_import_record_kind_check
    CHECK (kind IN ('client', 'patient', 'catalog', 'opening_balance', 'appointment', 'reminder')),
  ADD PRIMARY KEY (tenant_id, location_id, source, kind, source_id);

CREATE UNIQUE INDEX csv_import_registry_source ON registry.csv_import_record (tenant_id, source, kind, source_id)
  WHERE kind IN ('client', 'patient');

CREATE TABLE billing.opening_balance (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  as_of_date date NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor integer NOT NULL CHECK (amount_minor <> 0),
  reference text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  source text NOT NULL,
  source_id text NOT NULL,
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE INDEX opening_balance_client_date ON billing.opening_balance (tenant_id, location_id, client_id, as_of_date);
