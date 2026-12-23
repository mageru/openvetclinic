CREATE TABLE billing.ar_late_fee_policy (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  grace_days integer NOT NULL DEFAULT 30 CHECK (grace_days BETWEEN 0 AND 365),
  fee_type text NOT NULL DEFAULT 'flat' CHECK (fee_type IN ('flat', 'percent')),
  flat_fee_minor bigint NOT NULL DEFAULT 0 CHECK (flat_fee_minor >= 0),
  monthly_interest_bps integer NOT NULL DEFAULT 0 CHECK (monthly_interest_bps BETWEEN 0 AND 10000),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, updated_by) REFERENCES identity.staff
);

CREATE TABLE billing.payment_plan (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  client_id uuid NOT NULL,
  invoice_id uuid,
  title text NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  installment_count integer NOT NULL CHECK (installment_count BETWEEN 2 AND 60),
  cadence text NOT NULL DEFAULT 'monthly' CHECK (cadence IN ('weekly', 'biweekly', 'monthly')),
  start_date date NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'canceled')),
  notes text NOT NULL DEFAULT '',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff
);
CREATE INDEX payment_plan_client_idx ON billing.payment_plan (tenant_id, client_id, location_id);

CREATE TABLE billing.payment_plan_installment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  installment_number integer NOT NULL CHECK (installment_number >= 1),
  due_date date NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  paid_minor bigint NOT NULL DEFAULT 0 CHECK (paid_minor >= 0 AND paid_minor <= amount_minor),
  paid_at timestamptz,
  payment_reference text NOT NULL DEFAULT '',
  recorded_by uuid,
  UNIQUE (plan_id, installment_number),
  FOREIGN KEY (tenant_id, location_id, plan_id) REFERENCES billing.payment_plan (tenant_id, location_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);

CREATE TABLE billing.ar_late_fee (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  client_id uuid NOT NULL,
  invoice_id uuid,
  assessed_on date NOT NULL,
  fee_type text NOT NULL CHECK (fee_type IN ('flat', 'percent')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  reason text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'assessed' CHECK (status IN ('assessed', 'paid', 'waived')),
  assessed_by uuid,
  assessed_at timestamptz NOT NULL DEFAULT now(),
  waived_by uuid,
  waived_at timestamptz,
  waiver_reason text,
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice,
  FOREIGN KEY (tenant_id, location_id, assessed_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, waived_by) REFERENCES identity.staff
);
CREATE INDEX ar_late_fee_client_idx ON billing.ar_late_fee (tenant_id, client_id, location_id);

CREATE TABLE scheduling.appointment_type_eligible_provider (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  type_id text NOT NULL,
  staff_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, type_id, staff_id),
  FOREIGN KEY (tenant_id, type_id) REFERENCES scheduling.appointment_type ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff
);
