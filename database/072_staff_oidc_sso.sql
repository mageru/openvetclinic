CREATE TABLE identity.oidc_provider (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  provider_name text NOT NULL DEFAULT 'Single Sign-On',
  issuer_url text NOT NULL DEFAULT '',
  client_id text NOT NULL DEFAULT '',
  client_secret_encrypted text,
  scopes text NOT NULL DEFAULT 'openid email profile',
  auto_link_by_email boolean NOT NULL DEFAULT true,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location ON DELETE CASCADE
);

CREATE TABLE identity.staff_oidc_identity (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  issuer_url text NOT NULL,
  subject text NOT NULL,
  staff_id uuid NOT NULL,
  email text,
  linked_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  PRIMARY KEY (tenant_id, location_id, issuer_url, subject),
  UNIQUE (tenant_id, location_id, staff_id, issuer_url),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff ON DELETE CASCADE
);

CREATE TABLE identity.oidc_auth_state (
  state_hash text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  nonce_hash text NOT NULL,
  code_verifier text NOT NULL,
  redirect_uri text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location ON DELETE CASCADE
);

CREATE INDEX oidc_auth_state_expiry ON identity.oidc_auth_state (expires_at);
