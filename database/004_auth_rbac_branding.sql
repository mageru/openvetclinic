ALTER TABLE identity.staff DROP CONSTRAINT IF EXISTS staff_role_check;
ALTER TABLE identity.staff
  ADD CONSTRAINT staff_role_check
  CHECK (role IN ('admin', 'manager', 'veterinarian', 'technician', 'receptionist', 'kennel'));

ALTER TABLE identity.staff
  ADD COLUMN email text,
  ADD COLUMN password_hash text NOT NULL DEFAULT '',
  ADD COLUMN active boolean NOT NULL DEFAULT true,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

UPDATE identity.staff
SET email = trim(both '.' from lower(regexp_replace(name, '[^a-zA-Z0-9]+', '.', 'g')))
  || '.' || substr(id::text, 1, 8) || '@clinic.local'
WHERE email IS NULL;

ALTER TABLE identity.staff ALTER COLUMN email SET NOT NULL;
CREATE UNIQUE INDEX staff_tenant_email ON identity.staff (tenant_id, lower(email));

CREATE TABLE identity.session (
  token_hash text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id)
);
CREATE INDEX session_staff ON identity.session (tenant_id, location_id, staff_id) WHERE revoked_at IS NULL;

CREATE TABLE identity.branding (
  tenant_id uuid PRIMARY KEY REFERENCES identity.tenant,
  tagline text NOT NULL DEFAULT 'PRACTICE WORKSPACE',
  logo_data_url text,
  theme_preset text NOT NULL DEFAULT 'forest'
    CHECK (theme_preset IN ('forest', 'ocean', 'slate', 'plum', 'terracotta', 'custom')),
  primary_color text NOT NULL DEFAULT '#286348' CHECK (primary_color ~ '^#[0-9a-fA-F]{6}$'),
  sidebar_color text NOT NULL DEFAULT '#15382d' CHECK (sidebar_color ~ '^#[0-9a-fA-F]{6}$'),
  accent_color text NOT NULL DEFAULT '#c8e0bb' CHECK (accent_color ~ '^#[0-9a-fA-F]{6}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO identity.branding (tenant_id)
SELECT id FROM identity.tenant
ON CONFLICT DO NOTHING;
