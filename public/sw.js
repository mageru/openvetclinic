const shellCache = 'ovc-shell-v1';
const shellFiles = ['/manifest.webmanifest', '/clinic.svg', '/workspace.svg'];
const assetPath = /^\/assets\/[\w.-]+$/;

async function cacheShell(response) {
  if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) return;
  const html = await response.clone().text();
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[\w.-]+)"/g)].map(match => match[1]);
  if (!assets.length) return;
  const cache = await caches.open(shellCache);
  await Promise.all([...new Set(assets)].map(async path => {
    if (!await cache.match(path)) await cache.add(path);
  }));
  await cache.put('/index.html', response.clone());
  await cache.put('/', response.clone());
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(shellCache);
    await cache.addAll(shellFiles);
    await cacheShell(await fetch('/index.html', { cache: 'reload' }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('ovc-shell-') && name !== shellCache) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Authenticated API responses are no-store. The app handles scoped offline snapshots.
  if (request.mode === 'navigate' && ['/', '/index.html'].includes(url.pathname)) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if ([502, 503, 504].includes(response.status)) {
          const cached = await (await caches.open(shellCache)).match(url.pathname);
          return cached ?? response;
        }
        await cacheShell(response).catch(() => {});
        return response;
      } catch {
        const cache = await caches.open(shellCache);
        return await cache.match(url.pathname) ?? Response.error();
      }
    })());
  } else if (assetPath.test(url.pathname) || shellFiles.includes(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(shellCache);
      const cached = await cache.match(url.pathname);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(url.pathname, response.clone()).catch(() => {});
      return response;
    })());
  }
});
