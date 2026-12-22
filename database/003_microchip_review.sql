CREATE TABLE IF NOT EXISTS registry.microchip_review (
  tenant_id uuid,
  patient_id uuid,
  original_microchip text NOT NULL,
  PRIMARY KEY (tenant_id, patient_id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient
);
