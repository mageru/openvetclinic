CREATE TABLE scheduling.shift_rotation_template (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  cycle_weeks smallint NOT NULL CHECK (cycle_weeks BETWEEN 1 AND 8),
  notes text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location (tenant_id, id)
);

CREATE TABLE scheduling.shift_rotation_slot (
  tenant_id uuid,
  location_id uuid,
  template_id uuid,
  week_index smallint NOT NULL CHECK (week_index BETWEEN 0 AND 7),
  weekday smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_time time NOT NULL,
  end_time time NOT NULL CHECK (end_time > start_time),
  kind text NOT NULL CHECK (kind IN ('shift', 'on_call')),
  notes text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, location_id, template_id, week_index, weekday, start_time),
  FOREIGN KEY (tenant_id, location_id, template_id)
    REFERENCES scheduling.shift_rotation_template (tenant_id, location_id, id) ON DELETE CASCADE
);
COMMENT ON COLUMN scheduling.shift_rotation_slot.weekday IS '0 = Monday, 6 = Sunday.';

CREATE TABLE scheduling.coverage_rule (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  weekdays smallint[] NOT NULL CHECK (cardinality(weekdays) > 0 AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[]),
  min_doctors integer NOT NULL DEFAULT 0 CHECK (min_doctors >= 0),
  min_technicians integer NOT NULL DEFAULT 0 CHECK (min_technicians >= 0),
  min_kennel integer NOT NULL DEFAULT 0 CHECK (min_kennel >= 0),
  skill_requirements jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(skill_requirements) = 'array'),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location (tenant_id, id)
);
COMMENT ON COLUMN scheduling.coverage_rule.weekdays IS '0 = Monday, 6 = Sunday.';

INSERT INTO scheduling.coverage_rule (tenant_id, location_id, name, weekdays, min_doctors, min_technicians)
SELECT tenant_id, id, 'Baseline coverage', ARRAY[0,1,2,3,4,5,6]::smallint[], 1, 1 FROM identity.location;

CREATE TABLE scheduling.on_call_rotation (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('primary', 'backup')),
  staff_ids uuid[] NOT NULL CHECK (cardinality(staff_ids) > 0),
  start_time time NOT NULL,
  end_time time NOT NULL CHECK (end_time > start_time),
  rotation_days integer NOT NULL CHECK (rotation_days BETWEEN 1 AND 14),
  notes text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location (tenant_id, id)
);

CREATE TABLE scheduling.on_call_assignment (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  shift_id uuid NOT NULL,
  rotation_id uuid,
  tier text NOT NULL CHECK (tier IN ('primary', 'backup')),
  escalation_notes text NOT NULL DEFAULT '',
  acknowledged_at timestamptz,
  acknowledged_by uuid,
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, shift_id),
  FOREIGN KEY (tenant_id, location_id, shift_id)
    REFERENCES scheduling.staff_shift (tenant_id, location_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id, rotation_id)
    REFERENCES scheduling.on_call_rotation (tenant_id, location_id, id) ON DELETE SET NULL (rotation_id),
  FOREIGN KEY (tenant_id, location_id, acknowledged_by) REFERENCES identity.staff (tenant_id, location_id, id)
);

CREATE INDEX on_call_assignment_rotation ON scheduling.on_call_assignment (tenant_id, location_id, rotation_id);

CREATE TABLE scheduling.shift_notification (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL,
  shift_id uuid,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  shift_date date NOT NULL,
  read_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, shift_id)
    REFERENCES scheduling.staff_shift (tenant_id, location_id, id) ON DELETE SET NULL (shift_id),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff (tenant_id, location_id, id)
);
CREATE INDEX shift_notification_recipient ON scheduling.shift_notification (tenant_id, location_id, staff_id, created_at DESC);
