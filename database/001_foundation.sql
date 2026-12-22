CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE SCHEMA identity;
CREATE SCHEMA registry;
CREATE SCHEMA scheduling;
CREATE SCHEMA clinical;
CREATE SCHEMA billing;
CREATE SCHEMA audit;

CREATE TABLE identity.tenant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL
);
CREATE TABLE identity.location (
  tenant_id uuid REFERENCES identity.tenant,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  time_zone text NOT NULL,
  currency char(3) NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE identity.staff (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('manager', 'veterinarian', 'technician', 'receptionist')),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);
CREATE TABLE registry.client (
  tenant_id uuid REFERENCES identity.tenant,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  phone_digits text GENERATED ALWAYS AS (regexp_replace(phone, '[^0-9]', '', 'g')) STORED,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX client_name_search ON registry.client USING gin (name gin_trgm_ops);
CREATE INDEX client_phone_search ON registry.client USING gin (phone_digits gin_trgm_ops);
CREATE TABLE registry.patient (
  tenant_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  name text NOT NULL,
  species text NOT NULL,
  breed text NOT NULL DEFAULT '',
  sex text NOT NULL DEFAULT 'Unknown',
  birth_date date,
  microchip text NOT NULL DEFAULT '',
  alerts text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, client_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client
);
CREATE INDEX patient_name_search ON registry.patient USING gin (name gin_trgm_ops);
CREATE INDEX patient_chip_search ON registry.patient USING gin (microchip gin_trgm_ops);

CREATE TYPE scheduling.status AS ENUM ('booked', 'confirmed', 'checked_in', 'in_room', 'with_doctor', 'ready_for_checkout', 'checked_out', 'no_show', 'cancelled');
CREATE TABLE scheduling.appointment_type (
  tenant_id uuid REFERENCES identity.tenant,
  id text,
  name text NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE scheduling.appointment (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  provider_id uuid NOT NULL,
  type_id text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  reason text NOT NULL,
  status scheduling.status NOT NULL DEFAULT 'booked',
  status_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, client_id, patient_id) REFERENCES registry.patient (tenant_id, client_id, id),
  FOREIGN KEY (tenant_id, type_id) REFERENCES scheduling.appointment_type,
  CHECK (ends_at > starts_at),
  EXCLUDE USING gist (tenant_id WITH =, location_id WITH =, provider_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
    WHERE (status NOT IN ('cancelled', 'no_show')),
  EXCLUDE USING gist (tenant_id WITH =, patient_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
    WHERE (status NOT IN ('cancelled', 'no_show'))
);
CREATE INDEX appointment_schedule ON scheduling.appointment (tenant_id, location_id, starts_at);
CREATE TABLE scheduling.transition (
  tenant_id uuid,
  location_id uuid,
  appointment_id uuid,
  version integer,
  actor_id uuid NOT NULL,
  status scheduling.status NOT NULL,
  reason text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, appointment_id, version),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id, location_id, actor_id) REFERENCES identity.staff
);

CREATE TABLE clinical.visit (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, appointment_id),
  FOREIGN KEY (tenant_id, location_id, appointment_id, patient_id) REFERENCES scheduling.appointment (tenant_id, location_id, id, patient_id)
);
CREATE TABLE clinical.note (
  tenant_id uuid,
  location_id uuid,
  visit_id uuid,
  version integer NOT NULL DEFAULT 1,
  subjective text NOT NULL DEFAULT '',
  objective text NOT NULL DEFAULT '',
  assessment text NOT NULL DEFAULT '',
  plan text NOT NULL DEFAULT '',
  weight_kg numeric(7,3) CHECK (weight_kg > 0),
  author_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  signed_at timestamptz,
  PRIMARY KEY (tenant_id, location_id, visit_id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id, location_id, author_id) REFERENCES identity.staff
);
CREATE FUNCTION clinical.protect_signed_note() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.signed_at IS NOT NULL THEN RAISE EXCEPTION 'Signed notes cannot be changed'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_signed_note BEFORE UPDATE OR DELETE ON clinical.note
  FOR EACH ROW EXECUTE FUNCTION clinical.protect_signed_note();

CREATE TABLE billing.invoice (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  visit_id uuid NOT NULL,
  invoice_number bigint GENERATED ALWAYS AS IDENTITY,
  currency char(3) NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  posted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, visit_id),
  UNIQUE (tenant_id, location_id, invoice_number),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit
);
CREATE TABLE billing.invoice_line (
  tenant_id uuid,
  location_id uuid,
  invoice_id uuid,
  position integer,
  description text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  total_minor bigint GENERATED ALWAYS AS (quantity * unit_price_minor) STORED,
  PRIMARY KEY (tenant_id, location_id, invoice_id, position),
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice
);
CREATE TABLE billing.payment (
  tenant_id uuid,
  location_id uuid,
  invoice_id uuid,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  method text NOT NULL CHECK (method IN ('cash', 'check', 'external_card')),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, invoice_id),
  FOREIGN KEY (tenant_id, location_id, invoice_id) REFERENCES billing.invoice
);
CREATE TABLE audit.event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  subject_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, location_id, actor_id) REFERENCES identity.staff
);
CREATE FUNCTION audit.reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Posted records cannot be changed';
END $$;
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON audit.event FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
CREATE TRIGGER immutable_invoice BEFORE UPDATE OR DELETE ON billing.invoice FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
CREATE TRIGGER immutable_line BEFORE UPDATE OR DELETE ON billing.invoice_line FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
CREATE TRIGGER immutable_payment BEFORE UPDATE OR DELETE ON billing.payment FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
CREATE TRIGGER immutable_transition BEFORE UPDATE OR DELETE ON scheduling.transition FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
