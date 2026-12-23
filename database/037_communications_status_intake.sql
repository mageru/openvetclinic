CREATE TABLE clinical.patient_communications (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  client_id uuid NOT NULL,
  visit_id uuid,
  appointment_id uuid,
  inpatient_admission_id uuid,
  channel text NOT NULL CHECK (channel IN ('call','email','sms','in_person')),
  direction text NOT NULL CHECK (direction IN ('outbound','inbound','note')),
  category text NOT NULL CHECK (category IN ('general','status_update','intake_invite','clinical_follow_up')),
  subject text NOT NULL,
  body text NOT NULL,
  contact_value text,
  delivery_status text NOT NULL CHECK (delivery_status IN ('logged','sent','failed')),
  delivery_error text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,location_id,visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id,location_id,appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id,location_id,inpatient_admission_id) REFERENCES inpatient.admission,
  FOREIGN KEY (tenant_id,location_id,created_by) REFERENCES identity.staff
);
CREATE INDEX patient_communications_patient ON clinical.patient_communications (tenant_id,location_id,patient_id,occurred_at DESC);
CREATE INDEX patient_communications_visit ON clinical.patient_communications (tenant_id,location_id,visit_id);
CREATE INDEX patient_communications_appointment ON clinical.patient_communications (tenant_id,location_id,appointment_id);
CREATE INDEX patient_communications_admission ON clinical.patient_communications (tenant_id,location_id,inpatient_admission_id);

CREATE TABLE clinical.intake_form_requests (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL,
  visit_id uuid,
  patient_id uuid NOT NULL,
  client_id uuid NOT NULL,
  form_type text NOT NULL CHECK (form_type IN ('new_client','history_questionnaire')),
  title text NOT NULL,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','submitted','expired','revoked')),
  expires_at timestamptz NOT NULL,
  sent_channel text NOT NULL CHECK (sent_channel IN ('sms','email','link')),
  sent_to text,
  sent_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  submitted_at timestamptz,
  submitted_by_name text,
  responses jsonb,
  summary text,
  PRIMARY KEY (tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,location_id,appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id,location_id,visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,location_id,created_by) REFERENCES identity.staff
);
CREATE INDEX intake_forms_appointment ON clinical.intake_form_requests (tenant_id,location_id,appointment_id);
CREATE INDEX intake_forms_patient ON clinical.intake_form_requests (tenant_id,location_id,patient_id);
CREATE INDEX intake_forms_visit ON clinical.intake_form_requests (tenant_id,location_id,visit_id);
