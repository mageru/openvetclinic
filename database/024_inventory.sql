CREATE SCHEMA inventory;

ALTER TABLE billing.catalog_item
  ADD COLUMN barcode text,
  ADD COLUMN purchase_unit text,
  ADD COLUMN units_per_purchase integer NOT NULL DEFAULT 1 CHECK (units_per_purchase BETWEEN 1 AND 10000),
  ADD COLUMN purchase_cost_minor integer NOT NULL DEFAULT 0 CHECK (purchase_cost_minor >= 0),
  ADD COLUMN markup_bps integer CHECK (markup_bps BETWEEN 0 AND 100000),
  ADD COLUMN track_stock boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT track_stock OR kind = 'product');
CREATE UNIQUE INDEX catalog_barcode ON billing.catalog_item (tenant_id, location_id, barcode) WHERE barcode IS NOT NULL;

CREATE TABLE billing.bundle_component (
  tenant_id uuid,
  location_id uuid,
  bundle_id uuid,
  item_id uuid,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  PRIMARY KEY (tenant_id, location_id, bundle_id, item_id),
  CHECK (bundle_id <> item_id),
  FOREIGN KEY (tenant_id, location_id, bundle_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, item_id) REFERENCES billing.catalog_item
);
ALTER TABLE billing.invoice_line DROP CONSTRAINT invoice_line_tenant_id_location_id_charge_id_key;
ALTER TABLE billing.invoice_line ADD COLUMN charge_component integer NOT NULL DEFAULT 0 CHECK (charge_component >= 0);
ALTER TABLE billing.invoice_line ADD UNIQUE (tenant_id, location_id, charge_id, charge_component);

CREATE TABLE inventory.lot (
  tenant_id uuid,
  catalog_location_id uuid NOT NULL,
  item_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  lot_number text NOT NULL,
  expires_on date,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, catalog_location_id, item_id, lot_number),
  UNIQUE (tenant_id, catalog_location_id, item_id, id),
  FOREIGN KEY (tenant_id, catalog_location_id, item_id) REFERENCES billing.catalog_item
);
CREATE TRIGGER immutable_lot BEFORE UPDATE OR DELETE ON inventory.lot
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();

ALTER TABLE clinical.vaccination ADD COLUMN stock_lot_id uuid;
ALTER TABLE clinical.vaccination ADD FOREIGN KEY (tenant_id, location_id, catalog_item_id, stock_lot_id)
  REFERENCES inventory.lot (tenant_id, catalog_location_id, item_id, id);

CREATE TABLE inventory.movement (
  tenant_id uuid,
  catalog_location_id uuid NOT NULL,
  location_id uuid,
  lot_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('receive', 'count', 'adjust', 'transfer_in', 'transfer_out', 'use', 'reverse')),
  quantity integer NOT NULL,
  counted_quantity integer CHECK (counted_quantity >= 0),
  reason text NOT NULL,
  actor_id uuid NOT NULL,
  charge_id uuid,
  vaccination_id uuid,
  transfer_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, lot_id) REFERENCES inventory.lot,
  FOREIGN KEY (tenant_id, catalog_location_id, actor_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, catalog_location_id, charge_id) REFERENCES billing.charge,
  FOREIGN KEY (tenant_id, catalog_location_id, vaccination_id) REFERENCES clinical.vaccination,
  CHECK ((kind = 'count') = (counted_quantity IS NOT NULL)),
  CHECK (kind = 'count' OR quantity <> 0),
  CHECK (kind NOT IN ('receive', 'transfer_in', 'reverse') OR quantity > 0),
  CHECK (kind NOT IN ('use', 'transfer_out') OR quantity < 0)
);
CREATE INDEX movement_by_lot ON inventory.movement (tenant_id, location_id, lot_id, recorded_at);
CREATE INDEX movement_by_charge ON inventory.movement (tenant_id, catalog_location_id, charge_id) WHERE charge_id IS NOT NULL;
CREATE TRIGGER immutable_movement BEFORE UPDATE OR DELETE ON inventory.movement
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
