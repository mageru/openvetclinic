CREATE TABLE inventory.vendor (
  tenant_id uuid REFERENCES identity.tenant,
  id uuid DEFAULT gen_random_uuid(),
  name text NOT NULL,
  account_number text,
  contact_name text,
  email text,
  phone text,
  notes text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX vendor_active_name ON inventory.vendor (tenant_id, lower(name)) WHERE active;

CREATE TABLE inventory.vendor_item (
  tenant_id uuid,
  catalog_location_id uuid,
  vendor_id uuid,
  item_id uuid,
  vendor_sku text NOT NULL,
  unit_cost_minor integer NOT NULL CHECK (unit_cost_minor >= 0),
  PRIMARY KEY (tenant_id, catalog_location_id, vendor_id, item_id),
  UNIQUE (tenant_id, catalog_location_id, vendor_id, vendor_sku),
  FOREIGN KEY (tenant_id, vendor_id) REFERENCES inventory.vendor,
  FOREIGN KEY (tenant_id, catalog_location_id, item_id) REFERENCES billing.catalog_item
);

CREATE TABLE inventory.reorder_rule (
  tenant_id uuid,
  catalog_location_id uuid,
  location_id uuid,
  item_id uuid,
  preferred_vendor_id uuid,
  vendor_sku text,
  reorder_point integer NOT NULL CHECK (reorder_point >= 0),
  par_level integer NOT NULL CHECK (par_level >= reorder_point),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, catalog_location_id, location_id, item_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, catalog_location_id, item_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, preferred_vendor_id) REFERENCES inventory.vendor
);

CREATE SEQUENCE inventory.purchase_order_number;

CREATE TABLE inventory.purchase_order (
  tenant_id uuid,
  catalog_location_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  order_number text NOT NULL DEFAULT ('PO-' || nextval('inventory.purchase_order_number')),
  vendor_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'ordered', 'partially_received', 'received', 'cancelled')),
  expected_on date,
  notes text,
  created_by uuid NOT NULL,
  ordered_at timestamptz,
  received_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, order_number),
  UNIQUE (tenant_id, catalog_location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, vendor_id) REFERENCES inventory.vendor,
  FOREIGN KEY (tenant_id, catalog_location_id, created_by) REFERENCES identity.staff,
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL)),
  CHECK ((status = 'received') = (received_at IS NOT NULL))
);
CREATE INDEX purchase_order_location ON inventory.purchase_order (tenant_id, catalog_location_id, location_id, created_at DESC);

CREATE TABLE inventory.purchase_order_line (
  tenant_id uuid,
  catalog_location_id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL,
  vendor_sku text,
  ordered_quantity integer NOT NULL CHECK (ordered_quantity BETWEEN 1 AND 10000),
  received_quantity integer NOT NULL DEFAULT 0 CHECK (received_quantity BETWEEN 0 AND ordered_quantity),
  unit_cost_minor integer NOT NULL CHECK (unit_cost_minor >= 0),
  purchase_unit text,
  units_per_purchase integer NOT NULL CHECK (units_per_purchase BETWEEN 1 AND 10000),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, catalog_location_id, purchase_order_id) REFERENCES inventory.purchase_order (tenant_id, catalog_location_id, id),
  FOREIGN KEY (tenant_id, catalog_location_id, item_id) REFERENCES billing.catalog_item
);
CREATE INDEX purchase_order_line_parent ON inventory.purchase_order_line (tenant_id, purchase_order_id);

ALTER TABLE inventory.movement ADD COLUMN purchase_order_line_id uuid,
  ADD FOREIGN KEY (tenant_id, purchase_order_line_id) REFERENCES inventory.purchase_order_line (tenant_id, id),
  ADD CHECK (purchase_order_line_id IS NULL OR kind = 'receive');
