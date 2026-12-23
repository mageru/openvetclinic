CREATE TABLE inventory.vaccination_charge (
  tenant_id uuid,
  location_id uuid,
  vaccination_id uuid,
  charge_id uuid,
  PRIMARY KEY (tenant_id, location_id, vaccination_id),
  FOREIGN KEY (tenant_id, location_id, vaccination_id) REFERENCES clinical.vaccination,
  FOREIGN KEY (tenant_id, location_id, charge_id) REFERENCES billing.charge
);
CREATE INDEX vaccination_charge_by_charge ON inventory.vaccination_charge (tenant_id, location_id, charge_id);
