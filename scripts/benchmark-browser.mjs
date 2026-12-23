import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

export async function waitFor(get, label, timeout = 10_000) {
  const deadline = performance.now() + timeout;
  let result;
  do {
    result = await get();
    if (result) return result;
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error('Timed out: ' + label);
}

export async function withBrowser(origin, run) {
  const profile = await mkdtemp(join(tmpdir(), 'ovc-benchmark-chrome-'));
  let child, socket;
  try {
    let failure, endpoint;
    const binaries = process.env.CHROME_BIN ? [process.env.CHROME_BIN] : ['google-chrome', 'chromium', 'chromium-browser'];
    for (const binary of binaries) {
      child = spawn(binary, [
        '--headless=new', '--disable-dev-shm-usage', '--disable-background-networking',
        '--remote-debugging-port=0', '--window-size=1440,1000', '--user-data-dir=' + profile,
        ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank',
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      if (await new Promise(resolve => {
        child.once('error', () => resolve(false));
        child.once('spawn', () => resolve(true));
      })) break;
      child = undefined;
    }
    if (!child) throw new Error('Install Chrome or Chromium, or set CHROME_BIN to its executable.');
    child.on('exit', code => { failure = new Error('Chrome exited before the benchmark completed: ' + code); });
    let startup = '';
    child.stderr.on('data', chunk => {
      if (endpoint) return;
      startup = (startup + chunk).slice(-4000);
      endpoint = startup.match(/DevTools listening on ws:\/\/([^/]+)/)?.[1];
    });
    await waitFor(() => {
      if (failure) throw failure;
      return endpoint;
    }, 'Chrome DevTools endpoint');
    const pages = await (await fetch('http://' + endpoint + '/json/list')).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let sequence = 0;
    const pending = new Map();
    socket.addEventListener('message', ({ data }) => {
      const result = JSON.parse(data);
      pending.get(result.id)?.(result);
    });
    const send = (method, params) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Chrome did not respond to ' + method));
      }, 12_000);
      pending.set(id, result => {
        clearTimeout(timer);
        pending.delete(id);
        if (result.error) reject(new Error(method + ': ' + result.error.message));
        else resolve(result.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (fn, ...args) => {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
      return reply.result.value;
    };
    const find = (selector, text) => [...document.querySelectorAll(selector)]
      .find(el => el.getClientRects().length && !el.matches(':disabled') &&
        (text == null || (el.innerText ?? el.textContent).trim() === text));
    const wait = (label, fn, ...args) => waitFor(async () => {
      try { return await evaluate(fn, ...args); }
      catch (error) {
        if (!/Inspected target navigated|Cannot find (?:default )?context|Execution context was destroyed/.test(error.message)) throw error;
      }
    }, label);
    let clicks = 0;
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setCacheDisabled', { cacheDisabled: true });
    await send('Network.setBypassServiceWorker', { bypass: true });
    const navigate = async (hash = '') => {
      await send('Runtime.evaluate', { expression: 'setTimeout(() => location.replace("about:blank"), 0); void 0' });
      await wait('blank page', () => location.href === 'about:blank');
      await send('Runtime.evaluate', { expression: 'setTimeout(() => location.replace(' + JSON.stringify(origin + '/' + hash) + '), 0); void 0' });
    };
    return await run({
      navigate, wait, evaluate, count: () => clicks,
      cookie: cookie => send('Network.setCookie', { url: origin, name: cookie.name, value: cookie.value, httpOnly: true }),
      async click(selector, text) {
        const point = await waitFor(() => evaluate((source, selector, text) => {
          const el = (0, eval)('(' + source + ')')(selector, text);
          if (!el) return false;
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const bounds = el.getBoundingClientRect();
          const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
          return el.contains(document.elementFromPoint(x, y)) && { x, y };
        }, find.toString(), selector, text), 'action ' + selector + (text ? ' / ' + text : ''));
        for (const type of ['mousePressed', 'mouseReleased']) {
          await send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
        }
        clicks++;
      },
      async input(selector, value) {
        await wait('field ' + selector, (selector, value) => {
          const el = document.querySelector(selector);
          if (!el || el.disabled || (el instanceof HTMLSelectElement && !Array.from(el.options).some(option => option.value === value))) return false;
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
          el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
          return true;
        }, selector, value);
      },
    });
  } finally {
    socket?.close();
    await stop(child);
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
