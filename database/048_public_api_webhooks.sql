CREATE SCHEMA IF NOT EXISTS integrations;

CREATE TABLE integrations.api_key (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  key_prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL CHECK (cardinality(scopes) > 0),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid,
  revoked_reason text,
  rotated_from_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, revoked_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, rotated_from_id) REFERENCES integrations.api_key
);

CREATE TABLE integrations.webhook_subscription (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  target_url text NOT NULL,
  signing_secret text NOT NULL,
  events text[] NOT NULL CHECK (cardinality(events) > 0),
  active boolean NOT NULL DEFAULT true,
  max_retries integer NOT NULL CHECK (max_retries BETWEEN 0 AND 10),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff
);

CREATE TABLE integrations.webhook_delivery (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','retrying','delivered','failed')),
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 11),
  next_attempt_at timestamptz DEFAULT now(),
  claim_until timestamptz,
  last_http_status integer,
  last_response_body text,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, subscription_id, event_id),
  FOREIGN KEY (tenant_id, location_id, subscription_id) REFERENCES integrations.webhook_subscription ON DELETE CASCADE
);

CREATE INDEX webhook_delivery_due ON integrations.webhook_delivery (tenant_id, location_id, next_attempt_at)
  WHERE status IN ('pending','retrying');
