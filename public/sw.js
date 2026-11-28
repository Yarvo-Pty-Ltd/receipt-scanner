// Keeps the app on the phone, so it opens, scans and reads a receipt on a site with no signal. Receipts
// waiting to be filed are in queue.js; this only keeps the page and its files.
//
// The page and its scripts are fetched fresh whenever there is signal, so a deploy reaches the phone on
// the next open, and come from here when there is none. The fonts, images and OCR engine never change
// under the same name, so those come from here first. Requests to GitHub's API are not touched.
const CACHE = 'yarvo-receipts-v1';

// What the page needs to open and read. The OCR engine's core is picked at run time from what the device
// supports, so the one in use is cached when it is first fetched, by the worker through this script.
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'css/app.css', 'css/fonts.css',
  'app.js', 'checks.js', 'combine.js', 'config.js', 'enhance.js', 'file.js', 'github.js', 'ocr.js',
  'parse.js', 'queue.js', 'rows.js', 'scan.js',
  'assets/ocr/tesseract.esm.min.js', 'assets/ocr/worker.min.js', 'assets/ocr/eng.traineddata.gz',
  'assets/icons/apple-touch-icon.png', 'assets/icons/favicon-32.png', 'assets/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

const LASTING = /\/assets\/(?:ocr|fonts|brand|icons)\//;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // The address after # is never sent, so a link carrying the receipts code is the page itself.
  const key = req.mode === 'navigate' ? new Request(new URL('./', self.registration.scope)) : req;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (LASTING.test(url.pathname)) {
      const kept = await cache.match(key);
      if (kept) return kept;
      const got = await fetch(req);
      // A failed write (storage full, a partial response) must not fail the page load.
      if (got.ok && got.status === 200) cache.put(key, got.clone()).catch(() => {});
      return got;
    }
    try {
      const got = await fetch(req);
      // A failed write (storage full, a partial response) must not fail the page load.
      if (got.ok && got.status === 200) cache.put(key, got.clone()).catch(() => {});
      return got;
    } catch (err) {
      const kept = await cache.match(key, { ignoreSearch: true });
      if (kept) return kept;
      throw err;
    }
  })());
});
