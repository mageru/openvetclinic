CREATE SCHEMA portal;

CREATE TABLE portal.magic_link (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  household_member_id uuid,
  email text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,client_id,household_member_id) REFERENCES registry.household_member
    ON DELETE SET NULL (household_member_id) ON UPDATE CASCADE
);

CREATE TABLE portal.session (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  household_member_id uuid,
  email text NOT NULL,
  display_name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  last_activity_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,client_id,household_member_id) REFERENCES registry.household_member
    ON DELETE SET NULL (household_member_id) ON UPDATE CASCADE
);

CREATE INDEX portal_magic_link_contact ON portal.magic_link (tenant_id,client_id,household_member_id);
CREATE INDEX portal_session_contact ON portal.session (tenant_id,client_id,household_member_id);

CREATE TABLE portal.appointment_request (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  appointment_type text NOT NULL,
  preferred_date date NOT NULL,
  preferred_window text NOT NULL CHECK (preferred_window IN ('morning','afternoon','any')),
  reason text NOT NULL,
  notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','scheduled','declined','cancelled')),
  appointment_id uuid,
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id,appointment_type) REFERENCES scheduling.appointment_type,
  FOREIGN KEY (tenant_id,location_id,appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id,location_id,reviewed_by) REFERENCES identity.staff,
  CHECK ((status='scheduled') = (appointment_id IS NOT NULL))
);

CREATE INDEX portal_appointment_household ON portal.appointment_request (tenant_id,location_id,client_id,created_at DESC);
CREATE INDEX portal_appointment_queue ON portal.appointment_request (tenant_id,location_id,created_at) WHERE status='pending';
CREATE UNIQUE INDEX portal_appointment_fulfillment ON portal.appointment_request
  (tenant_id,location_id,appointment_id) WHERE appointment_id IS NOT NULL;

CREATE TABLE clinical.prescription_refill_request (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prescription_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  client_id uuid NOT NULL,
  requested_by_name text NOT NULL,
  requested_by_email text NOT NULL,
  notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','cancelled')),
  refill_number integer CHECK (refill_number > 0),
  reviewed_by uuid,
  reviewed_by_name text,
  reviewed_at timestamptz,
  decision_notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,location_id,prescription_id) REFERENCES clinical.prescription,
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,location_id,reviewed_by) REFERENCES identity.staff,
  CHECK ((status='approved') = (refill_number IS NOT NULL)),
  UNIQUE (tenant_id,location_id,prescription_id,refill_number)
);

CREATE UNIQUE INDEX prescription_refill_pending ON clinical.prescription_refill_request
  (tenant_id,location_id,prescription_id) WHERE status='pending';
CREATE INDEX prescription_refill_household ON clinical.prescription_refill_request (tenant_id,location_id,client_id,created_at DESC);
CREATE INDEX prescription_refill_queue ON clinical.prescription_refill_request (tenant_id,location_id,status,created_at);
