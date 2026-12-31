// LOA lookup 화면 파일을 기기에 보관해 다음부터 네트워크를 기다리지 않고 바로 연다.
// 새 버전은 뒤에서 받아 두고, 바뀌었으면 화면에 알린다. 캐릭터 정보는 여기서 다루지 않는다(index.html의 Vault).
const PAGE = 'loa-page-1', FONT = 'loa-font-1', HOME = new URL('./', self.location).href;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('loa-') && k !== PAGE && k !== FONT) await caches.delete(k);
  await self.clients.claim();
})()));

async function renew(old, clientId) {
  const r = await fetch(HOME, { cache: 'no-cache' });
  if (!r.ok || r.redirected) return r;
  const c = await caches.open(PAGE);
  const body = await r.clone().text(), was = old ? await old.text() : null;
  await c.put(HOME, r.clone());
  if (was !== null && was !== body) {
    const to = clientId && await self.clients.get(clientId);
    (to ? [to] : await self.clients.matchAll({ type: 'window' })).forEach(x => x.postMessage({ type: 'loa-new' }));
  }
  return r;
}

self.addEventListener('fetch', e => {
  const q = e.request; if (q.method !== 'GET') return;
  const u = new URL(q.url);
  if (q.mode === 'navigate') {
    if (u.origin + u.pathname !== HOME || u.search) return; // ?v= 같은 주소는 항상 새로 받는다
    e.respondWith((async () => {
      const hit = await (await caches.open(PAGE)).match(HOME);
      const next = renew(hit && hit.clone(), e.resultingClientId);
      if (!hit) return next;
      e.waitUntil(next.catch(() => {}));
      return hit;
    })());
    return;
  }
  if (u.hostname === 'cdn.jsdelivr.net' && q.mode === 'cors') {
    e.respondWith((async () => {
      const c = await caches.open(FONT), hit = await c.match(q.url); if (hit) return hit;
      const r = await fetch(q); if (r.ok) e.waitUntil(c.put(q.url, r.clone())); return r;
    })());
  }
});
