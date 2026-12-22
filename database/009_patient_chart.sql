ALTER TABLE registry.patient
  ADD COLUMN reproductive_status text NOT NULL DEFAULT 'Unknown',
  ADD COLUMN estimated_age_months integer CHECK (estimated_age_months BETWEEN 0 AND 2400),
  ADD COLUMN estimated_age_on date,
  ADD COLUMN markings text NOT NULL DEFAULT '',
  ADD COLUMN rabies_tag text NOT NULL DEFAULT '',
  ADD COLUMN photo_data_url text,
  ADD COLUMN insurer text NOT NULL DEFAULT '',
  ADD COLUMN insurance_policy text NOT NULL DEFAULT '',
  ADD CONSTRAINT patient_age_source CHECK (birth_date IS NULL OR estimated_age_months IS NULL),
  ADD CONSTRAINT patient_estimated_age_date CHECK ((estimated_age_months IS NULL) = (estimated_age_on IS NULL));

ALTER TABLE clinical.note ADD COLUMN vitals jsonb NOT NULL DEFAULT '{}';

CREATE INDEX visit_patient_history ON clinical.visit (tenant_id, location_id, patient_id, opened_at DESC);

CREATE TABLE clinical.chart_entry (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  appointment_id uuid,
  kind text NOT NULL CHECK (kind IN ('allergy','problem','diagnosis','medication','alert','lab','image','prescription','vaccine','communication')),
  title text NOT NULL,
  detail text NOT NULL DEFAULT '',
  venom_code text,
  image_data_url text,
  occurred_on date NOT NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  author_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, appointment_id, patient_id)
    REFERENCES scheduling.appointment (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, author_id) REFERENCES identity.staff,
  CHECK ((kind IN ('problem','diagnosis')) = (venom_code IS NOT NULL)),
  CHECK (image_data_url IS NULL OR kind='image')
);

CREATE INDEX chart_entry_patient ON clinical.chart_entry (tenant_id, location_id, patient_id, occurred_on DESC, created_at DESC);
