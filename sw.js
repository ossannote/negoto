// 電波がなくても動くように保存しておく。更新したら V の番号を上げる
const V = 'negoto-0.2.0';
const BIG = ['vendor/ort.wasm.bundle.min.mjs', 'vendor/ort-wasm-simd-threaded.wasm', 'vendor/silero_vad.onnx', 'vendor/transformers.web.min.js'];
const APP = ['./', 'style.css', 'app.js', 'db.js', 'detector.js', 'vad.js', 'worklet.js', 'asr-worker.js', 'asr-text.js', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png', 'THIRD_PARTY_LICENSES.txt'];
// cache: 'reload' で、ブラウザの一時キャッシュに残った古いファイルを取り込まないようにする
self.addEventListener('install', e => e.waitUntil(caches.open(V).then(c => c.addAll([...APP, ...BIG].map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('negoto-') && k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const hit = () => caches.match(e.request, { ignoreSearch: true });
  if (u.pathname.includes('/vendor/')) return e.respondWith(hit().then(r => r || fetch(e.request)));
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const k = r.clone(); caches.open(V).then(c => c.put(e.request, k)); } return r; }).catch(hit));
});
