ALTER TABLE identity.location
  ADD COLUMN locale text NOT NULL DEFAULT 'en-US',
  ADD COLUMN date_format text NOT NULL DEFAULT 'MDY' CHECK (date_format IN ('MDY', 'DMY', 'YMD')),
  ADD COLUMN time_format text NOT NULL DEFAULT '12h' CHECK (time_format IN ('12h', '24h')),
  ADD COLUMN weight_unit text NOT NULL DEFAULT 'kg' CHECK (weight_unit IN ('kg', 'lb'));
