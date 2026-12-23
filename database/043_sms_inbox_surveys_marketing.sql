ALTER TABLE registry.client
  ADD COLUMN marketing_email boolean NOT NULL DEFAULT false,
  ADD COLUMN marketing_sms boolean NOT NULL DEFAULT false,
  ADD COLUMN marketing_email_changed_at timestamptz,
  ADD COLUMN marketing_sms_changed_at timestamptz,
  ADD COLUMN marketing_consent_source text;

CREATE TABLE clinical.sms_threads (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  phone text NOT NULL,
  client_id uuid,
  patient_id uuid,
  assigned_staff_id uuid,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count>=0),
  last_message_at timestamptz,
  last_message_preview text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,location_id,id),
  UNIQUE (tenant_id,location_id,phone),
  CHECK (phone ~ '^[+][1-9][0-9]{7,14}$'),
  CHECK (patient_id IS NULL OR client_id IS NOT NULL),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id,location_id,assigned_staff_id) REFERENCES identity.staff
);
CREATE INDEX sms_threads_activity ON clinical.sms_threads (tenant_id,location_id,last_message_at DESC);

CREATE TABLE clinical.sms_messages (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  body text NOT NULL,
  from_phone text NOT NULL,
  to_phone text NOT NULL,
  provider_sid text,
  delivery_status text NOT NULL CHECK (delivery_status IN ('received','sent','failed')),
  delivery_error text,
  sent_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,location_id,thread_id) REFERENCES clinical.sms_threads,
  FOREIGN KEY (tenant_id,location_id,sent_by) REFERENCES identity.staff
);
CREATE INDEX sms_messages_thread ON clinical.sms_messages (tenant_id,location_id,thread_id,created_at);

CREATE TABLE clinical.sms_templates (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  body text NOT NULL,
  category text NOT NULL DEFAULT '',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,location_id,created_by) REFERENCES identity.staff
);

CREATE TABLE clinical.survey_settings (
  tenant_id uuid,
  location_id uuid,
  google_review_url text,
  min_rating_for_review integer NOT NULL DEFAULT 4 CHECK (min_rating_for_review BETWEEN 1 AND 5),
  default_message text NOT NULL DEFAULT 'Thank you for visiting. Please tell us about your experience:',
  enabled boolean NOT NULL DEFAULT true,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,location_id),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,location_id,updated_by) REFERENCES identity.staff
);
INSERT INTO clinical.survey_settings (tenant_id,location_id) SELECT tenant_id,id FROM identity.location;

CREATE TABLE clinical.visit_surveys (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  visit_id uuid,
  appointment_id uuid,
  patient_id uuid NOT NULL,
  client_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','submitted','expired','revoked')),
  sent_channel text NOT NULL CHECK (sent_channel IN ('sms','email','link')),
  sent_to text,
  expires_at timestamptz NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  submitted_at timestamptz,
  rating integer CHECK (rating BETWEEN 1 AND 5),
  nps_score integer CHECK (nps_score BETWEEN 0 AND 10),
  comment text,
  review_prompted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id,location_id,id),
  CHECK (visit_id IS NOT NULL OR appointment_id IS NOT NULL),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,location_id,visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id,location_id,appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,location_id,created_by) REFERENCES identity.staff
);
CREATE INDEX visit_surveys_sent ON clinical.visit_surveys (tenant_id,location_id,sent_at DESC);

CREATE TABLE clinical.marketing_campaigns (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email','sms')),
  subject text NOT NULL,
  body text NOT NULL,
  segment_filter jsonb NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sending','sent','failed')),
  audience_count integer NOT NULL DEFAULT 0,
  sent_count integer NOT NULL DEFAULT 0,
  suppressed_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  created_by uuid NOT NULL,
  sent_by uuid,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,location_id,created_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id,location_id,sent_by) REFERENCES identity.staff
);

CREATE TABLE clinical.marketing_campaign_recipients (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  audience_client_id uuid NOT NULL,
  client_id uuid,
  patient_id uuid,
  contact_value text,
  status text NOT NULL CHECK (status IN ('sent','suppressed','failed')),
  suppression_reason text,
  delivery_error text,
  sent_at timestamptz,
  unsubscribe_signed_revision timestamptz,
  unsubscribe_current_revision timestamptz,
  PRIMARY KEY (tenant_id,location_id,id),
  UNIQUE (tenant_id,location_id,campaign_id,audience_client_id),
  FOREIGN KEY (tenant_id,location_id,campaign_id) REFERENCES clinical.marketing_campaigns,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client ON DELETE SET NULL (client_id),
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient ON DELETE SET NULL (patient_id)
);
CREATE INDEX marketing_recipients_client ON clinical.marketing_campaign_recipients (tenant_id,client_id);
