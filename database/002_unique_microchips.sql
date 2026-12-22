LOCK TABLE registry.patient IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE registry.microchip_review (
  tenant_id uuid,
  patient_id uuid,
  original_microchip text NOT NULL,
  PRIMARY KEY (tenant_id, patient_id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient
);

WITH duplicates AS (
  SELECT tenant_id, lower(btrim(microchip)) AS chip
  FROM registry.patient
  WHERE btrim(microchip) <> ''
  GROUP BY 1, 2 HAVING count(*) > 1
), quarantined AS (
  INSERT INTO registry.microchip_review (tenant_id, patient_id, original_microchip)
  SELECT p.tenant_id, p.id, p.microchip
  FROM registry.patient p
  JOIN duplicates d ON d.tenant_id = p.tenant_id AND d.chip = lower(btrim(p.microchip))
  RETURNING tenant_id, patient_id
)
UPDATE registry.patient p SET microchip = ''
FROM quarantined q WHERE p.tenant_id = q.tenant_id AND p.id = q.patient_id;

CREATE UNIQUE INDEX unique_patient_microchip
  ON registry.patient (tenant_id, lower(btrim(microchip)))
  WHERE btrim(microchip) <> '';
