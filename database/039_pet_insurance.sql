CREATE TABLE billing.insurance_policy (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  insurer text NOT NULL,
  policy_number text NOT NULL,
  holder text NOT NULL DEFAULT '',
  starts_on date,
  ends_on date,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  CHECK (ends_on >= starts_on)
);
CREATE INDEX insurance_policy_patient ON billing.insurance_policy (tenant_id, patient_id, location_id);

INSERT INTO billing.insurance_policy (tenant_id,location_id,patient_id,insurer,policy_number)
SELECT p.tenant_id,l.id,p.id,p.insurer,p.insurance_policy FROM registry.patient p
JOIN LATERAL (SELECT id FROM identity.location WHERE tenant_id=p.tenant_id ORDER BY id LIMIT 1) l ON true
WHERE btrim(p.insurer)<>'' AND btrim(p.insurance_policy)<>'';

CREATE TABLE billing.insurance_claim (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  policy_id uuid NOT NULL,
  insurer text NOT NULL,
  policy_number text NOT NULL,
  holder text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','denied','paid')),
  claim_reference text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, invoice_id, policy_id),
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice,
  FOREIGN KEY (tenant_id, location_id, policy_id) REFERENCES billing.insurance_policy
);
