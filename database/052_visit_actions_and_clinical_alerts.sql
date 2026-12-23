ALTER TABLE billing.charge ALTER COLUMN source_action TYPE text;

CREATE TABLE clinical.visit_action (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  visit_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('treatment', 'vaccine', 'prescription')),
  catalog_item_id uuid,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  charge_id uuid,
  vaccination_id uuid,
  prescription_id uuid,
  note_section text NOT NULL CHECK (note_section IN ('objective', 'plan', 'addendum')),
  note_text text NOT NULL,
  stock_summary jsonb NOT NULL,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id, location_id, appointment_id, patient_id)
    REFERENCES scheduling.appointment (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, catalog_item_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, charge_id) REFERENCES billing.charge,
  FOREIGN KEY (tenant_id, location_id, vaccination_id) REFERENCES clinical.vaccination,
  FOREIGN KEY (tenant_id, location_id, prescription_id) REFERENCES clinical.prescription,
  FOREIGN KEY (tenant_id, location_id, actor_id) REFERENCES identity.staff,
  CHECK ((kind = 'vaccine') = (vaccination_id IS NOT NULL)),
  CHECK ((kind = 'prescription') = (prescription_id IS NOT NULL)),
  CHECK (kind <> 'treatment' OR catalog_item_id IS NOT NULL),
  CHECK ((catalog_item_id IS NULL) = (charge_id IS NULL))
);
CREATE INDEX visit_action_appointment ON clinical.visit_action (tenant_id, location_id, appointment_id, created_at DESC);

CREATE TABLE clinical.alert_rule_state (
  tenant_id uuid,
  location_id uuid,
  alert_code text,
  status text NOT NULL CHECK (status IN ('active', 'retuned', 'retired')),
  tier_override text CHECK (tier_override IN ('interruptive_warning', 'passive_info')),
  tuning_note text NOT NULL,
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, alert_code),
  FOREIGN KEY (tenant_id, location_id, updated_by) REFERENCES identity.staff,
  CHECK (status = 'retuned' OR tier_override IS NULL)
);

CREATE TABLE clinical.alert_event (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  alert_code text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('hard_stop', 'interruptive_warning', 'passive_info')),
  outcome text NOT NULL CHECK (outcome IN ('shown', 'blocked', 'overridden', 'fixed')),
  override_reason text,
  patient_id uuid NOT NULL,
  appointment_id uuid,
  source text NOT NULL,
  context jsonb NOT NULL DEFAULT '{}',
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, appointment_id, patient_id)
    REFERENCES scheduling.appointment (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, actor_id) REFERENCES identity.staff,
  CHECK ((outcome = 'overridden') = (override_reason IS NOT NULL))
);
CREATE INDEX alert_event_metrics ON clinical.alert_event (tenant_id, location_id, alert_code, outcome);
CREATE INDEX alert_event_recent_overrides ON clinical.alert_event (tenant_id, location_id, created_at DESC)
  WHERE outcome = 'overridden';
CREATE TRIGGER immutable_alert_event BEFORE UPDATE OR DELETE ON clinical.alert_event
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
