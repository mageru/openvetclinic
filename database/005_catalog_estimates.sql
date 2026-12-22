CREATE TABLE billing.catalog_item (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  code text NOT NULL,
  description text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('service', 'product', 'bundle')),
  category text NOT NULL,
  unit text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, code),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);

CREATE TABLE billing.fee (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL,
  level text NOT NULL CHECK (level IN ('standard', 'after_hours', 'staff', 'shelter')),
  effective_on date NOT NULL,
  unit_price_minor integer NOT NULL CHECK (unit_price_minor >= 0),
  minimum_minor integer NOT NULL CHECK (minimum_minor >= 0),
  dispensing_minor integer NOT NULL CHECK (dispensing_minor >= 0),
  discount_bps integer NOT NULL CHECK (discount_bps BETWEEN 0 AND 10000),
  tax_bps integer NOT NULL CHECK (tax_bps BETWEEN 0 AND 10000),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, item_id, level, effective_on),
  FOREIGN KEY (tenant_id, location_id, item_id) REFERENCES billing.catalog_item
);
CREATE TRIGGER immutable_fee BEFORE UPDATE OR DELETE ON billing.fee FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

CREATE TABLE billing.estimate_revision (
  tenant_id uuid,
  location_id uuid,
  appointment_id uuid,
  version integer,
  currency char(3) NOT NULL,
  expires_on date NOT NULL,
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  PRIMARY KEY (tenant_id, location_id, appointment_id, version),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment
);
CREATE TRIGGER immutable_estimate_revision BEFORE UPDATE OR DELETE ON billing.estimate_revision
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

CREATE TABLE billing.estimate_decision (
  tenant_id uuid,
  location_id uuid,
  appointment_id uuid,
  version integer,
  status text NOT NULL CHECK (status IN ('approved', 'declined')),
  signer text NOT NULL,
  signature text NOT NULL,
  selected_optional uuid[] NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  recorded_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, appointment_id, version),
  FOREIGN KEY (tenant_id, location_id, appointment_id, version) REFERENCES billing.estimate_revision,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE TRIGGER immutable_estimate_decision BEFORE UPDATE OR DELETE ON billing.estimate_decision
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

CREATE TABLE billing.charge (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL,
  item_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  price jsonb NOT NULL,
  estimate_version integer,
  source_action uuid,
  excluded_at timestamptz,
  exclusion_reason text,
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, appointment_id, source_action),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id, location_id, item_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, appointment_id, estimate_version) REFERENCES billing.estimate_revision
);
CREATE UNIQUE INDEX included_estimate_charge ON billing.charge (tenant_id, location_id, appointment_id, item_id)
  WHERE estimate_version IS NOT NULL AND excluded_at IS NULL;
CREATE INDEX charge_by_appointment ON billing.charge (tenant_id, location_id, appointment_id);

ALTER TABLE billing.invoice ADD COLUMN estimate_version integer;
ALTER TABLE billing.invoice ADD COLUMN estimate_variance jsonb;
ALTER TABLE billing.invoice_line ADD COLUMN charge_id uuid;
ALTER TABLE billing.invoice_line ADD COLUMN price_snapshot jsonb;
ALTER TABLE billing.invoice_line ADD COLUMN override_reason text;
ALTER TABLE billing.invoice_line ADD COLUMN discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0);
ALTER TABLE billing.invoice_line ADD COLUMN fee_minor bigint NOT NULL DEFAULT 0 CHECK (fee_minor >= 0);
ALTER TABLE billing.invoice_line ADD COLUMN tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0);
ALTER TABLE billing.invoice_line ADD COLUMN amount_minor bigint GENERATED ALWAYS AS
  (quantity * unit_price_minor + fee_minor - discount_minor + tax_minor) STORED;
ALTER TABLE billing.invoice_line ADD FOREIGN KEY (tenant_id, location_id, charge_id) REFERENCES billing.charge;
ALTER TABLE billing.invoice_line ADD UNIQUE (tenant_id, location_id, charge_id);

CREATE TABLE billing.reconciliation (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  business_date date NOT NULL,
  expected jsonb NOT NULL,
  cash_count_minor bigint NOT NULL CHECK (cash_count_minor >= 0),
  deposit_minor bigint NOT NULL CHECK (deposit_minor >= 0),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);
CREATE TRIGGER immutable_reconciliation BEFORE UPDATE OR DELETE ON billing.reconciliation
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
