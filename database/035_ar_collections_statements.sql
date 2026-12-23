CREATE TABLE billing.collections_flag (
  tenant_id uuid,
  location_id uuid,
  client_id uuid,
  PRIMARY KEY (tenant_id, location_id, client_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client
);

CREATE TABLE billing.collections_log (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('phone','email','letter','note')),
  outcome text NOT NULL CHECK (btrim(outcome) <> ''),
  note text NOT NULL CHECK (btrim(note) <> ''),
  next_follow_up_on date,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, actor_id) REFERENCES identity.staff
);
CREATE INDEX collections_log_client ON billing.collections_log (tenant_id, location_id, client_id, recorded_at DESC, id DESC);
CREATE TRIGGER immutable_collections_log BEFORE UPDATE OR DELETE ON billing.collections_log
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('client','client_id');

CREATE TABLE billing.statement_log (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  as_of_date date NOT NULL,
  delivery_method text NOT NULL CHECK (delivery_method IN ('pdf','email')),
  recipient_email text,
  total_due_minor bigint NOT NULL CHECK (total_due_minor >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((delivery_method='email') = (recipient_email IS NOT NULL)),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, actor_id) REFERENCES identity.staff
);
CREATE INDEX statement_log_client ON billing.statement_log (tenant_id, location_id, client_id, as_of_date DESC);
CREATE TRIGGER immutable_statement_log BEFORE UPDATE OR DELETE ON billing.statement_log
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('client','client_id');
