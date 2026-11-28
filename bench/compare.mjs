// Build before-and-after pictures of the ink touch-up, so what the numbers claim can be
// looked at rather than taken on trust.
//
//   cd $(node dev-mirror.mjs --where)
//   npm install --no-save pngjs tesseract.js puppeteer-core
//   node bench/compare.mjs
//
// For each benchmark receipt it runs the same ladder the reader runs, saves the treatment
// that actually won, and writes a labelled side-by-side into bench/compare/.
import { PNG } from 'pngjs';
import { createWorker } from 'tesseract.js';
import puppeteer from 'puppeteer-core';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enhance, looksReadable, TREATMENTS } from '../public/enhance.js';
import { parseReceipt, parseQuality } from '../public/parse.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, 'compare');
mkdirSync(OUT, { recursive: true });

const truth = JSON.parse(readFileSync(path.join(here, 'truth.json'), 'utf8'));
const FIELDS = ['supplier', 'abn', 'date', 'total', 'gst', 'reference'];
const COMPLETE = 10;

const treat = (file, options) => {
  const png = PNG.sync.read(readFileSync(file));
  const result = enhance({ data: png.data, width: png.width, height: png.height }, options);
  if (!looksReadable(result)) return null;
  const out = new PNG({ width: result.width, height: result.height });
  out.data = Buffer.from(result.data);
  return PNG.sync.write(out);
};

const worker = await createWorker('eng');
const read = async (input) => {
  const { data } = await worker.recognize(input, {}, { blocks: true, text: true });
  const words = (data.blocks ?? []).flatMap((b) => b.paragraphs ?? [])
    .flatMap((p) => p.lines ?? []).flatMap((l) => l.words ?? [])
    .map((w) => ({ text: w.text, confidence: w.confidence }));
  return parseReceipt(data.text, words);
};

const score = (got, want) => FIELDS.filter((f) =>
  f === 'total' || f === 'gst'
    ? Math.abs(Number(got[f]) - Number(want[f])) < 0.005
    : String(got[f] ?? '').toUpperCase().replace(/[\s.,\-/]/g, '')
      === String(want[f] ?? '').toUpperCase().replace(/[\s.,\-/]/g, '')).length;

const rows = [];
for (const [id, want] of Object.entries(truth)) {
  const file = path.join(here, `${id}.png`);
  // The originals are copied in beside the treated ones so the sheet is self-contained
  // and its image paths can stay relative, which is what lets it sit behind a proxy path.
  writeFileSync(path.join(OUT, `${id}.png`), readFileSync(file));
  const before = score(await read(file), want);

  // The same ladder the page climbs: stop at the first complete reading.
  let winner = null, winnerName = 'untouched', best = -1, after = 0;
  for (const treatment of TREATMENTS) {
    const treated = treat(file, treatment);
    if (!treated) continue;
    const got = await read(treated);
    const quality = parseQuality(got);
    if (quality > best) { best = quality; winner = treated; winnerName = treatment.name; after = score(got, want); }
    if (quality >= COMPLETE) break;
  }
  if (winner) writeFileSync(path.join(OUT, `${id}-after.png`), winner);

  rows.push({ id, before, after, winnerName });
  console.log(`${id.padEnd(18)} ${before}/6 -> ${after}/6   (${winnerName})`);
}
await worker.terminate();

/* ---------------------------------------------------------------- the sheet */
const card = (r) => `
  <section class="pair" id="card-${r.id}">
    <h2>${r.id.replace(/-/g, ' ')}
      <em>${r.before}/6 &rarr; ${r.after}/6</em>
      <small>${r.winnerName}</small></h2>
    <div class="side-by-side">
      <figure><img src="${r.id}.png" alt=""><figcaption>as photographed</figcaption></figure>
      <figure><img src="${r.id}-after.png" alt=""><figcaption>after the touch-up</figcaption></figure>
    </div>
  </section>`;

const html = `<!doctype html><meta charset="utf-8"><title>Touch-up, before and after</title>
<style>
  body{margin:0;background:#E1D2BF;font-family:'Poppins',Arial,sans-serif;color:#463C32}
  .wrap{max-width:1180px;margin:0 auto;padding:26px 20px 60px}
  h1{font-family:Georgia,serif;font-weight:400;font-size:32px;margin:0 0 4px}
  .lede{font-size:13.5px;color:#6B655C;margin:0 0 26px;line-height:1.6;max-width:70ch}
  .pair{background:#FBF9F5;border:1px solid #DAD2C4;border-radius:4px;padding:18px 20px 20px;margin-bottom:20px}
  h2{font-size:12px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:#6B655C;margin:0 0 14px;display:flex;align-items:center;gap:12px}
  h2 em{font-style:normal;color:#008A8A;letter-spacing:.06em}
  h2 small{margin-left:auto;font-weight:400;letter-spacing:.04em;text-transform:none;color:#A79E90}
  .side-by-side{display:grid;grid-template-columns:1fr 1fr;gap:18px;align-items:start}
  figure{margin:0}
  img{display:block;width:100%;border:1px solid #DAD2C4;background:#fff}
  figcaption{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#6B655C;margin-top:8px}
</style>
<div class="wrap">
  <h1>The ink touch-up</h1>
  <p class="lede">Each pair is one benchmark receipt: the photograph as taken, and the version
  the reader actually used. The score is fields read correctly out of six.</p>
  ${rows.map(card).join('')}
</div>`;

writeFileSync(path.join(OUT, 'index.html'), html);

/* Screenshot each pair on its own, so a single comparison can be looked at properly. */
const server = createServer((req, res) => {
  const rel = decodeURIComponent(req.url).replace(/^\//, '') || 'compare/index.html';
  try {
    const body = readFileSync(path.join(here, rel));
    res.writeHead(200, { 'content-type': rel.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(8796, '127.0.0.1', r));

const browser = await puppeteer.launch({
  executablePath: process.env.BROWSER_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: 'new', args: ['--no-sandbox', '--disable-gpu'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1180, height: 1400, deviceScaleFactor: 2 });
await page.goto('http://127.0.0.1:8796/compare/index.html', { waitUntil: 'networkidle0' });

for (const r of rows) {
  const el = await page.$(`#card-${r.id}`);
  await el.screenshot({ path: path.join(OUT, `${r.id}-compare.png`) });
}
await page.screenshot({ path: path.join(OUT, 'all.png'), fullPage: true });

console.log(`\n${rows.length} comparisons written to bench/compare/`);
await browser.close();
server.close();
