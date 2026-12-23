CREATE TABLE scheduling.clinic_hours (
  tenant_id uuid,
  location_id uuid,
  weekday smallint CHECK (weekday BETWEEN 0 AND 6),
  is_closed boolean NOT NULL DEFAULT false,
  open_time time NOT NULL DEFAULT '08:00',
  close_time time NOT NULL DEFAULT '18:00',
  CHECK (is_closed OR close_time > open_time),
  PRIMARY KEY (tenant_id, location_id, weekday),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);

CREATE TABLE scheduling.clinic_closure (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  closure_date date NOT NULL,
  all_day boolean NOT NULL DEFAULT true,
  start_time time,
  end_time time,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((all_day AND start_time IS NULL AND end_time IS NULL) OR
    (NOT all_day AND start_time IS NOT NULL AND end_time IS NOT NULL AND end_time > start_time)),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);
CREATE INDEX clinic_closure_day ON scheduling.clinic_closure (tenant_id, location_id, closure_date);

CREATE TABLE scheduling.resource (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('room', 'equipment')),
  category text NOT NULL DEFAULT 'exam',
  active boolean NOT NULL DEFAULT true,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);
CREATE UNIQUE INDEX resource_location_name ON scheduling.resource (tenant_id, location_id, lower(name));

ALTER TABLE scheduling.appointment_type
  ADD COLUMN required_room_category text,
  ADD COLUMN active boolean NOT NULL DEFAULT true;

CREATE TABLE scheduling.appointment_type_equipment (
  tenant_id uuid,
  location_id uuid,
  type_id text,
  resource_id uuid,
  PRIMARY KEY (tenant_id, location_id, type_id, resource_id),
  FOREIGN KEY (tenant_id, type_id) REFERENCES scheduling.appointment_type,
  FOREIGN KEY (tenant_id, location_id, resource_id) REFERENCES scheduling.resource
);

ALTER TABLE scheduling.appointment
  ADD COLUMN room_id uuid,
  ADD FOREIGN KEY (tenant_id, location_id, room_id) REFERENCES scheduling.resource,
  ADD CONSTRAINT appointment_room_overlap EXCLUDE USING gist
    (tenant_id WITH =, location_id WITH =, room_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
    WHERE (room_id IS NOT NULL AND status NOT IN ('cancelled', 'no_show'));

CREATE TABLE scheduling.appointment_resource (
  tenant_id uuid,
  location_id uuid,
  appointment_id uuid,
  resource_id uuid,
  PRIMARY KEY (tenant_id, location_id, appointment_id, resource_id),
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id, resource_id) REFERENCES scheduling.resource
);
CREATE INDEX appointment_resource_usage ON scheduling.appointment_resource (tenant_id, location_id, resource_id);
