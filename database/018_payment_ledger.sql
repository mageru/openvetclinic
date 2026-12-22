ALTER TABLE registry.client
  ADD COLUMN tax_exempt boolean NOT NULL DEFAULT false,
  ADD COLUMN tax_exempt_reason text;

ALTER TABLE billing.catalog_item ADD COLUMN tax_category text NOT NULL DEFAULT 'standard'
  CHECK (tax_category IN ('standard', 'medical_exempt', 'retail', 'reduced'));
ALTER TABLE billing.estimate_revision ADD COLUMN tax_exempt boolean NOT NULL DEFAULT false;
ALTER TABLE billing.invoice ADD COLUMN tax_exempt boolean NOT NULL DEFAULT false;

ALTER TABLE billing.payment
  ADD COLUMN id uuid DEFAULT gen_random_uuid(),
  ALTER COLUMN recorded_at SET DEFAULT clock_timestamp(),
  ALTER COLUMN invoice_id SET NOT NULL,
  DROP CONSTRAINT payment_pkey,
  ADD PRIMARY KEY (tenant_id, location_id, id),
  DROP CONSTRAINT payment_method_check,
  ADD CHECK (method IN ('cash', 'check', 'external_card', 'card_not_present', 'gift_card', 'account_credit')),
  ADD COLUMN client_id uuid,
  ADD COLUMN payer_name text,
  ADD COLUMN processor_ref text,
  ADD COLUMN recorded_by uuid,
  ADD FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  ADD FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff,
  ADD UNIQUE (tenant_id, location_id, invoice_id, id);

CREATE INDEX payment_account_credit ON billing.payment (tenant_id, location_id, client_id)
  WHERE method = 'account_credit';

CREATE TABLE billing.deposit (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  method text NOT NULL CHECK (method IN ('cash', 'check', 'external_card', 'card_not_present', 'gift_card')),
  payer_name text,
  processor_ref text,
  note text,
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE INDEX deposit_client ON billing.deposit (tenant_id, location_id, client_id);

CREATE TABLE billing.refund (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  payment_id uuid,
  client_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  external_source_minor bigint NOT NULL CHECK (external_source_minor BETWEEN 0 AND amount_minor),
  tax_minor bigint NOT NULL CHECK (tax_minor BETWEEN 0 AND amount_minor),
  method text NOT NULL CHECK (method IN ('cash', 'check', 'external_card', 'card_not_present', 'gift_card', 'account_credit')),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  processor_ref text,
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice,
  FOREIGN KEY (tenant_id, location_id, invoice_id, payment_id) REFERENCES billing.payment (tenant_id, location_id, invoice_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE INDEX refund_invoice ON billing.refund (tenant_id, location_id, invoice_id);
CREATE INDEX refund_client_credit ON billing.refund (tenant_id, location_id, client_id)
  WHERE method = 'account_credit';

CREATE TABLE billing.credit_note (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  client_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  credit_minor bigint NOT NULL CHECK (credit_minor BETWEEN 0 AND amount_minor),
  tax_minor bigint NOT NULL CHECK (tax_minor BETWEEN 0 AND amount_minor),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE INDEX credit_note_invoice ON billing.credit_note (tenant_id, location_id, invoice_id);
CREATE INDEX credit_note_client ON billing.credit_note (tenant_id, location_id, client_id);

CREATE TABLE billing.invoice_void (
  tenant_id uuid,
  location_id uuid,
  invoice_id uuid,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, invoice_id),
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);

CREATE TRIGGER immutable_deposit BEFORE UPDATE OR DELETE ON billing.deposit FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
CREATE TRIGGER immutable_refund BEFORE UPDATE OR DELETE ON billing.refund FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
CREATE TRIGGER immutable_credit_note BEFORE UPDATE OR DELETE ON billing.credit_note FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
CREATE TRIGGER immutable_invoice_void BEFORE UPDATE OR DELETE ON billing.invoice_void FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

CREATE VIEW billing.invoice_account AS
SELECT i.*, a.client_id, a.id AS appointment_id,
  p.paid_minor, p.external_paid_minor, r.refunded_minor, r.external_refunded_minor, r.refund_tax_minor,
  c.credit_note_minor, c.credit_minor, c.credit_tax_minor,
  v.recorded_at AS voided_at, v.reason AS void_reason,
  CASE WHEN v.invoice_id IS NOT NULL THEN 0 ELSE
    GREATEST(i.total_minor - c.credit_note_minor - p.paid_minor + r.refunded_minor + c.credit_minor, 0)
  END AS balance_due_minor,
  CASE
    WHEN v.invoice_id IS NOT NULL THEN 'voided'
    WHEN i.total_minor - c.credit_note_minor - p.paid_minor + r.refunded_minor + c.credit_minor <= 0 THEN 'paid'
    WHEN p.paid_minor - r.refunded_minor - c.credit_minor > 0 THEN 'partial'
    ELSE 'unpaid'
  END AS status
FROM billing.invoice i
JOIN clinical.visit s ON (s.tenant_id, s.location_id, s.id) = (i.tenant_id, i.location_id, i.visit_id)
JOIN scheduling.appointment a ON (a.tenant_id, a.location_id, a.id) = (s.tenant_id, s.location_id, s.appointment_id)
LEFT JOIN billing.invoice_void v ON (v.tenant_id, v.location_id, v.invoice_id) = (i.tenant_id, i.location_id, i.id)
CROSS JOIN LATERAL (
  SELECT COALESCE(SUM(amount_minor), 0)::bigint AS paid_minor,
    COALESCE(SUM(amount_minor) FILTER (WHERE method <> 'account_credit'), 0)::bigint AS external_paid_minor
  FROM billing.payment WHERE (tenant_id, location_id, invoice_id) = (i.tenant_id, i.location_id, i.id)
) p
CROSS JOIN LATERAL (
  SELECT COALESCE(SUM(amount_minor), 0)::bigint AS refunded_minor,
    COALESCE(SUM(external_source_minor), 0)::bigint AS external_refunded_minor,
    COALESCE(SUM(tax_minor), 0)::bigint AS refund_tax_minor
  FROM billing.refund WHERE (tenant_id, location_id, invoice_id) = (i.tenant_id, i.location_id, i.id)
) r
CROSS JOIN LATERAL (
  SELECT COALESCE(SUM(amount_minor), 0)::bigint AS credit_note_minor,
    COALESCE(SUM(credit_minor), 0)::bigint AS credit_minor,
    COALESCE(SUM(tax_minor), 0)::bigint AS credit_tax_minor
  FROM billing.credit_note WHERE (tenant_id, location_id, invoice_id) = (i.tenant_id, i.location_id, i.id)
) c;
