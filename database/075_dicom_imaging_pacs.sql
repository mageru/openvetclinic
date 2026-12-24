ALTER TABLE clinical.attachment
  DROP CONSTRAINT attachment_mime_type_check,
  DROP CONSTRAINT attachment_size_bytes_check,
  ADD CONSTRAINT attachment_mime_type_check
    CHECK (mime_type IN ('image/jpeg','image/png','image/webp','application/pdf','application/dicom')),
  ADD CONSTRAINT attachment_size_bytes_check
    CHECK (size_bytes BETWEEN 1 AND CASE WHEN mime_type='application/dicom' THEN 33554432 ELSE 4194304 END);

CREATE TABLE integrations.pacs_config (
  tenant_id uuid,
  location_id uuid,
  enabled boolean NOT NULL DEFAULT false,
  base_url text NOT NULL DEFAULT '',
  auth_type text NOT NULL DEFAULT 'none' CHECK (auth_type IN ('none','basic','bearer')),
  username text NOT NULL DEFAULT '',
  secret_encrypted text,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, updated_by) REFERENCES identity.staff
);

CREATE TABLE clinical.imaging_order (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  modality text NOT NULL CHECK (modality IN ('DX','CR','US','CT','MR','XA','IO','OT')),
  description text NOT NULL,
  accession_number text NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','completed','cancelled')),
  ordered_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, id, patient_id),
  UNIQUE (tenant_id, location_id, accession_number),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, ordered_by) REFERENCES identity.staff
);

CREATE TABLE clinical.imaging_study (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  order_id uuid,
  study_instance_uid text NOT NULL CHECK (study_instance_uid ~ '^[0-9]+(\.[0-9]+)*$' AND length(study_instance_uid) <= 64),
  accession_number text NOT NULL DEFAULT '',
  modality text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  study_date date,
  linked_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, study_instance_uid),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, order_id, patient_id)
    REFERENCES clinical.imaging_order (tenant_id, location_id, id, patient_id) DEFERRABLE,
  FOREIGN KEY (tenant_id, location_id, linked_by) REFERENCES identity.staff
);
CREATE INDEX imaging_study_patient ON clinical.imaging_study (tenant_id, location_id, patient_id, created_at DESC);
