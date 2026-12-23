import assert from 'node:assert/strict';
import test from 'node:test';
import { markdown, runBenchmarks, summarize } from '../scripts/benchmark.mjs';

test('nearest-rank benchmark statistics reject empty and invalid samples', () => {
  assert.deepEqual(summarize([9, 1, 4, 2, 6]), { p50: 4, p95: 9, max: 9 });
  assert.throws(() => summarize([]), /nonempty finite samples/);
  assert.throws(() => summarize([NaN]), /nonempty finite samples/);
  assert.throws(() => runBenchmarks({ port: -1 }), /TEST_PORT/);
});

test('NF-2 budgets and UX-10 click counts in the real clinic workspace', { timeout: 240_000 }, async () => {
  const result = await runBenchmarks();
  assert.deepEqual(result.performance.map(row => row.budget), [300, 1500, 1000]);
  assert.equal(result.workflows.length, 10);
  const report = markdown(result);
  for (const row of result.performance) {
    assert.equal(row.samples, 20);
    assert.ok(row.pass && row.p95 < row.budget, report);
  }
  for (const row of result.workflows) {
    assert.equal(row.samples, 3);
    assert.ok(row.pass && row.clickCounts.every(clicks => clicks > 0 && clicks <= 3), report);
    assert.ok(row.p50 > 0, report);
  }
});
