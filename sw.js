// 오프라인에서도 앱 화면이 열리도록 캐시 (녹음 데이터는 IndexedDB에 따로 저장)
const V = 'medrecord-v5';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'fuzzy.js', 'slides.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'vendor/pdf.min.js', 'vendor/pdf.worker.min.js'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const same = url.origin === location.origin;
  const cdn = /cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net/.test(url.host);
  if (!same && !cdn) return;
  // 앱 파일: 네트워크 우선(업데이트 반영), 실패 시 캐시. CDN: 캐시 우선.
  e.respondWith((async () => {
    const c = await caches.open(V);
    if (cdn) {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') c.put(req, res.clone());
      return res;
    }
    try {
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    } catch {
      return (await c.match(req)) || (await c.match('index.html'));
    }
  })());
});
