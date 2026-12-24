-- Synthetic history for scripts/load-benchmark.mjs: a 15-doctor clinic with about two years of records.
-- Applied after demo.sql and benchmark-fixture.sql. Never load this into a real clinic database.

INSERT INTO identity.staff (tenant_id, location_id, id, name, email, role)
SELECT l.tenant_id, l.id, md5('load-' || role || '-' || n)::uuid,
  'Load ' || role || ' ' || n, 'load-' || role || '-' || n || '@example.test', role
FROM identity.location l
CROSS JOIN (VALUES ('technician', 10), ('receptionist', 20), ('manager', 5)) wanted(role, count)
CROSS JOIN LATERAL generate_series(1, wanted.count) n;

INSERT INTO registry.client (tenant_id, id, name, email, phone)
SELECT id, md5('load-client-' || n)::uuid,
  (ARRAY['Alex','Blair','Casey','Devon','Emery','Finley','Harper','Jordan','Morgan','Riley'])[1 + n % 10] || ' ' ||
  (ARRAY['Alvarez','Brooks','Chen','Diaz','Evans','Foster','Garcia','Hughes','Iyer','Jensen','Kim','Lopez','Meyer'])[1 + n % 13] ||
  ' ' || n, 'load-client-' || n || '@example.test', '+1555' || lpad(n::text, 7, '0')
FROM identity.tenant CROSS JOIN generate_series(1, 20000) n;

UPDATE registry.client SET tags = ARRAY['wellness-plan'] WHERE email LIKE 'load-client-%0@example.test';
UPDATE registry.client SET additional_emails = ARRAY['family.' || email], additional_phones = ARRAY['+1666' || right(phone, 7)]
WHERE email LIKE 'load-client-%7@example.test';

INSERT INTO registry.household_member (tenant_id, client_id, name, phone, email, roles)
SELECT tenant_id, id, 'Sam ' || split_part(name, ' ', 2), '+1777' || right(phone, 7), 'sam.' || email, ARRAY['authorized_pickup']
FROM registry.client WHERE email LIKE 'load-client-%3@example.test';

INSERT INTO registry.patient (tenant_id, id, client_id, name, species, microchip)
SELECT id, md5('load-patient-' || n)::uuid, md5('load-client-' || (1 + (n - 1) % 20000))::uuid,
  (ARRAY['Bailey','Coco','Daisy','Milo','Luna','Ollie','Pepper','Rocky','Sadie','Teddy','Ziggy'])[1 + n % 11] || ' ' || n,
  CASE WHEN n % 3 = 0 THEN 'Cat' ELSE 'Dog' END, '9001' || lpad(n::text, 11, '0')
FROM identity.tenant CROSS JOIN generate_series(1, 28000) n;

-- Referenced tables are analyzed as they fill; otherwise foreign key checks are planned for empty tables.
ANALYZE registry.client, registry.patient;

CREATE TEMP TABLE load_slot AS
WITH doctors AS (
  SELECT tenant_id, location_id, id, row_number() OVER (ORDER BY id)::int AS doctor
  FROM identity.staff WHERE active AND role = 'veterinarian'
), slots AS (
  SELECT d.tenant_id, d.location_id, d.id AS provider_id, md5(d.id::text || day || ':' || slot)::uuid AS id, day, slot,
    1 + mod((day + 1000) * 240 + (d.doctor - 1) * 16 + slot, 28000) AS pet,
    ((now() AT TIME ZONE l.time_zone)::date + day + time '08:00' + slot * interval '30 minutes')
      AT TIME ZONE l.time_zone AS starts_at
  FROM doctors d
  JOIN identity.location l ON (l.tenant_id, l.id) = (d.tenant_id, d.location_id)
  CROSS JOIN generate_series(-730, 30) day
  CROSS JOIN generate_series(0, 15) slot
)
SELECT * FROM slots s WHERE NOT EXISTS (
  SELECT FROM scheduling.appointment a WHERE a.tenant_id = s.tenant_id AND a.location_id = s.location_id
    AND a.provider_id = s.provider_id AND date_trunc('day', a.starts_at, 'UTC') = date_trunc('day', s.starts_at, 'UTC')
    AND a.starts_at < s.starts_at + interval '30 minutes' AND a.ends_at > s.starts_at);

INSERT INTO scheduling.appointment (tenant_id, location_id, id, client_id, patient_id, provider_id, type_id,
  starts_at, ends_at, reason, status)
SELECT tenant_id, location_id, id, md5('load-client-' || (1 + (pet - 1) % 20000))::uuid, md5('load-patient-' || pet)::uuid,
  provider_id, 'wellness', starts_at, starts_at + interval '30 minutes', 'Load history',
  (CASE WHEN day < 0 THEN 'checked_out' WHEN day = 0 AND slot < 2 THEN 'with_doctor' ELSE 'booked' END)::scheduling.status
FROM load_slot;

ANALYZE scheduling.appointment;

INSERT INTO scheduling.transition (tenant_id, location_id, appointment_id, version, actor_id, status, occurred_at)
SELECT tenant_id, location_id, id, 1, provider_id, 'booked', starts_at - interval '7 days' FROM load_slot;

INSERT INTO clinical.visit (tenant_id, location_id, id, appointment_id, patient_id, opened_at)
SELECT tenant_id, location_id, md5('load-visit-' || id)::uuid, id, md5('load-patient-' || pet)::uuid, starts_at
FROM load_slot WHERE day < 0 OR (day = 0 AND slot < 2);

ANALYZE clinical.visit;

INSERT INTO clinical.note (tenant_id, location_id, visit_id, subjective, objective, assessment, plan,
  weight_kg, author_id, signed_at)
SELECT tenant_id, location_id, md5('load-visit-' || id)::uuid, 'Annual wellness history. Eating and drinking normally.',
  'Bright, alert and responsive. Heart and lungs clear.', 'Healthy adult.', 'Recheck in one year.',
  5 + pet % 30, provider_id, starts_at + interval '1 hour'
FROM load_slot WHERE day < -1;

INSERT INTO billing.invoice (tenant_id, location_id, id, visit_id, currency, total_minor, posted_at)
SELECT tenant_id, location_id, md5('load-invoice-' || id)::uuid, md5('load-visit-' || id)::uuid, 'USD', 6500,
  starts_at + interval '1 hour'
FROM load_slot WHERE day < -1;

ANALYZE billing.invoice;

INSERT INTO billing.invoice_line (tenant_id, location_id, invoice_id, position, description, quantity, unit_price_minor)
SELECT tenant_id, location_id, md5('load-invoice-' || id)::uuid, 1, 'Wellness exam', 1, 6500
FROM load_slot WHERE day < -1;

INSERT INTO billing.payment (tenant_id, location_id, invoice_id, amount_minor, method, recorded_at, recorded_by)
SELECT tenant_id, location_id, md5('load-invoice-' || id)::uuid, 6500, 'external_card', starts_at + interval '1 hour', provider_id
FROM load_slot WHERE day < -1;

INSERT INTO clinical.vaccination (tenant_id, location_id, patient_id, vaccine_name, administered_on, due_on, administered_by)
SELECT tenant_id, location_id, md5('load-patient-' || pet)::uuid, 'Rabies', starts_at::date, starts_at::date + 365, provider_id
FROM load_slot WHERE day < -1 AND mod(slot, 4) = 1;

INSERT INTO clinical.chart_entry (tenant_id, location_id, patient_id, kind, title, detail, occurred_on, author_id)
SELECT tenant_id, location_id, md5('load-patient-' || pet)::uuid,
  (ARRAY['allergy','alert','medication','lab'])[1 + mod(pet + day + 1000, 4)], 'Synthetic chart entry', 'Load history',
  starts_at::date, provider_id
FROM load_slot WHERE day < 0 AND mod(slot, 4) = 0;

INSERT INTO audit.event (tenant_id, location_id, actor_id, action, subject_id, occurred_at, actor_name, actor_email, actor_role)
SELECT tenant_id, location_id, provider_id, action, id, starts_at, 'Load doctor', 'load@example.test', 'veterinarian'
FROM load_slot CROSS JOIN unnest(ARRAY['appointment.booked', 'clinical.read', 'note.signed']) action WHERE day < 0;

-- status_at defaults to the load time, which would put years of visits on today's board.
UPDATE scheduling.appointment SET status_at = ends_at WHERE status = 'checked_out' AND ends_at < now() - interval '1 day';

DROP TABLE load_slot;
ANALYZE;
