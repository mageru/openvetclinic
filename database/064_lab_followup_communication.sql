ALTER TABLE clinical.lab_followup
  ADD COLUMN communication_id uuid,
  ADD FOREIGN KEY (tenant_id, location_id, communication_id) REFERENCES clinical.patient_communications;
