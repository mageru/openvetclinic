ALTER TABLE billing.invoice DROP CONSTRAINT invoice_total_minor_check;
ALTER TABLE billing.invoice ADD CONSTRAINT invoice_total_minor_check CHECK (total_minor >= 0);
