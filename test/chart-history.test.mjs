import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('history heading identifies a filtered document outside the screen-only filter control', async () => {
  const vite = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false },
  });
  try {
    const { HistoryHeading } = await vite.ssrLoadModule('/web/chart.tsx');
    const render = filter => renderToStaticMarkup(createElement(HistoryHeading, {
      patient: 'Maple', filter, canReadBilling: false, onFilter() {},
    }));
    const filtered = render('lab');
    assert.match(filtered, /<strong>Filtered to: Lab result<\/strong><\/p><\/div><label class="chart-filter">/);
    assert.match(filtered, /<option value="lab" selected="">Lab result<\/option>/);
    assert.doesNotMatch(filtered, /value="invoice"/);
    assert.doesNotMatch(render(''), /Filtered to:/);
  } finally {
    await vite.close();
  }
});
