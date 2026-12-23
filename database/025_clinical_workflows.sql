CREATE TABLE clinical.document_template (
  tenant_id uuid,
  location_id uuid,
  kind text CHECK (kind IN ('anesthesia','surgery','euthanasia','discharge')),
  title text NOT NULL,
  body text NOT NULL,
  PRIMARY KEY (tenant_id, location_id, kind),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);

CREATE TABLE clinical.consent_form (
  tenant_id uuid,
  location_id uuid,
  visit_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('anesthesia','surgery','euthanasia')),
  title text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  issued_by uuid NOT NULL,
  signer_name text,
  signer_capacity text,
  witnessed_by uuid,
  signed_at timestamptz,
  pdf bytea,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id, location_id, issued_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, witnessed_by) REFERENCES identity.staff,
  CHECK (num_nonnulls(signer_name, signer_capacity, witnessed_by, signed_at, pdf) IN (0,5))
);
CREATE INDEX consent_visit ON clinical.consent_form (tenant_id, location_id, visit_id, created_at);

CREATE FUNCTION clinical.protect_signed_consent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.signed_at IS NOT NULL THEN RAISE EXCEPTION 'Signed consent forms cannot be changed'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_signed_consent BEFORE UPDATE OR DELETE ON clinical.consent_form
  FOR EACH ROW EXECUTE FUNCTION clinical.protect_signed_consent();

CREATE TABLE clinical.discharge_instruction (
  tenant_id uuid,
  location_id uuid,
  visit_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  title text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff
);
CREATE INDEX discharge_visit ON clinical.discharge_instruction (tenant_id, location_id, visit_id, created_at);
CREATE TRIGGER immutable_discharge BEFORE UPDATE OR DELETE ON clinical.discharge_instruction
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

CREATE TABLE clinical.discharge_delivery (
  tenant_id uuid,
  location_id uuid,
  instruction_id uuid,
  recipient text NOT NULL,
  token_hash text UNIQUE,
  expires_at timestamptz NOT NULL,
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','unconfirmed')),
  sent_at timestamptz,
  PRIMARY KEY (tenant_id, location_id, instruction_id),
  FOREIGN KEY (tenant_id, location_id, instruction_id) REFERENCES clinical.discharge_instruction,
  FOREIGN KEY (tenant_id, location_id, requested_by) REFERENCES identity.staff,
  CHECK ((status='sent') = (sent_at IS NOT NULL))
);

CREATE TABLE clinical.staff_task (
  tenant_id uuid,
  location_id uuid,
  visit_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  title text NOT NULL,
  notes text NOT NULL DEFAULT '',
  assignee_id uuid NOT NULL,
  due_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  completed_at timestamptz,
  completed_by uuid,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id, location_id, assignee_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, completed_by) REFERENCES identity.staff,
  CHECK ((completed_at IS NULL) = (completed_by IS NULL))
);
CREATE INDEX staff_task_visit ON clinical.staff_task (tenant_id, location_id, visit_id, due_on);
CREATE INDEX staff_task_open_due ON clinical.staff_task (tenant_id, location_id, due_on) WHERE completed_at IS NULL;
