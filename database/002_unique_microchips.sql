CREATE UNIQUE INDEX unique_patient_microchip
  ON registry.patient (tenant_id, lower(btrim(microchip)))
  WHERE btrim(microchip) <> '';
