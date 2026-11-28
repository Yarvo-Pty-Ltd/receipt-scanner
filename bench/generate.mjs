// Renders bench/receipts.html to one PNG per receipt, plus truth.json.
//
// Run rarely, when the receipt set changes. The PNGs are committed so bench.mjs needs no
// browser and the benchmark is the same every time it runs.
//
//   cd $(node dev-mirror.mjs --where) && npm install --no-save puppeteer-core
//   node bench/generate.mjs
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const EDGE = process.env.BROWSER_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8797;

// Served over http rather than opened as file://, because a file URL with a drive letter
// and spaces in it silently renders the browser's own "file not found" page instead.
const server = createServer(async (req, res) => {
  try {
    const body = await readFile(path.join(here, 'receipts.html'));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end();
  }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const browser = await puppeteer.launch({
  executablePath: EDGE, headless: 'new',
  args: ['--disable-gpu', '--no-sandbox', '--force-device-scale-factor=2'],
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 1200, deviceScaleFactor: 2 });
await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });

const receipts = await page.$$eval('.receipt', (els) =>
  els.map((el) => ({ id: el.id, truth: JSON.parse(el.dataset.truth) })));

const truth = {};
for (const { id, truth: t } of receipts) {
  const el = await page.$(`#${id}`);
  await el.screenshot({ path: path.join(here, `${id}.png`) });
  truth[id] = t;
  console.log(`rendered ${id}.png`);
}

writeFileSync(path.join(here, 'truth.json'), JSON.stringify(truth, null, 2) + '\n');
console.log(`\n${receipts.length} receipts, truth written to bench/truth.json`);

await browser.close();
server.close();
