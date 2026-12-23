CREATE TABLE registry.species (
  tenant_id uuid NOT NULL REFERENCES identity.tenant,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  category text NOT NULL CHECK (category IN ('companion','avian','reptile','small_mammal','equine','livestock','other')),
  active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  PRIMARY KEY (tenant_id,id)
);
CREATE UNIQUE INDEX species_name_unique ON registry.species (tenant_id,lower(name));

CREATE TABLE registry.breed (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  species_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,species_id) REFERENCES registry.species
);
CREATE UNIQUE INDEX breed_name_unique ON registry.breed (tenant_id,species_id,lower(name));

CREATE FUNCTION registry.seed_species_defaults(uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO registry.species (tenant_id,name,category,sort_order)
  SELECT $1,defaults.name,defaults.category,defaults.sort_order FROM (VALUES
    ('Dog','companion',10), ('Cat','companion',20), ('Rabbit','small_mammal',30),
    ('Bird','avian',40), ('Reptile','reptile',50), ('Ferret','small_mammal',60),
    ('Guinea Pig','small_mammal',70), ('Hamster','small_mammal',80),
    ('Horse','equine',90), ('Other','other',100)
  ) defaults(name,category,sort_order);

  INSERT INTO registry.breed (tenant_id,species_id,name)
  SELECT s.tenant_id,s.id,defaults.breed FROM registry.species s
  JOIN (VALUES
    ('Dog','Labrador Retriever'), ('Dog','Poodle'), ('Dog','Mixed Breed'),
    ('Cat','Domestic Shorthair'), ('Cat','Domestic Longhair'), ('Cat','Siamese'),
    ('Rabbit','Holland Lop'), ('Bird','Cockatiel'), ('Reptile','Bearded Dragon'),
    ('Ferret','Standard'), ('Guinea Pig','American'), ('Hamster','Syrian'), ('Horse','Quarter Horse')
  ) defaults(species,breed) ON defaults.species=s.name
  WHERE s.tenant_id=$1;
$$;

SELECT registry.seed_species_defaults(id) FROM identity.tenant;

CREATE FUNCTION registry.seed_new_tenant_species() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM registry.seed_species_defaults(NEW.id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER seed_new_tenant_species AFTER INSERT ON identity.tenant
  FOR EACH ROW EXECUTE FUNCTION registry.seed_new_tenant_species();

CREATE SCHEMA grooming;

CREATE TABLE grooming.service (
  tenant_id uuid NOT NULL REFERENCES identity.tenant,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  description text NOT NULL DEFAULT '',
  default_duration_min integer NOT NULL CHECK (default_duration_min BETWEEN 5 AND 480),
  price_minor integer NOT NULL CHECK (price_minor >= 0),
  species_allowed text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id,id)
);
CREATE UNIQUE INDEX grooming_service_name_unique ON grooming.service (tenant_id,lower(name));

CREATE TABLE grooming.appointment (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  groomer_staff_id uuid NOT NULL,
  service_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
  coat_notes text NOT NULL DEFAULT '',
  style_instructions text NOT NULL DEFAULT '',
  special_handling text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN
    ('scheduled','checked_in','bathing','drying','styling','ready_for_pickup','picked_up','cancelled')),
  pickup_ready_at timestamptz,
  picked_up_at timestamptz,
  cancel_reason text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id,patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id,service_id) REFERENCES grooming.service,
  FOREIGN KEY (tenant_id,location_id,groomer_staff_id) REFERENCES identity.staff,
  CHECK ((status='cancelled') = (btrim(cancel_reason) <> '')),
  CHECK (status NOT IN ('ready_for_pickup','picked_up') OR pickup_ready_at IS NOT NULL),
  CHECK ((status='picked_up') = (picked_up_at IS NOT NULL)),
  EXCLUDE USING gist (tenant_id WITH =, groomer_staff_id WITH =, tstzrange(starts_at,ends_at,'[)') WITH &&)
    WHERE (status NOT IN ('cancelled','picked_up')),
  EXCLUDE USING gist (tenant_id WITH =, patient_id WITH =, tstzrange(starts_at,ends_at,'[)') WITH &&)
    WHERE (status NOT IN ('cancelled','picked_up'))
);
CREATE INDEX grooming_schedule ON grooming.appointment (tenant_id,location_id,starts_at);
