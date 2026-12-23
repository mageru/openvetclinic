ALTER TABLE identity.staff
  ADD COLUMN mfa_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN mfa_required boolean NOT NULL DEFAULT false,
  ADD COLUMN mfa_secret text,
  ADD COLUMN mfa_pending_secret text,
  ADD COLUMN mfa_enrolled_at timestamptz,
  ADD COLUMN mfa_last_step bigint,
  ADD COLUMN mfa_failed_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN mfa_retry_at timestamptz,
  ADD CONSTRAINT staff_mfa_enrollment CHECK (mfa_enabled = (mfa_secret IS NOT NULL AND mfa_enrolled_at IS NOT NULL));

CREATE TABLE identity.staff_mfa_recovery_code (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  code_hash text NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, location_id, staff_id, code_hash),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff ON DELETE CASCADE
);

CREATE TABLE identity.staff_mfa_challenge (
  token_hash text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff ON DELETE CASCADE
);
CREATE INDEX staff_mfa_challenge_staff ON identity.staff_mfa_challenge (tenant_id, location_id, staff_id);

CREATE TABLE clinical.record_share (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  client_id uuid NOT NULL,
  recipient_email text NOT NULL,
  recipient_name text NOT NULL DEFAULT '',
  recipient_type text NOT NULL CHECK (recipient_type IN ('owner','clinic','other')),
  message text NOT NULL DEFAULT '',
  date_from date,
  date_to date,
  summary_pdf bytea NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','sent','unconfirmed','link_only')),
  sent_at timestamptz,
  created_by uuid NOT NULL,
  created_by_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  access_count integer NOT NULL DEFAULT 0,
  last_accessed_at timestamptz,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, revoked_by) REFERENCES identity.staff,
  CHECK (date_from <= date_to)
);
CREATE INDEX record_share_patient ON clinical.record_share (tenant_id, location_id, patient_id, created_at DESC);
CREATE INDEX record_share_client ON clinical.record_share (tenant_id, client_id);

CREATE TABLE clinical.record_share_attachment (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  share_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, share_id, attachment_id),
  FOREIGN KEY (tenant_id, location_id, share_id) REFERENCES clinical.record_share ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id, attachment_id) REFERENCES clinical.attachment ON DELETE CASCADE
);
CREATE INDEX record_share_attachment_file ON clinical.record_share_attachment (tenant_id, location_id, attachment_id);

ALTER TABLE clinical.patient_communications DROP CONSTRAINT patient_communications_category_check,
  ADD CONSTRAINT patient_communications_category_check
    CHECK (category IN ('general','status_update','intake_invite','clinical_follow_up','record_share'));
