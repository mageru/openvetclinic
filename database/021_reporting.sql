CREATE SCHEMA reporting;

CREATE TABLE reporting.subscription (
  tenant_id uuid,
  location_id uuid,
  staff_id uuid,
  kind text CHECK (kind IN ('daily','financial','operational','clinical')),
  send_at time NOT NULL,
  next_on date NOT NULL,
  last_attempt_on date,
  last_status text CHECK (last_status IN ('sending','sent','failed','skipped')),
  claimed_at timestamptz,
  PRIMARY KEY (tenant_id, location_id, staff_id, kind),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff
);

CREATE TABLE reporting.reminder_response (
  tenant_id uuid,
  location_id uuid,
  appointment_id uuid,
  message_revision integer,
  responded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, appointment_id, message_revision),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment
);

ALTER TABLE billing.invoice_line ADD COLUMN report_category text;
