CREATE TABLE billing.wellness_plan (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  price_minor integer NOT NULL CHECK (price_minor >= 0),
  term_days integer NOT NULL CHECK (term_days > 0),
  species text NOT NULL DEFAULT '',
  renewal_terms text NOT NULL,
  cancellation_terms text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);
CREATE UNIQUE INDEX wellness_plan_active_name
  ON billing.wellness_plan (tenant_id, location_id, lower(name)) WHERE active;

CREATE TABLE billing.wellness_plan_service (
  tenant_id uuid,
  location_id uuid,
  plan_id uuid,
  item_id uuid,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (tenant_id, location_id, plan_id, item_id),
  FOREIGN KEY (tenant_id, location_id, plan_id) REFERENCES billing.wellness_plan,
  FOREIGN KEY (tenant_id, location_id, item_id) REFERENCES billing.catalog_item
);

CREATE TABLE billing.wellness_enrollment (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  client_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK (ends_on > starts_on),
  consent_name text NOT NULL,
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancellation_reason text,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, plan_id) REFERENCES billing.wellness_plan,
  CONSTRAINT wellness_enrollment_overlap EXCLUDE USING gist
    (tenant_id WITH =, location_id WITH =, patient_id WITH =, client_id WITH =,
     daterange(starts_on,ends_on,'[)') WITH &&) WHERE (cancelled_at IS NULL)
);
CREATE INDEX wellness_enrollment_client ON billing.wellness_enrollment (tenant_id,client_id);

CREATE TABLE billing.wellness_transaction (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('payment','refund')),
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  method text NOT NULL CHECK (method IN ('cash','check','external_card','card_not_present','gift_card')),
  reference text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, enrollment_id) REFERENCES billing.wellness_enrollment
);
CREATE INDEX wellness_transaction_enrollment ON billing.wellness_transaction (tenant_id,location_id,enrollment_id);

CREATE TABLE billing.wellness_redemption (
  tenant_id uuid,
  location_id uuid,
  invoice_id uuid,
  position integer,
  enrollment_id uuid NOT NULL,
  item_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  savings_minor bigint NOT NULL CHECK (savings_minor > 0),
  PRIMARY KEY (tenant_id, location_id, invoice_id, position),
  FOREIGN KEY (tenant_id, location_id, invoice_id, position) REFERENCES billing.invoice_line,
  FOREIGN KEY (tenant_id, location_id, enrollment_id) REFERENCES billing.wellness_enrollment,
  FOREIGN KEY (tenant_id, location_id, item_id) REFERENCES billing.catalog_item
);
CREATE INDEX wellness_redemption_enrollment ON billing.wellness_redemption (tenant_id,location_id,enrollment_id,item_id);
