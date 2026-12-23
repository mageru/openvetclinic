ALTER TABLE registry.client
  ADD COLUMN additional_phones text[] NOT NULL DEFAULT '{}',
  ADD COLUMN additional_emails text[] NOT NULL DEFAULT '{}',
  ADD COLUMN addresses text[] NOT NULL DEFAULT '{}',
  ADD COLUMN preferred_contact text NOT NULL DEFAULT 'none'
    CHECK (preferred_contact IN ('none','phone','email','sms','mail')),
  ADD COLUMN marketing_consent boolean NOT NULL DEFAULT false,
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN alerts text NOT NULL DEFAULT '',
  ADD COLUMN referral_source text NOT NULL DEFAULT '',
  ADD COLUMN referring_clinic text NOT NULL DEFAULT '',
  ADD COLUMN referring_vet text NOT NULL DEFAULT '',
  ADD COLUMN tags text[] NOT NULL DEFAULT '{}';

CREATE TABLE registry.household_member (
  tenant_id uuid,
  client_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  roles text[] NOT NULL CHECK (cardinality(roles) > 0
    AND roles <@ ARRAY['primary','authorized_treatment','authorized_pickup']),
  PRIMARY KEY (tenant_id, client_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client
);

ALTER TABLE registry.patient
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','deceased','transferred')),
  ADD COLUMN deceased_on date,
  ADD COLUMN deceased_cause text NOT NULL DEFAULT '';

UPDATE registry.patient SET status='deceased' WHERE deceased;
ALTER TABLE registry.patient ADD CHECK (deceased = (status='deceased')
  AND (deceased OR (deceased_on IS NULL AND deceased_cause='')));

ALTER TABLE scheduling.appointment
  DROP CONSTRAINT appointment_tenant_id_client_id_patient_id_fkey,
  ADD COLUMN transferred_estimate_version integer NOT NULL DEFAULT 0,
  ADD FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  ADD FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient;

ALTER TABLE boarding.reservation
  DROP CONSTRAINT reservation_tenant_id_client_id_patient_id_fkey,
  ADD FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  ADD FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient;

ALTER TABLE inpatient.admission
  DROP CONSTRAINT admission_tenant_id_client_id_patient_id_fkey,
  ADD FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  ADD FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient,
  ALTER CONSTRAINT admission_tenant_id_location_id_appointment_id_patient_id_fkey DEFERRABLE;

ALTER TABLE clinical.visit ALTER CONSTRAINT visit_tenant_id_location_id_appointment_id_patient_id_fkey DEFERRABLE;
ALTER TABLE clinical.chart_entry ALTER CONSTRAINT chart_entry_tenant_id_location_id_appointment_id_patient_i_fkey DEFERRABLE;
ALTER TABLE clinical.vaccination ALTER CONSTRAINT vaccination_tenant_id_location_id_appointment_id_patient_i_fkey DEFERRABLE;
ALTER TABLE clinical.lab_order ALTER CONSTRAINT lab_order_tenant_id_location_id_appointment_id_patient_id_fkey DEFERRABLE;
ALTER TABLE clinical.lab_result ALTER CONSTRAINT lab_result_tenant_id_location_id_order_id_patient_id_fkey DEFERRABLE;
ALTER TABLE clinical.attachment
  ALTER CONSTRAINT attachment_tenant_id_location_id_appointment_id_patient_id_fkey DEFERRABLE,
  ALTER CONSTRAINT attachment_tenant_id_location_id_lab_order_id_patient_id_fkey DEFERRABLE;

CREATE TABLE registry.record_merge (
  tenant_id uuid REFERENCES identity.tenant,
  kind text CHECK (kind IN ('client','patient')),
  source_id uuid,
  target_id uuid NOT NULL CHECK (target_id <> source_id),
  audit_id uuid NOT NULL REFERENCES audit.event,
  source_snapshot jsonb NOT NULL,
  PRIMARY KEY (tenant_id, kind, source_id)
);
CREATE TRIGGER immutable_record_merge BEFORE UPDATE OR DELETE ON registry.record_merge
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

CREATE TABLE registry.ownership_event (
  tenant_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  from_client_id uuid NOT NULL,
  from_client_name text NOT NULL,
  to_client_id uuid NOT NULL,
  to_client_name text NOT NULL,
  reason text NOT NULL,
  audit_id uuid NOT NULL REFERENCES audit.event,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient
);
CREATE INDEX ownership_event_patient ON registry.ownership_event (tenant_id,patient_id);

CREATE TABLE registry.sympathy_card (
  tenant_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  method text NOT NULL CHECK (method IN ('logged','email')),
  message text NOT NULL CHECK (btrim(message) <> ''),
  audit_id uuid NOT NULL REFERENCES audit.event,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient
);
CREATE INDEX sympathy_card_patient ON registry.sympathy_card (tenant_id,patient_id);

CREATE FUNCTION registry.is_merge_relink(record_kind text, field text, old_row jsonb, new_row jsonb)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT (old_row - field) = (new_row - field)
    AND EXISTS (SELECT FROM registry.record_merge m
      WHERE (m.tenant_id,m.kind,m.source_id,m.target_id) =
        ((old_row->>'tenant_id')::uuid,record_kind,(old_row->>field)::uuid,(new_row->>field)::uuid))
$$;

CREATE FUNCTION registry.protect_merged_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND registry.is_merge_relink(TG_ARGV[0],TG_ARGV[1],to_jsonb(OLD),to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Posted records cannot be changed';
END $$;

DROP TRIGGER immutable_payment ON billing.payment;
CREATE TRIGGER immutable_payment BEFORE UPDATE OR DELETE ON billing.payment
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('client','client_id');
DROP TRIGGER immutable_deposit ON billing.deposit;
CREATE TRIGGER immutable_deposit BEFORE UPDATE OR DELETE ON billing.deposit
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('client','client_id');
DROP TRIGGER immutable_refund ON billing.refund;
CREATE TRIGGER immutable_refund BEFORE UPDATE OR DELETE ON billing.refund
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('client','client_id');
DROP TRIGGER immutable_credit_note ON billing.credit_note;
CREATE TRIGGER immutable_credit_note BEFORE UPDATE OR DELETE ON billing.credit_note
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('client','client_id');
DROP TRIGGER immutable_prescription ON clinical.prescription;
CREATE TRIGGER immutable_prescription BEFORE UPDATE OR DELETE ON clinical.prescription
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('patient','patient_id');
CREATE TRIGGER immutable_ownership_event BEFORE UPDATE OR DELETE ON registry.ownership_event
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('patient','patient_id');
CREATE TRIGGER immutable_sympathy_card BEFORE UPDATE OR DELETE ON registry.sympathy_card
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('patient','patient_id');

CREATE OR REPLACE FUNCTION clinical.protect_controlled_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Controlled drug entries cannot be deleted';
  END IF;
  IF registry.is_merge_relink('patient','patient_id',to_jsonb(OLD),to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;
  IF OLD.witnessed_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL
    OR (NEW.witnessed_at IS NULL AND NEW.cancelled_at IS NULL)
    OR (to_jsonb(OLD) - ARRAY['witness_id','witness_name','witnessed_at','cancelled_at'])
      IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['witness_id','witness_name','witnessed_at','cancelled_at'])
  THEN
    RAISE EXCEPTION 'A controlled drug entry may only be witnessed or cancelled once';
  END IF;
  RETURN NEW;
END $$;
