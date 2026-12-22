INSERT INTO identity.tenant VALUES ('00000000-0000-4000-8000-000000000001', 'Willow Creek Veterinary')
ON CONFLICT DO NOTHING;
INSERT INTO identity.location VALUES (
  '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
  'Main Clinic', 'America/Chicago', 'USD'
) ON CONFLICT DO NOTHING;
INSERT INTO identity.staff
SELECT l.tenant_id, l.id, ('00000000-0000-4000-8000-00000000000' || n)::uuid, s.name, s.role
FROM identity.location l CROSS JOIN (VALUES
  (3, 'Dr. Maya Chen', 'veterinarian'), (4, 'Dr. Ellis Morgan', 'veterinarian'),
  (5, 'Jamie Rivera', 'technician'), (6, 'Avery Brooks', 'receptionist')
) s(n, name, role)
WHERE l.id='00000000-0000-4000-8000-000000000002'
ON CONFLICT DO NOTHING;
INSERT INTO scheduling.appointment_type VALUES
  ('00000000-0000-4000-8000-000000000001', 'wellness', 'Wellness exam', 30),
  ('00000000-0000-4000-8000-000000000001', 'sick', 'Sick visit', 45),
  ('00000000-0000-4000-8000-000000000001', 'recheck', 'Recheck', 20),
  ('00000000-0000-4000-8000-000000000001', 'vaccines', 'Vaccination', 20)
ON CONFLICT DO NOTHING;
INSERT INTO registry.client (tenant_id, id, name, email, phone)
SELECT '00000000-0000-4000-8000-000000000001',
  ('00000000-0000-4000-8000-00000000001' || n)::uuid, name, email, phone
FROM (VALUES
  (1, 'Olivia Bennett', 'olivia@example.test', '(312) 555-0101'),
  (2, 'Marcus Lee', 'marcus@example.test', '(312) 555-0102'),
  (3, 'Sofia Patel', 'sofia@example.test', '(312) 555-0103'),
  (4, 'Nina Torres', 'nina@example.test', '(312) 555-0104'),
  (5, 'Elliot James', 'elliot@example.test', '(312) 555-0105')
) c(n, name, email, phone)
ON CONFLICT DO NOTHING;
INSERT INTO registry.patient (tenant_id, id, client_id, name, species, breed, sex, microchip, alerts)
SELECT '00000000-0000-4000-8000-000000000001',
  ('00000000-0000-4000-8000-00000000002' || n)::uuid,
  ('00000000-0000-4000-8000-00000000001' || n)::uuid, name, species, breed, sex, chip, alert
FROM (VALUES
  (1, 'Maple', 'Dog', 'Golden Retriever', 'Female', '985141000000001', ''),
  (2, 'Fig', 'Cat', 'Domestic Shorthair', 'Male', '985141000000002', 'Prefers a quiet room'),
  (3, 'Juniper', 'Dog', 'Border Collie', 'Female', '985141000000003', ''),
  (4, 'Clover', 'Rabbit', 'Mini Lop', 'Female', '', ''),
  (5, 'Biscuit', 'Dog', 'Corgi', 'Male', '985141000000005', '')
) p(n, name, species, breed, sex, chip, alert)
ON CONFLICT DO NOTHING;
WITH demo AS (
  SELECT l.*, (now() AT TIME ZONE time_zone)::date AS today
  FROM identity.location l WHERE id='00000000-0000-4000-8000-000000000002'
), booked AS (
  INSERT INTO scheduling.appointment (tenant_id, location_id, id, client_id, patient_id, provider_id, type_id, starts_at, ends_at, reason, status)
  SELECT d.tenant_id, d.id, md5(d.today::text || ':ovc-demo:' || n)::uuid, p.client_id, p.id,
    ('00000000-0000-4000-8000-00000000000' || provider)::uuid, a.kind,
    (d.today + a.slot) AT TIME ZONE d.time_zone,
    (d.today + a.slot + make_interval(mins => t.duration_minutes)) AT TIME ZONE d.time_zone,
    a.reason, a.status::scheduling.status
  FROM demo d CROSS JOIN (VALUES
    (1, 3, 'wellness', time '09:00', 'Annual wellness exam', 'checked_in'),
    (2, 4, 'sick', time '09:30', 'Reduced appetite', 'with_doctor'),
    (3, 3, 'recheck', time '10:00', 'Follow-up exam', 'ready_for_checkout'),
    (4, 4, 'wellness', time '11:30', 'New patient exam', 'confirmed'),
    (5, 3, 'vaccines', time '14:00', 'Vaccination visit', 'booked')
  ) a(n, provider, kind, slot, reason, status)
  JOIN registry.patient p ON p.id=('00000000-0000-4000-8000-00000000002' || a.n)::uuid
  JOIN scheduling.appointment_type t ON t.id=a.kind AND t.tenant_id=p.tenant_id
  WHERE p.tenant_id=d.tenant_id
  ON CONFLICT DO NOTHING
  RETURNING *
), transitions AS (
  INSERT INTO scheduling.transition (tenant_id, location_id, appointment_id, version, actor_id, status)
  SELECT tenant_id, location_id, id, version, '00000000-0000-4000-8000-000000000003', status FROM booked
)
INSERT INTO clinical.visit (tenant_id, location_id, appointment_id, patient_id)
SELECT tenant_id, location_id, id, patient_id FROM booked
WHERE status IN ('checked_in', 'with_doctor', 'ready_for_checkout');
