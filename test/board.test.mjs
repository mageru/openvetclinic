import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('board distinguishes two visits for the same patient at the same clinic-local time', async () => {
  const vite = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false },
  });
  try {
    const { Board } = await vite.ssrLoadModule('/web/schedule.tsx');
    const clinic = { today: '2026-12-22', time_zone: 'America/Chicago' };
    const patient = {
      patient: 'Maple', client: 'Olivia Bennett', provider: 'Dr. Maya Chen', type: 'Wellness exam',
      species: 'Dog', status: 'in_room', status_at: '2026-12-22T16:00:00Z', has_visit: true,
    };
    const rows = [
      { ...patient, id: 'older-visit', starts_at: '2026-12-22T01:00:00Z' },
      { ...patient, id: 'todays-visit', starts_at: '2026-12-23T01:00:00Z' },
    ];
    const markup = renderToStaticMarkup(createElement(Board, { rows, clinic, onChange() {} }));
    const cards = [...markup.matchAll(/<article\b[^>]*>(.*?)<\/article>/gs)].map(match => match[1]);
    assert.equal(cards.length, 2);
    assert.ok(cards.every(card => card.includes('Maple') && card.includes('7:00 PM')));
    assert.match(cards[0], /<strong>Monday, Dec 21, 2026<\/strong>/);
    assert.match(cards[0], /href="#visit\/older-visit"/);
    assert.doesNotMatch(cards[1], /<strong>\w+, Dec (21|22), 2026<\/strong>/);
    assert.match(cards[1], /href="#visit\/todays-visit"/);
  } finally {
    await vite.close();
  }
});

test('board drag-and-drop transition rules enforce allowed lanes and never bypass checkout', async () => {
  const vite = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false },
  });
  try {
    const {
      boardLanes, canDragStatus, dropTargetForLane, invalidDropReason, moveOptionLabel,
    } = await vite.ssrLoadModule('/web/board-dnd.ts');
    const lane = id => boardLanes.find(l => l.id === id);

    assert.deepEqual(dropTargetForLane('booked', lane('checked_in')), { status: 'checked_in', label: 'Check in' });
    assert.equal(dropTargetForLane('booked', lane('expected')), null);
    assert.equal(dropTargetForLane('booked', lane('in_care')), null);
    assert.equal(dropTargetForLane('booked', lane('ready_to_pay')), null);
    assert.equal(dropTargetForLane('booked', lane('checked_out')), null);

    assert.deepEqual(dropTargetForLane('confirmed', lane('checked_in')), { status: 'checked_in', label: 'Check in' });
    assert.deepEqual(dropTargetForLane('checked_in', lane('in_care')), { status: 'in_room', label: 'Move to room' });
    assert.equal(dropTargetForLane('checked_in', lane('ready_to_pay')), null);

    assert.deepEqual(dropTargetForLane('in_room', lane('ready_to_pay')), { status: 'ready_for_checkout', label: 'Ready for checkout' });
    assert.equal(dropTargetForLane('in_room', lane('in_care')), null);
    assert.deepEqual(dropTargetForLane('with_doctor', lane('ready_to_pay')), { status: 'ready_for_checkout', label: 'Ready for checkout' });

    assert.deepEqual(dropTargetForLane('ready_for_checkout', lane('in_care')), { status: 'with_doctor', label: 'Return to doctor' });
    assert.equal(dropTargetForLane('ready_for_checkout', lane('checked_out')), null);
    assert.match(invalidDropReason('ready_for_checkout', lane('checked_out')), /Use Checkout/);
    assert.equal(invalidDropReason('in_room', lane('in_care')), null);
    assert.match(invalidDropReason('booked', lane('ready_to_pay')), /Cannot move directly/);

    assert.equal(canDragStatus('booked', true), true);
    assert.equal(canDragStatus('ready_for_checkout', true), true);
    assert.equal(canDragStatus('checked_out', true), false);
    assert.equal(canDragStatus('booked', false), false);

    assert.equal(moveOptionLabel('booked', 'checked_in', 'Check in'), 'Check in (Checked in)');
    assert.equal(moveOptionLabel('booked', 'confirmed', 'Confirm'), 'Confirm');
    assert.equal(moveOptionLabel('in_room', 'with_doctor', 'With doctor'), 'With doctor');
    assert.equal(moveOptionLabel('ready_for_checkout', 'with_doctor', 'Return to doctor'), 'Return to doctor (In care)');
  } finally {
    await vite.close();
  }
});

test('board renders drag handles and keyboard Move controls only for movable cards and authorized users', async () => {
  const vite = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false },
  });
  try {
    const { Board } = await vite.ssrLoadModule('/web/schedule.tsx');
    const clinic = { today: '2026-12-22', time_zone: 'America/Chicago' };
    const base = {
      client: 'Olivia Bennett', provider: 'Dr. Maya Chen', type: 'Wellness exam',
      species: 'Dog', starts_at: '2026-12-22T16:00:00Z', status_at: '2026-12-22T16:00:00Z',
      local_date: '2026-12-22', local_time: '10:00', version: 1, has_visit: true,
    };
    const rows = [
      { ...base, id: 'a1', patient: 'Maple', status: 'booked', has_visit: false },
      { ...base, id: 'a2', patient: 'Biscuit', status: 'ready_for_checkout' },
      { ...base, id: 'a3', patient: 'Clover', status: 'checked_out' },
    ];
    const markup = renderToStaticMarkup(createElement(Board, { rows, clinic, onChange() {} }));
    const cards = [...markup.matchAll(/<article\b([^>]*)>(.*?)<\/article>/gs)];
    assert.equal(cards.length, 3);

    assert.match(cards[0][1], /data-draggable="true"/);
    assert.match(cards[0][2], /class="drag-handle"/);
    assert.match(cards[0][2], /aria-label="Move Maple"/);
    assert.match(cards[0][2], /Check in \(Checked in\)/);
    assert.match(cards[0][2], /Cancel booking/);

    assert.match(cards[1][1], /data-draggable="true"/);
    assert.match(cards[1][2], /aria-label="Move Biscuit"/);
    assert.match(cards[1][2], /Return to doctor \(In care\)/);
    assert.doesNotMatch(cards[1][2], /Checked out/);

    assert.doesNotMatch(cards[2][1], /data-draggable="true"/);
    assert.doesNotMatch(cards[2][2], /class="drag-handle"/);
    assert.doesNotMatch(cards[2][2], /aria-label="Move Clover"/);
  } finally {
    await vite.close();
  }
});

test('schedule and board show series and procedure details without granting read-only staff cancellation access', async () => {
  const vite = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false },
  });
  try {
    const { AppointmentTable, Board } = await vite.ssrLoadModule('/web/schedule.tsx');
    const clinic = { today: '2026-12-22', time_zone: 'America/Chicago' };
    const rows = [{
      id: 'appointment', client: 'Olivia Bennett', provider: 'Dr. Maya Chen', patient: 'Maple', type: 'Dental',
      species: 'Dog', starts_at: '2026-12-22T16:00:00Z', status: 'booked', local_date: clinic.today,
      series_id: 'series', occurrence_index: 2, drop_off_at: '2026-12-22T14:30:00Z',
      pick_up_at: '2026-12-22T20:00:00Z', fasting_hours: 9, pre_op_instructions: 'Bring medications',
    }];
    for (const View of [AppointmentTable, Board]) {
      const props = { rows, clinic, onChange() {} };
      const markup = renderToStaticMarkup(createElement(View, props));
      assert.match(markup, /title="Occurrence 2">Series/);
      assert.match(markup, /Drop-off 8:30 AM · Pick-up 2:00 PM/);
      assert.match(markup, /Fasting: 9 hours/);
      assert.match(markup, /Pre-op: Bring medications/);
      assert.match(markup, /Cancel remaining series/);
      const readOnly = renderToStaticMarkup(createElement(View, { ...props, user: { permissions: ['appointments.read'] } }));
      assert.match(readOnly, /title="Occurrence 2">Series/);
      assert.doesNotMatch(readOnly, /Cancel remaining series/);
      const bookOnly = renderToStaticMarkup(createElement(View, { ...props, user: { permissions: ['appointments.read', 'appointments.book'] } }));
      assert.doesNotMatch(bookOnly, /Cancel remaining series/);
      const statusOnly = renderToStaticMarkup(createElement(View, { ...props, user: { permissions: ['appointments.read', 'appointments.status'] } }));
      assert.match(statusOnly, /Cancel remaining series/);
      const empty = renderToStaticMarkup(createElement(View, { ...props, rows: [] }));
      assert.doesNotMatch(empty, /Drop-off|Cancel remaining series/);
    }
  } finally {
    await vite.close();
  }
});
