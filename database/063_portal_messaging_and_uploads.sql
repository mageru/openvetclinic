CREATE TABLE portal.message (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid,
  sender_type text NOT NULL CHECK (sender_type IN ('client','staff')),
  sender_staff_id uuid,
  sender_name text NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, sender_staff_id) REFERENCES identity.staff,
  CHECK ((sender_type = 'staff') = (sender_staff_id IS NOT NULL))
);
CREATE INDEX portal_message_thread ON portal.message (tenant_id, location_id, client_id, created_at, id);

ALTER TABLE clinical.attachment
  ALTER COLUMN uploaded_by DROP NOT NULL,
  ADD COLUMN portal_client_id uuid,
  ADD CONSTRAINT attachment_portal_client FOREIGN KEY (tenant_id, portal_client_id) REFERENCES registry.client,
  ADD CONSTRAINT attachment_uploader CHECK ((uploaded_by IS NULL) <> (portal_client_id IS NULL));
