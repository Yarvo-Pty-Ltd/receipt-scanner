// A local server for testing the page on a phone or in a browser test: serves public/ the way GitHub
// Pages does, and optionally reads receipts on this laptop.
//
//   node serve.mjs [--port 8790] [--host 127.0.0.1] [--read]
//
//   --read   read on this laptop through POST /api/read with three OCR readers combined
//
// Run it through dev-mirror.mjs, which is where node_modules can live:
//   node dev-mirror.mjs serve.mjs
//
// Reading a receipt happens in the browser and filing it goes from the browser straight to GitHub, so
// nothing else is routed here.
import { createServer } from 'node:http';
import { readFile, stat, writeFile, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseReceipt } from './public/parse.js';
import { combineReadings } from './public/combine.js';
import { rowsFromBoxes } from './public/rows.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, 'public');

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};
const PORT = Number(arg('port', process.env.PORT ?? 8790));
const HOST = arg('host', '127.0.0.1');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  // WebAssembly must arrive as application/wasm or the browser refuses to stream-compile it.
  '.wasm': 'application/wasm', '.gz': 'application/gzip', '.traineddata': 'application/octet-stream',
};

/* Scratch, for testing on a phone: with --read, POST /api/read runs three OCR readers on this
   laptop and combines them with public/combine.js. The readers are not project dependencies;
   they are the ones the reader bake-off installed under %TEMP%\ocr-bakeoff. Without --read the
   route is not there, which is how the deployed site behaves, and the page reads on the phone. */
const READ = process.argv.includes('--read');
const BAKEOFF = path.join(tmpdir(), 'ocr-bakeoff');
let laptop = null;

function laptopReaders() {
  laptop ??= (async () => {
    const need = createRequire(path.join(BAKEOFF, 'package.json'));
    const load = (name) => import(pathToFileURL(need.resolve(name)).href);
    const [{ createWorker }, gutenye, ppu] = await Promise.all([load('tesseract.js'), load('@gutenye/ocr-node'), load('ppu-paddle-ocr')]);
    const paddle6 = new ppu.PaddleOcrService({ model: ppu.V6_SMALL_MODEL });
    const [tesseract, paddle4] = await Promise.all([createWorker('eng'), gutenye.default.create(), paddle6.initialize()]);
    return { tesseract, paddle4, paddle6 };
  })().catch((err) => { laptop = null; throw err; });
  return laptop;
}

/* Tesseract, PaddleOCR v4 (gutenye) and PaddleOCR v6 small (ppu-paddle-ocr) on one photo, each
   as { text, words } for parse.js. The same three the bake-off combined to 24 of 24. */
async function readOnLaptop(bytes) {
  const { tesseract, paddle4, paddle6 } = await laptopReaders();
  // gutenye reads from a path, so the photo sits in a temp file for the length of the read.
  const file = path.join(tmpdir(), `yarvo-read-${process.pid}-${Date.now()}.jpg`);
  await writeFile(file, bytes);
  try {
    return await Promise.all([
      tesseract.recognize(bytes, {}, { blocks: true, text: true }).then(({ data }) => ({
        text: data.text ?? '',
        words: (data.blocks ?? []).flatMap((b) => b.paragraphs ?? []).flatMap((p) => p.lines ?? [])
          .flatMap((l) => l.words ?? []).map((w) => ({ text: w.text, confidence: w.confidence })),
      })),
      paddle4.detect(file).then((lines) =>
        rowsFromBoxes(lines.map((l) => ({ text: l.text, confidence: l.mean * 100, points: l.box })))),
      paddle6.recognize(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)).then((r) => ({
        text: r.lines.map((line) => line.map((i) => i.text).join(' ')).join('\n'),
        words: r.lines.flat().flatMap((i) => i.text.split(/\s+/).map((t) => ({ text: t, confidence: i.confidence * 100 }))),
      })),
    ]);
  } finally {
    await unlink(file).catch(() => {});
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${HOST}:${PORT}`}`);
  const started = Date.now();

  try {
    if (READ && url.pathname === '/api/read' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const m = /^data:image\/(?:jpeg|png|webp);base64,(.+)$/.exec(JSON.parse(Buffer.concat(chunks).toString('utf8'))?.dataUrl ?? '');
      if (!m) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Send { dataUrl } holding a base64 JPEG, PNG or WebP.' }));
      }
      const readings = await readOnLaptop(Buffer.from(m[1], 'base64'));
      const fields = combineReadings(readings.map((r) => parseReceipt(r.text, r.words)), readings.map((r) => r.text));
      const ms = Date.now() - started;
      console.log(`POST /api/read -> 200 in ${ms} ms`,
                  JSON.stringify({ supplier: fields.supplier, date: fields.date, total: fields.total, gst: fields.gst, reference: fields.reference }));
      res.writeHead(200, { 'content-type': 'application/json' });
      // Tesseract's text goes back too, so a second page read on the phone is read together with this one.
      return res.end(JSON.stringify({ fields, ms, text: readings[0]?.text ?? '', words: readings[0]?.words ?? [] }));
    }

    // Scratch: a camera probe page in the mirror reports what the phone's camera offers.
    if (url.pathname === '/api/probe') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      console.log(`probe ${Buffer.concat(chunks).toString('utf8')}`);
      res.writeHead(204);
      return res.end();
    }

    // Static. Any unknown path falls back to the page rather than a 404.
    let file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname);
    // Contain the path: a request for /../../secrets must not escape public/.
    if (!file.startsWith(PUBLIC)) file = path.join(PUBLIC, 'index.html');
    const found = await stat(file).catch(() => null);
    if (!found?.isFile()) file = path.join(PUBLIC, 'index.html');

    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      // No caching: this exists to look at edits.
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch (err) {
    console.error(`${req.method} ${url.pathname} failed`, err);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'The dev server failed on that request.' }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`serving ${PUBLIC}\n  http://${HOST}:${PORT}\n  reader in the browser, no key needed`
            + `\n  read   ${READ ? 'on this laptop, POST /api/read' : 'on the phone'}`
            + '\n  file   from the browser to GitHub, with the receipts code in the page');
});
