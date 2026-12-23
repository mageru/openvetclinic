import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('the service worker uses the cached shell for failed navigations when available', async () => {
  const source = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  const origin = 'https://clinic.example.test';
  const shell = new Response('cached workspace');
  let cached = shell, response, failure, handleFetch;
  runInNewContext(source, {
    URL, Response,
    self: { location: { origin }, addEventListener: (name, handle) => { if (name === 'fetch') handleFetch = handle; } },
    fetch: async () => { if (failure) throw failure; return response; },
    caches: { open: async () => ({ match: async () => cached }) },
  });
  function request(path = '/') {
    let result;
    handleFetch({ request: { method: 'GET', mode: 'navigate', url: origin + path }, respondWith: value => { result = value; } });
    return result;
  }
  for (const status of [502, 503, 504]) {
    response = new Response('gateway', { status });
    assert.equal(await request('/index.html'), shell);
  }
  cached = undefined;
  assert.equal(await request(), response);
  cached = shell;
  response = new Response('missing', { status: 404 });
  assert.equal(await request(), response);
  response = new Response('live workspace');
  assert.equal(await request(), response);
  failure = new TypeError('offline');
  assert.equal(await request(), shell);
  cached = undefined;
  assert.equal((await request()).type, 'error');
});
