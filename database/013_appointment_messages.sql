DO $$
BEGIN
IF EXISTS (SELECT FROM public.schema_migration WHERE name = '009_appointment_messages.sql') THEN
  RETURN;
END IF;

ALTER TABLE scheduling.appointment ADD COLUMN message_revision integer NOT NULL DEFAULT 1;
ALTER TABLE scheduling.transition ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE audit.event ALTER COLUMN actor_id DROP NOT NULL;

ALTER TABLE registry.client ADD COLUMN appointment_contact text NOT NULL DEFAULT 'any'
  CHECK (appointment_contact IN ('any', 'email', 'sms'));

ALTER TABLE scheduling.reminder_rule
  ADD COLUMN confirmation_email boolean NOT NULL DEFAULT false,
  ADD COLUMN confirmation_sms boolean NOT NULL DEFAULT false,
  ADD COLUMN confirmation_lead_minutes integer NOT NULL DEFAULT 0 CHECK (confirmation_lead_minutes BETWEEN 0 AND 60),
  ADD COLUMN confirmation_template text NOT NULL DEFAULT 'Booking confirmation from {clinic}: Your appointment is on {date} at {time}.'
    CHECK (length(confirmation_template) BETWEEN 1 AND 320);

ALTER TABLE scheduling.reminder
  ADD COLUMN kind text NOT NULL DEFAULT 'reminder' CHECK (kind IN ('confirmation', 'reminder')),
  ADD COLUMN message_revision integer NOT NULL DEFAULT 1,
  ADD COLUMN provider_sid text UNIQUE,
  ADD COLUMN delivered_at timestamptz,
  DROP CONSTRAINT reminder_status_check,
  ADD CONSTRAINT reminder_status_check CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'failed', 'suppressed'));
ALTER TABLE scheduling.reminder
  DROP CONSTRAINT reminder_tenant_id_location_id_appointment_id_booking_versi_key,
  ADD UNIQUE (tenant_id, location_id, appointment_id, booking_version, channel, kind);

CREATE TABLE scheduling.sms_event (
  tenant_id uuid REFERENCES identity.tenant,
  sid text,
  PRIMARY KEY (tenant_id, sid)
);
CREATE TABLE scheduling.sms_opt_out (
  tenant_id uuid REFERENCES identity.tenant,
  phone text,
  PRIMARY KEY (tenant_id, phone)
);
END;
$$;
