import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

test('webhooks validate all DNS answers and fall back only before connecting', async t => {
  const ipv6 = { address: '2606:4700::1111', family: 6 };
  const ipv4 = { address: '1.1.1.1', family: 4 };
  const attempts = [];
  let answers = [ipv6, ipv4];
  let failure = ipv6.address;
  let statusCode = 200;
  t.mock.method(dns, 'lookup', async (hostname, options) => {
    assert.equal(hostname, 'receiver.example.test');
    assert.equal(options.all, true);
    return answers;
  });
  t.mock.method(https, 'request', (url, options, onResponse) => {
    assert.equal(url.hostname, 'receiver.example.test');
    const req = new EventEmitter();
    req.end = () => {
      options.lookup(url.hostname, {}, (error, address, family) => {
        assert.ifError(error);
        assert.equal(options.family, family);
        attempts.push(address);
        queueMicrotask(() => {
          const socket = new EventEmitter();
          req.emit('socket', socket);
          if (address === failure) {
            req.emit('error', new Error('connection refused'));
            return;
          }
          socket.emit('secureConnect');
          const response = new EventEmitter();
          response.statusCode = statusCode;
          response.setEncoding = () => {};
          onResponse(response);
          response.emit('data', 'response');
          response.emit('end');
        });
      });
    };
    return req;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const { sendWebhook } = await import('../dist/server/webhooks.js');
  const send = () => sendWebhook('https://receiver.example.test/events', 'test-secret', 'event-id', 'webhook.test', '{}');
  assert.deepEqual(await send(), { status: 200, body: 'response' });
  assert.deepEqual(attempts.splice(0), [ipv6.address, ipv4.address]);

  failure = null;
  statusCode = 503;
  assert.equal((await send()).status, 503);
  assert.deepEqual(attempts.splice(0), [ipv6.address]);

  answers = [ipv4, { address: '127.0.0.1', family: 4 }];
  await assert.rejects(send, /public IP address/);
  answers = [];
  await assert.rejects(send, /public IP address/);
  assert.deepEqual(attempts, []);
});
