import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite, Schedule, appointmentQuery, clinicDay, equipmentUsage, shiftDate, weekDates;
before(async () => {
  vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  ({ appointmentQuery, clinicDay, equipmentUsage, shiftDate, weekDates } = await vite.ssrLoadModule('/web/schedule-calendar.ts'));
  ({ Schedule } = await vite.ssrLoadModule('/web/schedule.tsx'));
});
after(async () => { await vite?.close(); });

const day = '2026-11-01';
const room = { id: 'room', name: 'Exam Room 1', active: true, kind: 'room', category: 'exam' };
const monitor = { id: 'monitor', name: 'Ultrasound', category: 'imaging' };
const settings = {
  hours: [{ weekday: 0, is_closed: false, open_time: '09:00', close_time: '16:00' },
    { weekday: 6, is_closed: true, open_time: '09:00', close_time: '16:00' }],
  closures: [{ id: 'holiday', closure_date: '2026-10-30', all_day: true, reason: 'Holiday' },
    { id: 'partial', closure_date: day, all_day: false, start_time: '12:30', end_time: '13:30', reason: 'Inspection' }],
  resources: [room, { ...room, id: 'inactive', name: 'Inactive exam room', active: false }],
  appointment_types: [],
};
const clinic = { today: day, location: 'Main Clinic', time_zone: 'America/Chicago', doctors: [], technicians: [], types: [] };
const visits = [
  { id: 'late', patient: 'Later visit', starts_at: day + 'T18:00:00Z', room_id: null, equipment: [], status: 'booked' },
  { id: 'early', patient: 'Earlier visit', starts_at: day + 'T16:00:00Z', room_id: room.id, room_name: room.name,
    room_category: room.category, equipment: [monitor], status: 'booked' },
].map(row => ({ ...row, local_date: day, provider: 'Dr. Smith', client: 'Client', type: 'Exam', species: 'Dog' }));
const noop = () => {};
function render(view, options = {}) {
  return renderToStaticMarkup(createElement(Schedule, {
    clinic, day, view, settings, rows: visits, setDay: noop, setView: noop, book: noop, onChange: noop, ...options,
  }));
}

test('week queries anchor to Monday and include Sunday across month and DST boundaries', () => {
  assert.deepEqual(weekDates(day), ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', day]);
  assert.equal(appointmentQuery(day, 'week'), 'appointments?from=2026-10-26&to=2026-11-01');
  assert.equal(appointmentQuery(day, 'rooms'), 'appointments?date=2026-11-01');
  assert.equal(shiftDate(day, 7), '2026-11-08');
});

test('closure labels distinguish weekly hours, holidays, and unconfigured days', () => {
  assert.equal(clinicDay(settings, day, { time_format: '24h' }).label, '09:00–16:00');
  assert.deepEqual(clinicDay(settings, day).closures.map(row => row.reason), ['Inspection']);
  assert.equal(clinicDay(settings, '2026-10-30').label, 'Holiday / closed');
  assert.equal(clinicDay(settings, '2026-10-31').label, 'Closed');
  assert.deepEqual(clinicDay(undefined, day), { hours: undefined, closures: [], label: 'Hours not configured' });
});

test('room and week views display assignments, closures, and chronological appointments', () => {
  assert.deepEqual(equipmentUsage([...visits, { ...visits[1], status: 'cancelled' }]), [[monitor.id, { name: monitor.name, count: 1 }]]);
  const rooms = render('rooms');
  assert.match(rooms, /Exam Room 1/);
  assert.match(rooms, /Unassigned room/);
  assert.match(rooms, /Ultrasound · 1 visit/);
  assert.doesNotMatch(rooms, /Inactive exam room/);
  const week = render('week');
  assert.equal((week.match(/Open day schedule for/g) ?? []).length, 7);
  assert.match(week, /Previous week/);
  assert.match(week, /Next week/);
  assert.match(week, /Holiday \/ closed/);
  assert.match(week, /Partial-day clinic closure/);
  assert.ok(week.indexOf('Earlier visit') < week.indexOf('Later visit'));
  assert.match(render('list'), /Ultrasound/);
});

test('schedule reports empty views and settings load errors', () => {
  assert.match(render('rooms', { rows: [], settings: undefined, settingsError: 'Network error' }), /Could not load clinic settings: Network error/);
  assert.match(render('rooms', { rows: [], settings: undefined }), /No rooms or appointments to show/);
  assert.match(render('week', { pending: true, rows: [] }), /Loading calendar/);
  assert.match(render('list', { rows: [] }), /No appointments for this day/);
});
