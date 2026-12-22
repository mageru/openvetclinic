ALTER TABLE identity.staff DROP CONSTRAINT staff_role_check;
ALTER TABLE identity.staff ADD CONSTRAINT staff_role_check
  CHECK (role IN ('admin', 'manager', 'veterinarian', 'technician', 'receptionist', 'kennel', 'accounting'));

CREATE TABLE identity.staff_permission_grant (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  permission text NOT NULL,
  effect text NOT NULL CHECK (effect IN ('grant', 'revoke')),
  reason text NOT NULL DEFAULT '',
  granted_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, staff_id, permission),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id)
);

ALTER TABLE identity.session
  ADD COLUMN last_activity_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN idle_expired boolean NOT NULL DEFAULT false;

CREATE TABLE identity.staff_token (
  token_hash text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('invite', 'recovery')),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id)
);
CREATE INDEX staff_token_staff ON identity.staff_token (tenant_id, location_id, staff_id) WHERE used_at IS NULL;

ALTER TABLE audit.event
  ALTER COLUMN actor_id DROP NOT NULL,
  ADD COLUMN outcome text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'denied', 'failure')),
  ADD COLUMN subject_type text,
  ADD COLUMN reason text,
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX audit_event_scope_time ON audit.event (tenant_id, location_id, occurred_at DESC, id DESC);
