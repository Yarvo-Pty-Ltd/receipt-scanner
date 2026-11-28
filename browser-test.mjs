// Drives the real page in a real browser against serve.mjs. It is the only thing that
// exercises app.js and ocr.js, and it is what proves the reader runs on the device: it
// asserts that no request leaves this origin while a receipt is being read. Filing goes to
// api.github.com as it does on a phone, and is answered here from fake-github.mjs.
//
// puppeteer-core is deliberately NOT in package.json, which has no dependencies at all.
// Run it with:
//
//   node dev-mirror.mjs --browser
//
// which installs the driver into the mirror and starts serve.mjs on its own port.
// BROWSER_PATH overrides the Edge path below.
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fakeGitHub } from './fake-github.mjs';

const EDGE = process.env.BROWSER_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = Number(process.env.TEST_PORT ?? 8791);   // not 8790, so a dev server can stay up
const BASE = `http://127.0.0.1:${PORT}`;
const SHOT = process.env.SHOT_DIR ?? '.';
// The receipts repo the page files into. The code arrives the way a set up link carries it, after #k=.
const gh = fakeGitHub({ token: 'browser-test-code' });

// Its own server on its own port, so this is one command rather than a setup ritual.
const server = spawn(process.execPath, ['serve.mjs', '--port', String(PORT)],
                     { stdio: ['ignore', 'pipe', 'inherit'] });
await Promise.race([
  once(server.stdout, 'data'),
  new Promise((_, no) => setTimeout(() => no(new Error('serve.mjs did not start')), 10000)),
]);
const stop = () => { try { server.kill(); } catch { /* already gone */ } };
process.on('exit', stop);

let n = 0, bad = 0;
const ok = (what, cond, detail = '') => {
  n++;
  console.log(cond ? `ok ${n} ${what}` : `NOT OK ${n} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!cond) bad++;
};

/* A fake camera for the scan stage. Chrome plays a Y4M file into getUserMedia, so the
   detector, the auto-shutter and the crop run against a real video track rather than a
   mock: what is measured here is the same code path a phone takes. The docket is built
   here rather than read off disk, so the test carries its own fixture. */
const CAM_W = 640, CAM_H = 480;
// Absolute: Chrome resolves this flag against its own working directory, not the test's.
const CAMERA_FILE = resolve(SHOT, 'fake-camera.y4m');
{
  const paper = { x: 132, y: 58, w: 372, h: 356 };
  const luma = Buffer.alloc(CAM_W * CAM_H);
  for (let y = 0; y < CAM_H; y++) {
    for (let x = 0; x < CAM_W; x++) {
      const onPaper = x >= paper.x && x < paper.x + paper.w && y >= paper.y && y < paper.y + paper.h;
      const print = onPaper && (y - paper.y) % 22 < 3
                    && x - paper.x > 24 && x - paper.x < paper.w - 24;
      luma[y * CAM_W + x] = print ? 42 : onPaper ? 238 : 62 + ((x * 7 + y * 13) % 9);
    }
  }
  const flat = Buffer.alloc((CAM_W / 2) * (CAM_H / 2), 128);   // no colour, so U and V sit at the middle
  const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, flat, flat]);
  writeFileSync(CAMERA_FILE, Buffer.concat([
    Buffer.from(`YUV4MPEG2 W${CAM_W} H${CAM_H} F10:1 Ip A1:1 C420mpeg2\n`),
    ...Array(30).fill(frame),
  ]));
}

const browser = await puppeteer.launch({
  executablePath: EDGE, headless: 'new',
  args: ['--disable-gpu', '--no-sandbox', '--window-size=430,900',
         '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
         `--use-file-for-fake-video-capture=${CAMERA_FILE}`],
});
const page = await browser.newPage();
await page.setViewport({ width: 430, height: 900, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

/* Every request to api.github.com is answered from the fake, CORS headers included, the way GitHub answers a
   page on github.io. Anything else goes through untouched. */
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, accept',
               'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS' };
// noSignal cuts GitHub off the way a site with no reception does: the request fails before any answer.
let noSignal = false;
await page.setRequestInterception(true);
page.on('request', (r) => {
  if (!r.url().startsWith('https://api.github.com/')) return r.continue();
  if (noSignal) return r.abort('internetdisconnected');
  if (r.method() === 'OPTIONS') return r.respond({ status: 204, headers: CORS });
  const body = r.postData();
  const [status, json] = gh.handle(r.method(), r.url(), r.headers(), body ? JSON.parse(body) : undefined);
  return r.respond({ status, headers: CORS, contentType: 'application/json', body: JSON.stringify(json) });
});

const errors = [], requests = [];
page.on('pageerror', (e) => errors.push(String(e)));
// A request to GitHub cut on purpose by noSignal is the test, not a fault in the page.
const cut = (text) => /ERR_INTERNET_DISCONNECTED/.test(text);
page.on('console', (m) => { if (m.type() === 'error' && !cut(m.text())) errors.push(`console: ${m.text()}`); });
page.on('requestfailed', (r) => {
  if (r.url().startsWith('https://api.github.com/') && cut(r.failure()?.errorText ?? '')) return;
  errors.push(`request failed: ${r.url()} ${r.failure()?.errorText}`);
});
page.on('request', (r) => requests.push(r.url()));

await page.goto(BASE, { waitUntil: 'networkidle0' });
ok('with no receipts code the code box is open and says so',
   await page.evaluate(() => document.getElementById('key-setup').open
     && /no receipts code yet/.test(document.getElementById('key-state').textContent)));
await page.goto(`${BASE}/#k=${gh.token}`, { waitUntil: 'networkidle0' });
await page.reload({ waitUntil: 'networkidle0' });

/* ------------------------------------------------ the page wires itself up */
ok('the page loads with no JavaScript error', errors.length === 0, errors.join(' | '));
ok('the capture stage is the one showing', await page.$eval('#stage-capture', (el) => !el.hidden));
ok('the other three stages are hidden',
   await page.evaluate(() => ['reading', 'review', 'sent'].every((s) => document.getElementById(`stage-${s}`).hidden)));
ok('the category select was filled from checks.js',
   (await page.$$eval('#f-category option', (o) => o.length)) === 8);
ok('the payment select was filled', (await page.$$eval('#f-payment option', (o) => o.length)) === 4);
ok('and it offers the three company cards',
   JSON.stringify(await page.$$eval('#f-payment option', (o) => o.slice(1).map((x) => x.value)))
     === JSON.stringify(['PowerPass Card', 'Yarvo Pools Card', 'Yarvo Landscaping Card']));
ok('both capture inputs exist', (await page.$$('input[type=file]')).length === 2);
ok('the camera input asks for the camera',
   await page.$eval('#camera', (el) => el.getAttribute('capture') === 'environment'));
ok('the file input does not, so the picker is still offered',
   await page.$eval('#file', (el) => !el.hasAttribute('capture')));
ok('the brand font actually loaded, not a fallback',
   await page.evaluate(() => document.fonts.check("400 34px 'GFS Didot'")));

/* ------------------------------------------------ feed it a receipt */
const madeFile = await page.evaluate(async () => {
  const c = document.createElement('canvas');
  c.width = 760; c.height = 1180;
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, 760, 1180);
  x.fillStyle = '#000'; x.font = '30px monospace';
  // Item lines the way Bunnings prints them: the product code, then the quantity and amounts under it.
  const lines = ['BUNNINGS WAREHOUSE', 'UNDERWOOD QLD', 'ABN 26 008 672 179', '',
                 'TAX INVOICE', 'Docket 4471-0088', '19/08/2026  14:32', '',
                 '9312261107567 FENCE BRACKET', '12 @ $8.00          $96.00',
                 '4892210181954 SCREWS 8G 50MM', '1 @ $88.20          $88.20', '',
                 'SUBTOTAL            184.20', 'TOTAL              $184.20',
                 'EFTPOS              184.20', '', 'GST INCLUDED         16.75'];
  lines.forEach((l, i) => x.fillText(l, 40, 80 + i * 58));
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
  const dt = new DataTransfer();
  dt.items.add(new File([blob], 'receipt.jpg', { type: 'image/jpeg' }));
  const input = document.getElementById('file');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return { bytes: blob.size };
});
ok('a receipt image was handed to the page', madeFile.bytes > 1000, `${madeFile.bytes} bytes`);

// The reader runs in the browser: the engine downloads on a cold cache, then recognises.
await page.waitForFunction(() => !document.getElementById('stage-review').hidden, { timeout: 180000 })
  .catch(() => {});
ok('the page reaches the review form after reading', await page.$eval('#stage-review', (el) => !el.hidden));

const filled = await page.evaluate(() => ({
  supplier: document.getElementById('f-supplier').value,
  total: document.getElementById('f-total').value,
  gst: document.getElementById('f-gst').value,
  abn: document.getElementById('f-abn').value,
  date: document.getElementById('f-date').value,
  time: document.getElementById('f-time').value,
  note: document.getElementById('read-msg').textContent,
  unsure: [...document.querySelectorAll('.field.unsure')].map((e) => e.id),
  store: document.getElementById('f-store')?.value,
  codes: [...document.querySelectorAll('#items-list li')].map((li) => li.dataset.code),
}));
console.log(`  read locally: total ${filled.total} gst ${filled.gst} abn "${filled.abn}" date ${filled.date} supplier "${filled.supplier}"`);
console.log(`  items read: ${filled.codes.length}, codes ${filled.codes.join(' ')}, store "${filled.store}"`);
ok('the store was read off the image', filled.store === 'UNDERWOOD QLD', filled.store);
ok('the product codes were read off the image and listed',
   JSON.stringify(filled.codes) === JSON.stringify(['9312261107567', '4892210181954']), filled.codes.join(' '));

// The touch-up runs on the phone and the treated image is what gets sent, as asked.
const touched = await page.evaluate(() => {
  const src = document.getElementById('review-preview').src;
  return { isData: src.startsWith('data:image/jpeg'), length: src.length };
});
const enhanceRan = await page.evaluate(async () => {
  const { enhance, looksReadable } = await import('./enhance.js');
  const c = document.createElement('canvas');
  c.width = 200; c.height = 120;
  const x = c.getContext('2d', { willReadFrequently: true });
  // A shadow across the page, which is the case the touch-up exists for.
  for (let px = 0; px < 200; px++) {
    for (let py = 0; py < 120; py++) {
      const paper = 250 - (px / 200) * 170;
      const ink = py % 12 >= 4 && py % 12 <= 6;
      x.fillStyle = `rgb(${[ink ? paper * 0.55 : paper].map(Math.round).join(',').repeat(1)},${Math.round(ink ? paper * 0.55 : paper)},${Math.round(ink ? paper * 0.55 : paper)})`;
      x.fillRect(px, py, 1, 1);
    }
  }
  const r = enhance(x.getImageData(0, 0, 200, 120));
  const at = (px, py) => r.data[(py * 200 + px) * 4];
  return { changed: r.changed, readable: looksReadable(r),
           evenedOut: Math.abs(at(20, 0) - at(180, 0)) < 40 };
});
console.log(`  enhanced: ${enhanceRan.changed && enhanceRan.readable ? 'yes' : 'no'}`);
ok('the touch-up runs in the browser', enhanceRan.changed && enhanceRan.readable);
ok('and flattens a shadow across the page', enhanceRan.evenedOut);
ok('the image on the review screen is the one that will be sent', touched.isData, String(touched.length));

ok('the total was read off the image', filled.total === '184.20', filled.total);
ok('the GST was read too', filled.gst === '16.75', filled.gst);
ok('the receipt time was read off the image', filled.time === '14:32', filled.time);
ok('the ABN was read and passed its checksum',
   filled.abn.replace(/\s/g, '') === '26008672179', filled.abn);
ok('the date is marked for confirmation, because nothing on a receipt can check it',
   filled.unsure.includes('f-date'), filled.unsure.join(',') || 'nothing marked');
ok('and the note says why', /nothing on a receipt checks its date/i.test(filled.note),
   filled.note.slice(0, 140));

// The point of the rebuild: no key, no cost, nothing leaving the device.
const offsite = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith('data:') && !u.startsWith('blob:'));
ok('nothing was requested from outside this origin', offsite.length === 0, offsite.join(' '));
ok('no reader endpoint was called at all',
   !requests.some((u) => /\/api\/extract|anthropic|openai|googleapis|tessdata/.test(u)));
ok('the OCR engine was served from this site', requests.some((u) => u.includes('/assets/ocr/')));

/* ------------------------------------------------ validation */
await page.click('#send');
await new Promise((r) => setTimeout(r, 300));
ok('sending without a name is refused', (await page.$eval('#form-msg', (el) => el.textContent)).length > 0);
ok('and the missing field is marked', await page.$eval('#f-by', (el) => el.classList.contains('bad')));

/* ------------------------------------------------ fill the rest in and send */
await page.$eval('#f-date', (el) => { el.value = '2026-08-19'; });
await page.type('#f-by', 'Sam Crew');
// A docket with item lines is categorised item by item, and its own Category picker steps aside.
ok('the docket Category is hidden, because the docket has item lines', await page.$eval('#category-row', (el) => el.hidden));
await page.select('#items-list li:nth-child(1) select', 'Materials');
const picked = await page.$$eval('#items-list select', (s) => s.map((x) => x.value));
ok('the first category picked fills every item still blank', JSON.stringify(picked) === JSON.stringify(['Materials', 'Materials']), picked.join(','));
await page.select('#items-list li:nth-child(2) select', 'Tools');
await page.select('#f-payment', 'PowerPass Card');
ok('Sent by stays hidden until the tick', await page.$eval('#sent-by-row', (el) => el.hidden));
await page.click('#f-other-sender');
ok('the tick opens Sent by and moves the name across to it',
   await page.evaluate(() => !document.getElementById('sent-by-row').hidden
     && document.getElementById('f-sent-by').value === 'Sam Crew' && document.getElementById('f-by').value === ''));
await page.type('#f-by', 'Alex Crew');
await page.type('#f-job', 'Burleigh Heads');

await page.click('#send');
await page.waitForFunction(() => !document.getElementById('stage-sent').hidden, { timeout: 20000 })
  .catch(() => {});
ok('a complete receipt sends', await page.$eval('#stage-sent', (el) => !el.hidden), await page.$eval('#form-msg', (el) => el.textContent));
ok('the code link was kept: stored, and still in the address for Add to Home Screen',
   await page.evaluate((k) => JSON.parse(localStorage.getItem('yarvo.receipt.key')) === k && location.hash.includes(`k=${k}`), gh.token));
ok('and the code box steps aside once the phone has a code', await page.$eval('#key-setup', (el) => !el.open));
const filedPaths = [...gh.files().keys()];
const filedDir = filedPaths.find((p) => /^captures\/[^/]+\/R-260819-\d{4}[^/]* [^/]+\/details\.json$/.test(p));
ok(`it landed in the repo in one commit, under its vendor: ${filedDir ?? 'nowhere'}`,
   Boolean(filedDir) && gh.commitCount() === 1 && filedPaths.includes(filedDir.replace('details.json', 'colour.jpg'))
   && filedPaths.includes(filedDir.replace('details.json', 'bw.jpg')) && filedPaths.includes('index.json'), filedPaths.join(' | '));
ok('the Sent screen says where it was filed',
   (await page.$eval('#sent-title', (el) => el.textContent)) === 'Receipt filed'
   && /^Filed under .+ in the receipts record\.$/.test(await page.$eval('#sent-lede', (el) => el.textContent)),
   await page.$eval('#sent-lede', (el) => el.textContent));
ok('the confirmation lists what was sent',
   (await page.$$eval('#sent-detail dt', (d) => d.length)) >= 6);
const shown = await page.$$eval('#sent-detail dd', (d) => d.map((x) => x.textContent));
ok('and names who purchased it and who sent it, since someone else sent it',
   shown.includes('Alex Crew') && shown.includes('Sam Crew'), shown.join(' | '));
ok('and the confirmation shows the docket as Mixed', shown.includes('Mixed'), shown.join(' | '));
const refShown = shown.find((s) => /^R-260819-\d{4}(-\d+)?$/.test(s));
ok(`and the confirmation shows the internal reference ${refShown ?? ''}`, Boolean(refShown), shown.join(' | '));
ok('nothing was left pending, because the send succeeded',
   await page.evaluate(() => localStorage.getItem('yarvo.receipt.pending') === null));
ok('the name was remembered for next time',
   await page.evaluate(() => JSON.parse(localStorage.getItem('yarvo.receipt.person')) === 'Sam Crew'));

await page.screenshot({ path: `${SHOT}/live-sent.png`, fullPage: true });

/* ------------------------------------------------ send another */
await page.click('#again');
await new Promise((r) => setTimeout(r, 400));
ok('Send another returns to the capture stage', await page.$eval('#stage-capture', (el) => !el.hidden));
ok('and the name is already filled in', await page.$eval('#f-by', (el) => el.value) === 'Sam Crew');
ok('and the job list carries the last job',
   (await page.$$eval('#jobs option', (o) => o.map((x) => x.value))).includes('Burleigh Heads'));
ok('and the item list from the last receipt is cleared',
   (await page.$$('#items-list li')).length === 0 && await page.$eval('#items', (el) => el.hidden));

/* ------------------------------------------------ no signal: the queue
   Two dockets sent with GitHub unreachable. Before 2026-11-28 the second overwrote the first. Both must wait,
   survive the app being closed and opened, and both file once there is signal. Each docket carries a masked
   card number, so the card learned on the first is picked on the second. */
async function feed(target, reference) {
  await target.evaluate(async (ref) => {
    const c = document.createElement('canvas');
    c.width = 760; c.height = 1240;
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, 760, 1240);
    x.fillStyle = '#000'; x.font = '30px monospace';
    const lines = ['BUNNINGS WAREHOUSE', 'UNDERWOOD QLD', 'ABN 26 008 672 179', '',
                   'TAX INVOICE', `Docket ${ref}`, '19/08/2026  14:32', '',
                   '9312261107567 FENCE BRACKET', '12 @ $8.00          $96.00',
                   '4892210181954 SCREWS 8G 50MM', '1 @ $88.20          $88.20', '',
                   'SUBTOTAL            184.20', 'TOTAL              $184.20',
                   'EFTPOS              184.20', 'CARD XXXX XXXX 4321', '', 'GST INCLUDED         16.75'];
    lines.forEach((l, i) => x.fillText(l, 40, 80 + i * 58));
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'receipt.jpg', { type: 'image/jpeg' }));
    const input = document.getElementById('file');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, reference);
  await target.waitForFunction(() => !document.getElementById('stage-review').hidden, { timeout: 120000 }).catch(() => {});
}

async function sendOffline(reference, payment) {
  await feed(page, reference);
  const picked = await page.$eval('#f-payment', (el) => el.value);
  await page.$eval('#f-date', (el) => { el.value = '2026-08-19'; });
  await page.select('#items-list li:nth-child(1) select', 'Materials');
  if (payment) await page.select('#f-payment', payment);
  await page.click('#send');
  await page.waitForFunction(() => !document.getElementById('stage-sent').hidden, { timeout: 30000 }).catch(() => {});
  return { picked, title: await page.$eval('#sent-title', (el) => el.textContent) };
}

const commitsBefore = gh.commitCount();
noSignal = true;
const first = await sendOffline('5001-0001', 'Yarvo Pools Card');
ok('queue: with no signal the receipt is saved on the phone, not lost', first.title === 'Saved on this phone', first.title);
await page.click('#again');
const second = await sendOffline('5001-0002', '');
ok('card: the payment is picked from the card learned on the last send', second.picked === 'Yarvo Pools Card', second.picked || 'nothing picked');
const waitingNow = await page.$eval('#pending', (el) => el.textContent);
ok('queue: two receipts sent offline are both waiting', second.title === 'Saved on this phone' && /2 receipts are waiting/.test(waitingNow), waitingNow);
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForFunction(() => /waiting/.test(document.getElementById('pending').textContent), { timeout: 10000 }).catch(() => {});
const afterReload = await page.$eval('#pending', (el) => el.textContent);
ok('queue: still 2 waiting after a reload', /2 receipts are waiting/.test(afterReload) && gh.commitCount() === commitsBefore, afterReload);
noSignal = false;
await page.evaluate(() => [...document.querySelectorAll('#pending button')].find((b) => b.textContent === 'Send now')?.click());
await page.waitForFunction(() => !/waiting to send/.test(document.getElementById('pending').textContent), { timeout: 30000 }).catch(() => {});
const afterSignal = await page.$eval('#pending', (el) => el.textContent);
const filedNow = [...gh.files().keys()].filter((p) => /5001-000[12]|R-260819/.test(p) && p.endsWith('details.json'));
ok('queue: both filed when signal returns, nothing left waiting',
   gh.commitCount() === commitsBefore + 2 && !/waiting to send/.test(afterSignal) && /2 waiting receipts filed/.test(afterSignal),
   `${gh.commitCount() - commitsBefore} commits, banner "${afterSignal}"`);
const queued = [...gh.files()].filter(([p]) => p.endsWith('details.json')).map(([, b]) => JSON.parse(b)).filter((d) => /5001/.test(d.reference));
ok('queue: each filed receipt carries what the reader read, and no card digits',
   queued.length === 2 && queued.every((d) => d.read && 'payment' in d.read && 'purchasedBy' in d.read && Array.isArray(d.corrected) && !JSON.stringify(d).includes('4321')),
   JSON.stringify(queued.map((d) => ({ ref: d.reference, corrected: d.corrected }))));
void filedNow;
await page.click('#again').catch(() => {});

/* ------------------------------------------------ rejects what it should */
const rejected = await page.evaluate(async () => {
  const dt = new DataTransfer();
  dt.items.add(new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' }));
  const input = document.getElementById('file');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 800));
  return { msg: document.getElementById('capture-msg').textContent,
           stillCapture: !document.getElementById('stage-capture').hidden };
});
ok('an SVG is refused at the capture step', rejected.msg.length > 0, rejected.msg);
ok('and the page stays put rather than half advancing', rejected.stillCapture);

/* ------------------------------------------------ the live scanner */
ok('the scan card replaces the camera input where a camera exists',
   await page.evaluate(() => !document.getElementById('scan-start').hidden
                          && document.getElementById('drop').hidden));

await page.click('#scan-start');
await page.waitForFunction(() => !document.getElementById('stage-scan').hidden, { timeout: 8000 }).catch(() => {});
ok('the scan stage opens', await page.$eval('#stage-scan', (el) => !el.hidden));

await page.waitForFunction(() => document.getElementById('scan-video').videoWidth > 0, { timeout: 20000 }).catch(() => {});
const cam = await page.$eval('#scan-video', (v) => ({ w: v.videoWidth, h: v.videoHeight }));
ok('the camera stream is running in the page', cam.w > 0 && cam.h > 0, JSON.stringify(cam));

// Nobody touches the shutter here: the detector has to find the docket, decide the corners
// have stopped moving, and take the photograph by itself.
const fired = await page.waitForFunction(() => !document.getElementById('stage-adjust').hidden,
                                         { timeout: 25000 }).then(() => true).catch(() => false);
console.log(`  auto-shutter: ${fired ? 'fired' : 'did not fire'}`);
ok('the shutter fires on its own once the corners hold still', fired);
ok('and the hint said the receipt was found before it did',
   /found|steady/i.test(await page.$eval('#scan-hint', (el) => el.textContent)),
   await page.$eval('#scan-hint', (el) => el.textContent));
await page.screenshot({ path: `${SHOT}/live-adjust.png`, fullPage: true });

const cornersBefore = await page.$$eval('.handle', (hs) => hs.map((h) => [parseFloat(h.style.left), parseFloat(h.style.top)]));
// Number.isFinite, not >= 0: an unset style.left arrives here as null, and null >= 0 is
// true, so the loose test passed on a screen with no handles positioned at all.
ok('four corner handles are on the shot',
   cornersBefore.length === 4 && cornersBefore.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)),
   JSON.stringify(cornersBefore));

// Drag the top left corner well inside the paper. The crop that comes out has to be the
// shape those four corners describe, not the shape the detector found.
const frame = await page.$eval('#adjust-canvas', (el) => {
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width };
});
await page.mouse.move(frame.x + cornersBefore[0][0], frame.y + cornersBefore[0][1]);
await page.mouse.down();
await page.mouse.move(frame.x + cornersBefore[0][0] + 55, frame.y + cornersBefore[0][1] + 35, { steps: 10 });
await page.mouse.up();

const cornersAfter = await page.$$eval('.handle', (hs) => hs.map((h) => [parseFloat(h.style.left), parseFloat(h.style.top)]));
ok('a corner moves when it is dragged',
   Math.abs(cornersAfter[0][0] - cornersBefore[0][0] - 55) < 8
   && Math.abs(cornersAfter[0][1] - cornersBefore[0][1] - 35) < 8,
   `${JSON.stringify(cornersBefore[0])} to ${JSON.stringify(cornersAfter[0])}`);
ok('and the other three stay where they were',
   [1, 2, 3].every((i) => Math.abs(cornersAfter[i][0] - cornersBefore[i][0]) < 1
                       && Math.abs(cornersAfter[i][1] - cornersBefore[i][1]) < 1));

const scale = frame.width / cam.w;
const dragged = cornersAfter.map(([x, y]) => ({ x: x / scale, y: y / scale }));
const side = (a, b) => Math.hypot(dragged[b].x - dragged[a].x, dragged[b].y - dragged[a].y);
const wantRatio = ((side(0, 1) + side(3, 2)) / 2) / ((side(0, 3) + side(1, 2)) / 2);

await page.click('#adjust-use');
await page.waitForFunction(() => !document.getElementById('stage-review').hidden, { timeout: 180000 }).catch(() => {});
ok('the scan goes on to the review form', await page.$eval('#stage-review', (el) => !el.hidden));

const crop = await page.evaluate(() => new Promise((done) => {
  const img = new Image();
  img.onload = () => done({ w: img.naturalWidth, h: img.naturalHeight });
  img.onerror = () => done({ w: 0, h: 0 });
  img.src = document.getElementById('review-preview').src;
}));
console.log(`  corner drag: recut ${crop.w}x${crop.h}, wanted the shape of ${wantRatio.toFixed(3)}`);
ok('the image sent is the paper cut out and flattened, not the whole frame',
   crop.w > 0 && (crop.w !== cam.w || crop.h !== cam.h), `${crop.w}x${crop.h} against ${cam.w}x${cam.h}`);
ok('and it is cut to the corners as dragged, which is what makes the handles mean anything',
   crop.h > 0 && Math.abs(crop.w / crop.h - wantRatio) < 0.06,
   `${(crop.w / crop.h).toFixed(3)} against ${wantRatio.toFixed(3)}`);

/* The scan, filed. The shutter fired by itself and a corner was dragged 55 px across a 640 px frame, so
   the receipt carries how the scan went and the frame goes with it, for tuning the finder on. The fake
   docket has lines for print and no words, so the fields are typed in. */
await page.evaluate(() => {
  const set = (id, v) => { document.getElementById(id).value = v; };
  set('f-supplier', 'Scan Test Supply'); set('f-date', '2026-08-19'); set('f-reference', 'SCAN-1');
  set('f-total', '11.00'); set('f-gst', '1.00');
});
await page.select('#f-category', 'Materials');
await page.select('#f-payment', 'PowerPass Card');
await page.click('#send');
await page.waitForFunction(() => !document.getElementById('stage-sent').hidden, { timeout: 30000 }).catch(() => {});
const scanFiled = [...gh.files()].find(([p, b]) => p.endsWith('details.json') && JSON.parse(b).reference === 'SCAN-1');
const scanDetails = scanFiled ? JSON.parse(scanFiled[1]) : {};
const scanDir = scanFiled ? scanFiled[0].replace(/details\.json$/, '') : '';
ok('scan record: the auto scan files with the corner drag noted and its frame kept',
   scanDetails.scan?.auto === true && scanDetails.scan.moved > 0.02 && scanDetails.scan.found?.length === 4
   && scanDetails.scan.corners?.length === 4 && gh.files().has(`${scanDir}frame.jpg`) && scanDetails.photos?.frame === 'frame.jpg',
   JSON.stringify(scanDetails.scan ?? scanDetails));

/* ------------------------------------------------ two pages, the second on its side
   An A4 invoice in two photos: the top of the sheet, then the bottom photographed with the phone turned, so
   its print runs down the picture. Drawn turned clockwise, the page's quarter turn leaves it upside down
   and the half turn after it is what puts it right. The reference is typed over on the first page and has
   to survive the second being read. */
async function feedPage(lines, sideways) {
  await page.evaluate(async (list, side) => {
    const c = document.createElement('canvas');
    const W = 1100, H = 140 + list.length * 64;
    c.width = side ? H : W; c.height = side ? W : H;
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
    if (side) { x.translate(H, 0); x.rotate(Math.PI / 2); }
    x.fillStyle = '#000'; x.font = '30px Arial';
    list.forEach((l, i) => x.fillText(l, 50, 90 + i * 64));
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'page.jpg', { type: 'image/jpeg' }));
    const input = document.getElementById('file');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, lines, sideways);
  await page.waitForFunction(() => !document.getElementById('stage-review').hidden, { timeout: 120000 }).catch(() => {});
}
await page.click('#again');
await feedPage(['SEQ READYMIX PTY LTD', 'ABN 51 318 427 605', 'TAX INVOICE', 'Invoice No: 7712045',
                'Invoice Date: 12/11/2026', 'Deliver to: Lot 214 Yarrabilba QLD 4207'], false);
const onePage = await page.evaluate(() => ({ supplier: document.getElementById('f-supplier').value,
  total: document.getElementById('f-total').value, strip: document.getElementById('review-pages').hidden }));
ok('pages: the first page of an invoice reads its header and no total, with no page strip yet',
   onePage.supplier === 'SEQ READYMIX PTY LTD' && ['', '0.00'].includes(onePage.total) && onePage.strip, JSON.stringify(onePage));
await page.$eval('#f-reference', (el) => { el.value = 'KEEP-ME'; });
await page.click('#add-page');
const adding = await page.evaluate(() => ({ capture: !document.getElementById('stage-capture').hidden,
  note: document.getElementById('capture-page').textContent, back: !document.getElementById('capture-back').hidden }));
ok('pages: Add another page goes back to the capture card, which names page 2 and offers a way back',
   adding.capture && /^Page 2 of this receipt/.test(adding.note) && adding.back, JSON.stringify(adding));
await feedPage(['Concrete 25MPa delivered', 'Subtotal (ex GST)            1715.30', 'GST 10%                       171.53',
                'TOTAL (inc GST)              $1,886.83', 'Payment terms 30 days'], true);
const twoPages = await page.evaluate(() => new Promise((done) => {
  const img = new Image();
  img.onload = () => done({ w: img.naturalWidth, h: img.naturalHeight, supplier: document.getElementById('f-supplier').value,
    total: document.getElementById('f-total').value, gst: document.getElementById('f-gst').value,
    reference: document.getElementById('f-reference').value, thumbs: document.querySelectorAll('#review-pages figure').length });
  img.src = document.getElementById('review-preview').src;
}));
ok('sideways: a page photographed on its side is turned upright and read, its total joining the first page\'s header',
   twoPages.w > twoPages.h && twoPages.total === '1886.83' && twoPages.gst === '171.53' && twoPages.supplier === 'SEQ READYMIX PTY LTD',
   JSON.stringify(twoPages));
ok('pages: the reference typed over on the first page is kept, and both pages are shown',
   twoPages.reference === 'KEEP-ME' && twoPages.thumbs === 2, JSON.stringify(twoPages));
// A third page taken by mistake, then removed: the two left are read again from what they said.
await page.click('#add-page');
await feedPage(['WRONG SHOP PTY LTD', 'TOTAL $9.99'], false);
const three = await page.$$eval('#review-pages figure', (f) => f.length);
await page.click('#review-pages figure:nth-child(3) button');
const removed = await page.evaluate(() => ({ thumbs: document.querySelectorAll('#review-pages figure').length,
  total: document.getElementById('f-total').value, reference: document.getElementById('f-reference').value }));
ok('pages: a page removed takes its reading with it and keeps what was typed',
   three === 3 && removed.thumbs === 2 && removed.total === '1886.83' && removed.reference === 'KEEP-ME', JSON.stringify({ three, removed }));
await page.screenshot({ path: `${SHOT}/live-pages.png`, fullPage: true });
await page.select('#f-category', 'Materials');
await page.select('#f-payment', 'Yarvo Pools Card');
await page.click('#send');
await page.waitForFunction(() => !document.getElementById('stage-sent').hidden, { timeout: 30000 }).catch(() => {});
const twoFiled = [...gh.files()].find(([p, b]) => p.endsWith('details.json') && JSON.parse(b).reference === 'KEEP-ME');
const twoDetails = twoFiled ? JSON.parse(twoFiled[1]) : {};
const twoDir = twoFiled ? twoFiled[0].replace(/details\.json$/, '') : '';
const sentRows = await page.$$eval('#sent-detail dd', (d) => d.map((x) => x.textContent));
ok('pages: two pages file in one folder as colour.jpg and colour-2.jpg, listed in details.json, and the Sent screen says 2',
   ['colour.jpg', 'bw.jpg', 'colour-2.jpg', 'bw-2.jpg'].every((f) => gh.files().has(`${twoDir}${f}`))
   && twoDetails.pages?.length === 1 && twoDetails.total === 1886.83 && twoDetails.corrected?.includes('reference') && sentRows.includes('2'),
   JSON.stringify({ dir: twoDir, pages: twoDetails.pages, corrected: twoDetails.corrected, sentRows }));

/* ------------------------------------------------ a camera that says no */
const denied = await browser.newPage();
await denied.evaluateOnNewDocument(() => {
  navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
});
await denied.goto(BASE, { waitUntil: 'networkidle0' });
await denied.click('#scan-start');
await denied.waitForFunction(() => document.getElementById('capture-msg').textContent.length > 0,
                             { timeout: 8000 }).catch(() => {});
const refusal = await denied.evaluate(() => ({
  msg: document.getElementById('capture-msg').textContent,
  onCapture: !document.getElementById('stage-capture').hidden,
  picker: !!document.getElementById('file'),
}));
console.log(`  camera fallback: ${refusal.onCapture ? 'capture' : 'stuck on the scan stage'}`);
ok('a refused camera lands back on the capture card', refusal.onCapture);
ok('with the reason on screen rather than a dead button',
   /camera could not be opened/i.test(refusal.msg), refusal.msg);
ok('and the file picker is still there to fall back on', refusal.picker);
await denied.close();

/* ------------------------------------------------ no network at all
   A page with no request interception, which would bypass the service worker. Opened twice with the server
   up, so the worker is installed and in charge and the reader's files have passed through it, then the
   server is shut down: from there nothing can come off the network, and the app has to open and read from
   what the phone kept. */
const off = await browser.newPage();
await off.setViewport({ width: 430, height: 900, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await off.goto(`${BASE}/#k=${gh.token}`, { waitUntil: 'networkidle0' });
await off.evaluate(() => navigator.serviceWorker.ready.then(() => true));
await off.reload({ waitUntil: 'networkidle0' });
const kept = await off.waitForFunction(async () => {
  if (!navigator.serviceWorker.controller) return false;
  const names = (await (await caches.open('yarvo-receipts-v1')).keys()).map((r) => r.url);
  return names.some((u) => /tesseract-core/.test(u)) && names.some((u) => /eng\.traineddata/.test(u));
}, { timeout: 90000, polling: 1000 }).then(() => true).catch(() => false);
ok('offline: the service worker is in charge and has kept the reader', kept);
stop();
await new Promise((r) => setTimeout(r, 800));
const opened = await off.reload({ waitUntil: 'load', timeout: 20000 }).then(() => true).catch(() => false);
ok('offline: the page opens with no network', opened && await off.$eval('#stage-capture', (el) => !el.hidden).catch(() => false));
await feed(off, '6001-0001');
const offRead = await off.evaluate(() => ({ review: !document.getElementById('stage-review').hidden,
  supplier: document.getElementById('f-supplier').value, total: document.getElementById('f-total').value }));
ok('offline: a receipt is read with no network', offRead.review && offRead.supplier === 'Bunnings Warehouse' && offRead.total === '184.20',
   JSON.stringify(offRead));
await off.close();

await page.screenshot({ path: `${SHOT}/live-capture.png`, fullPage: true });

console.log(`\nerrors seen: ${errors.length}`);
for (const e of errors) console.log(`  ${e}`);
writeFileSync(`${SHOT}/browser-errors.txt`, errors.join('\n'));
console.log(bad ? `\nbrowser FAILED: ${bad} of ${n}` : `\nbrowser ok: ${n} of ${n}`);

await browser.close();
stop();
process.exit(bad ? 1 : 0);
