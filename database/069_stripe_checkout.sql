ALTER TABLE billing.deposit ALTER COLUMN recorded_by DROP NOT NULL,
  ADD CHECK (recorded_by IS NOT NULL OR (method='card_not_present' AND processor_ref IS NOT NULL));

CREATE TABLE billing.stripe_customer (
  tenant_id uuid,
  location_id uuid,
  client_id uuid,
  livemode boolean NOT NULL DEFAULT false,
  stripe_customer_id text NOT NULL UNIQUE,
  PRIMARY KEY (tenant_id, location_id, client_id, livemode),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client
);

CREATE TABLE billing.saved_payment_method (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  livemode boolean NOT NULL DEFAULT false,
  provider_mode text NOT NULL CHECK (provider_mode IN ('live', 'mock')),
  stripe_customer_id text NOT NULL,
  stripe_payment_method_id text NOT NULL UNIQUE,
  brand text NOT NULL,
  last4 char(4) NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  exp_month integer NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year integer NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'detached')),
  created_at timestamptz NOT NULL DEFAULT now(),
  detached_at timestamptz,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client
);

CREATE TABLE billing.payment_link (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  client_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  channel text NOT NULL DEFAULT 'sms' CHECK (channel = 'sms'),
  recipient text,
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  revoked_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff
);

CREATE INDEX payment_link_invoice ON billing.payment_link (tenant_id, location_id, invoice_id, created_at);

CREATE TABLE billing.stripe_checkout_session (
  tenant_id uuid,
  location_id uuid,
  id uuid,
  invoice_id uuid,
  client_id uuid NOT NULL,
  payment_link_id uuid,
  mode text NOT NULL CHECK (mode IN ('payment', 'setup')),
  provider_mode text NOT NULL CHECK (provider_mode IN ('live', 'mock')),
  livemode boolean NOT NULL DEFAULT false,
  stripe_customer_id text,
  stripe_session_id text NOT NULL UNIQUE,
  stripe_payment_intent_id text UNIQUE,
  stripe_setup_intent_id text UNIQUE,
  amount_minor bigint CHECK (amount_minor > 0),
  currency char(3),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'complete', 'expired')),
  payment_id uuid,
  checkout_url text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK ((mode = 'payment') = (invoice_id IS NOT NULL AND amount_minor IS NOT NULL AND currency IS NOT NULL)),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, payment_link_id) REFERENCES billing.payment_link,
  FOREIGN KEY (tenant_id, location_id, invoice_id, payment_id) REFERENCES billing.payment (tenant_id, location_id, invoice_id, id)
);

CREATE UNIQUE INDEX stripe_checkout_open_invoice ON billing.stripe_checkout_session (tenant_id, location_id, invoice_id, provider_mode, livemode)
  WHERE status = 'open' AND mode = 'payment';

CREATE TABLE billing.stripe_webhook_event (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);
