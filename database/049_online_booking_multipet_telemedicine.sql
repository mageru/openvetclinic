ALTER TABLE scheduling.appointment_type
  ADD COLUMN is_telemedicine boolean NOT NULL DEFAULT false,
  ADD COLUMN online_bookable boolean NOT NULL DEFAULT false,
  ADD COLUMN online_allow_new_clients boolean NOT NULL DEFAULT true,
  ADD COLUMN online_lead_time_hours integer NOT NULL DEFAULT 2 CHECK (online_lead_time_hours BETWEEN 0 AND 168),
  ADD COLUMN online_max_days_ahead integer NOT NULL DEFAULT 30 CHECK (online_max_days_ahead BETWEEN 1 AND 180),
  ADD COLUMN online_deposit_cents integer NOT NULL DEFAULT 0 CHECK (online_deposit_cents >= 0);

ALTER TABLE scheduling.appointment
  ADD COLUMN video_link text CHECK (video_link LIKE 'https://%'),
  ADD COLUMN booked_online boolean NOT NULL DEFAULT false,
  ADD COLUMN deposit_required_cents integer NOT NULL DEFAULT 0 CHECK (deposit_required_cents >= 0);

CREATE TABLE scheduling.appointment_patient (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, appointment_id, patient_id),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient
);
CREATE INDEX appointment_patient_lookup ON scheduling.appointment_patient (tenant_id, patient_id);
INSERT INTO scheduling.appointment_patient (tenant_id, location_id, appointment_id, patient_id)
SELECT tenant_id, location_id, id, patient_id FROM scheduling.appointment;

CREATE FUNCTION scheduling.insert_primary_appointment_patient() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO scheduling.appointment_patient (tenant_id, location_id, appointment_id, patient_id)
  VALUES (NEW.tenant_id, NEW.location_id, NEW.id, NEW.patient_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER insert_primary_appointment_patient AFTER INSERT ON scheduling.appointment
FOR EACH ROW EXECUTE FUNCTION scheduling.insert_primary_appointment_patient();

CREATE TABLE scheduling.appointment_type_provider (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  type_id text NOT NULL,
  provider_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, type_id, provider_id),
  FOREIGN KEY (tenant_id, type_id) REFERENCES scheduling.appointment_type ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff
);

CREATE TABLE portal.booking_verification (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  contact_channel text NOT NULL CHECK (contact_channel IN ('email', 'sms')),
  contact_value text NOT NULL,
  requester_ip text NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);
CREATE INDEX booking_verification_recent ON portal.booking_verification (tenant_id, location_id, created_at);

INSERT INTO scheduling.appointment_type
  (tenant_id,id,name,duration_minutes,provider_role,is_telemedicine,online_bookable)
SELECT id,'telemedicine','Telemedicine Video Consult',20,'veterinarian',true,
  id='00000000-0000-4000-8000-000000000001' FROM identity.tenant
ON CONFLICT DO NOTHING;

UPDATE scheduling.appointment_type SET online_bookable=true
WHERE (tenant_id,id)=('00000000-0000-4000-8000-000000000001','wellness');
