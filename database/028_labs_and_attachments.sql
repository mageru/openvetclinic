CREATE TABLE clinical.lab_order (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  appointment_id uuid,
  visit_id uuid,
  ordered_by uuid NOT NULL,
  assigned_doctor_id uuid NOT NULL,
  destination_type text NOT NULL CHECK (destination_type IN ('in_house','reference')),
  provider_name text NOT NULL,
  panel_code text NOT NULL,
  panel_name text NOT NULL,
  accession_number text NOT NULL DEFAULT '',
  specimen text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered','collected','in_progress','resulted','reviewed','cancelled')),
  ordered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  collected_at timestamptz,
  resulted_at timestamptz,
  reviewed_at timestamptz,
  reviewed_by uuid,
  review_notes text NOT NULL DEFAULT '',
  client_notified_at timestamptz,
  client_notified_by uuid,
  client_notification_channel text CHECK (client_notification_channel IN ('phone','sms','email','in_person','portal')),
  client_notification_summary text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, appointment_id, patient_id)
    REFERENCES scheduling.appointment (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id, location_id, ordered_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, assigned_doctor_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, reviewed_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, client_notified_by) REFERENCES identity.staff
);
CREATE INDEX lab_order_patient ON clinical.lab_order (tenant_id, location_id, patient_id, ordered_at DESC);
CREATE INDEX lab_order_queue ON clinical.lab_order (tenant_id, location_id, assigned_doctor_id, status);

CREATE TABLE clinical.lab_result (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  analyte_code text NOT NULL,
  analyte_name text NOT NULL,
  value_numeric numeric(14,4),
  value_text text NOT NULL,
  unit text NOT NULL DEFAULT '',
  ref_low numeric(14,4),
  ref_high numeric(14,4),
  ref_text text NOT NULL DEFAULT '',
  flag text NOT NULL CHECK (flag IN ('normal','low','high','critical_low','critical_high','abnormal')),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, order_id, patient_id) REFERENCES clinical.lab_order (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE INDEX lab_result_order ON clinical.lab_result (tenant_id, location_id, order_id);
CREATE INDEX lab_result_trend ON clinical.lab_result (tenant_id, location_id, patient_id, analyte_code, observed_at);

CREATE TABLE clinical.lab_followup (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('phone','sms','email','in_person','portal')),
  summary text NOT NULL,
  logged_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, order_id) REFERENCES clinical.lab_order,
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff
);
CREATE INDEX lab_followup_order ON clinical.lab_followup (tenant_id, location_id, order_id);

CREATE TABLE clinical.attachment (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  appointment_id uuid,
  visit_id uuid,
  lab_order_id uuid,
  category text NOT NULL CHECK (category IN ('photo','pdf','lab_report','radiograph','consent','other')),
  title text NOT NULL,
  file_name text NOT NULL,
  mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp','application/pdf')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 4194304),
  content_base64 text NOT NULL,
  notes text NOT NULL DEFAULT '',
  uploaded_by uuid NOT NULL,
  uploaded_by_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, appointment_id, patient_id)
    REFERENCES scheduling.appointment (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id, location_id, lab_order_id, patient_id) REFERENCES clinical.lab_order (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, uploaded_by) REFERENCES identity.staff
);
CREATE INDEX attachment_patient ON clinical.attachment (tenant_id, location_id, patient_id, created_at DESC);
CREATE INDEX attachment_appointment ON clinical.attachment (tenant_id, location_id, appointment_id)
  WHERE appointment_id IS NOT NULL;
