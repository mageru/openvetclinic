CREATE TABLE clinical.prescription (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  drug text NOT NULL,
  ingredients text NOT NULL,
  strength numeric(14,6) NOT NULL CHECK (strength > 0),
  strength_unit text NOT NULL,
  dose numeric(14,6) NOT NULL CHECK (dose > 0),
  dose_unit text NOT NULL,
  route text NOT NULL,
  frequency text NOT NULL,
  duration_days integer NOT NULL CHECK (duration_days > 0),
  quantity numeric(14,6) NOT NULL CHECK (quantity > 0),
  quantity_unit text NOT NULL,
  refills integer NOT NULL CHECK (refills >= 0),
  prescriber_id uuid NOT NULL,
  prescriber_name text NOT NULL,
  safety jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, prescriber_id) REFERENCES identity.staff
);

CREATE INDEX prescription_patient ON clinical.prescription (tenant_id, location_id, patient_id, created_at DESC);
CREATE TRIGGER immutable_prescription BEFORE UPDATE OR DELETE ON clinical.prescription
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

CREATE TABLE clinical.controlled_bottle (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  bottle_code text NOT NULL,
  drug text NOT NULL,
  strength numeric(14,6) NOT NULL CHECK (strength > 0),
  strength_unit text NOT NULL,
  schedule text NOT NULL CHECK (schedule IN ('II','III','IV','V')),
  lot text NOT NULL,
  unit text NOT NULL,
  opening_quantity numeric(14,6) NOT NULL CHECK (opening_quantity > 0),
  received_on date NOT NULL,
  supplier_name text NOT NULL,
  supplier_address text NOT NULL,
  supplier_registration text NOT NULL,
  receipt_reference text NOT NULL,
  registrant_name text NOT NULL,
  registrant_address text NOT NULL,
  registrant_number text NOT NULL,
  recorded_by uuid NOT NULL,
  recorded_by_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, bottle_code),
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);

CREATE TABLE clinical.controlled_entry (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  bottle_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('dispense','waste','count')),
  amount numeric(14,6) NOT NULL CHECK (amount >= 0 AND (kind='count' OR amount > 0)),
  balance_before numeric(14,6) NOT NULL CHECK (balance_before >= 0),
  balance_after numeric(14,6) NOT NULL CHECK (balance_after >= 0),
  patient_id uuid,
  prescription_id uuid,
  patient_name text,
  client_name text,
  client_address text,
  reference text NOT NULL,
  actor_id uuid NOT NULL,
  actor_name text NOT NULL,
  witness_id uuid,
  witness_name text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  witnessed_at timestamptz,
  cancelled_at timestamptz,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, bottle_id) REFERENCES clinical.controlled_bottle,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, prescription_id) REFERENCES clinical.prescription,
  FOREIGN KEY (tenant_id, location_id, actor_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, witness_id) REFERENCES identity.staff,
  CHECK ((kind='dispense') = (prescription_id IS NOT NULL)),
  CHECK (kind <> 'dispense' OR (patient_id IS NOT NULL AND client_address IS NOT NULL)),
  CHECK (balance_after = balance_before - CASE WHEN kind = 'count' THEN 0 ELSE amount END),
  CHECK ((witness_id IS NULL) = (witnessed_at IS NULL) AND (witness_name IS NULL) = (witnessed_at IS NULL)),
  CHECK (witness_id <> actor_id),
  CHECK (witnessed_at IS NULL OR cancelled_at IS NULL)
);

CREATE UNIQUE INDEX controlled_one_pending ON clinical.controlled_entry (tenant_id, location_id, bottle_id)
  WHERE witnessed_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX controlled_bottle_entries ON clinical.controlled_entry (tenant_id, location_id, bottle_id, created_at DESC);
CREATE INDEX controlled_prescription_entries ON clinical.controlled_entry (tenant_id, location_id, prescription_id)
  WHERE cancelled_at IS NULL AND prescription_id IS NOT NULL;

CREATE TRIGGER immutable_controlled_bottle BEFORE UPDATE OR DELETE ON clinical.controlled_bottle
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

CREATE FUNCTION clinical.protect_controlled_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Controlled drug entries cannot be deleted';
  END IF;
  IF OLD.witnessed_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL
    OR (NEW.witnessed_at IS NULL AND NEW.cancelled_at IS NULL)
    OR (to_jsonb(OLD) - ARRAY['witness_id','witness_name','witnessed_at','cancelled_at'])
      IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['witness_id','witness_name','witnessed_at','cancelled_at'])
  THEN
    RAISE EXCEPTION 'A controlled drug entry may only be witnessed or cancelled once';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER immutable_controlled_entry BEFORE UPDATE OR DELETE ON clinical.controlled_entry
  FOR EACH ROW EXECUTE FUNCTION clinical.protect_controlled_entry();
