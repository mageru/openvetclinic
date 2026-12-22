ALTER TABLE registry.client
  ADD COLUMN IF NOT EXISTS reminder_email boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reminder_sms boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reminder_email_changed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_sms_changed_at timestamptz;

ALTER TABLE registry.patient ADD COLUMN IF NOT EXISTS deceased boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS scheduling.reminder_rule (
  tenant_id uuid,
  location_id uuid,
  type_id text,
  email boolean NOT NULL,
  sms boolean NOT NULL,
  lead_minutes integer NOT NULL CHECK (lead_minutes BETWEEN 1 AND 10080),
  template text NOT NULL CHECK (length(template) BETWEEN 1 AND 320),
  PRIMARY KEY (tenant_id, location_id, type_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, type_id) REFERENCES scheduling.appointment_type
);

CREATE TABLE IF NOT EXISTS scheduling.reminder (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  appointment_start timestamptz NOT NULL,
  booking_version integer NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'sms')),
  scheduled_at timestamptz NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  template text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'suppressed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  claimed_at timestamptz,
  sent_at timestamptz,
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment,
  UNIQUE (tenant_id, location_id, appointment_id, booking_version, channel)
);

CREATE INDEX IF NOT EXISTS reminder_due ON scheduling.reminder (next_attempt_at, id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS reminder_claimed ON scheduling.reminder (claimed_at) WHERE status = 'sending';
