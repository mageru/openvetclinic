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
    assert.match(cards[0], /Monday, December 21, 2026/);
    assert.match(cards[0], /href="#visit\/older-visit"/);
    assert.doesNotMatch(cards[1], /December (21|22), 2026/);
    assert.match(cards[1], /href="#visit\/todays-visit"/);
  } finally {
    await vite.close();
  }
});
