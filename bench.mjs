// Scores the reader against bench/, field by field, against a truth declared in the
// receipt markup rather than inferred from the reader's own output.
//
//   node dev-mirror.mjs bench.mjs                     score and print the table
//   node dev-mirror.mjs bench.mjs --enhance            with the ink touch-up applied first
//   node dev-mirror.mjs bench.mjs --against-baseline  compare with bench/baseline.json
//   node dev-mirror.mjs bench.mjs --write-baseline    record the current score as the baseline
//   node dev-mirror.mjs bench.mjs --scan              photograph each receipt on a bench,
//                                                     find its corners, read the crop
//   node dev-mirror.mjs bench.mjs --scan --against-flat   and against the same photographs
//                                                     read whole, which is what the crop is worth
//
// Needs tesseract.js, which lives in the mirror. The images are committed, so the same
// run gives the same answer on any machine.
import { createWorker } from 'tesseract.js';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReceipt, parseQuality, QUALITY_ENOUGH } from './public/parse.js';
import { enhance, looksReadable, TREATMENTS } from './public/enhance.js';
import { detectQuad, warp } from './public/scan.js';
import { photograph, POSES } from './bench/photograph.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.join(here, 'bench');
const truth = JSON.parse(readFileSync(path.join(BENCH, 'truth.json'), 'utf8'));

const FIELDS = ['supplier', 'abn', 'date', 'total', 'gst', 'reference'];

/* A field is right when it matches the truth. Money to the cent, text ignoring case and
   spacing, because "BUNNINGS WAREHOUSE" and "Bunnings Warehouse" are the same answer. */
function correct(field, got, want) {
  if (field === 'total' || field === 'gst') return Math.abs(Number(got) - Number(want)) < 0.005;
  const norm = (v) => String(v ?? '').toUpperCase().replace(/[\s.,\-/]/g, '');
  return norm(got) === norm(want) && norm(want) !== '';
}

/* --scan photographs each receipt lying on a bench before reading it, which is what the
   page now does with a live camera in front of it. It carries the ink touch-up with it,
   because the question it answers is what finding the corners is worth, not what the
   touch-up is worth: --against-flat reads the same photographs whole. */
const useScan = process.argv.includes('--scan');
const againstFlat = process.argv.includes('--against-flat');
const useEnhance = process.argv.includes('--enhance') || useScan;

/* The most pixels the page hands the reader, from public/app.js. */
const MAX_PIXELS = 2000 * 2000;

/* The enhancement is a pure function over RGBA, so the benchmark runs the same code the
   browser does. Node has no canvas, so pngjs decodes and re-encodes around it. */
let PNG = null;
if (useEnhance) ({ PNG } = await import('pngjs'));

const decode = (file) => {
  const png = PNG.sync.read(readFileSync(file));
  return { data: png.data, width: png.width, height: png.height };
};

const encode = (image) => {
  const out = new PNG({ width: image.width, height: image.height });
  out.data = Buffer.from(image.data);
  return PNG.sync.write(out);
};

function touchUp(image, options) {
  const result = enhance(image, options);
  if (!looksReadable(result)) return null;
  return encode(result);
}

const COMPLETE = 10;

const wordsOf = (data) => (data.blocks ?? [])
  .flatMap((b) => b.paragraphs ?? [])
  .flatMap((p) => p.lines ?? [])
  .flatMap((l) => l.words ?? [])
  .map((w) => ({ text: w.text, confidence: w.confidence, bbox: w.bbox }));

async function readOnce(input) {
  const { data } = await worker.recognize(input, {}, { blocks: true, text: true });
  return parseReceipt(data.text, wordsOf(data));
}

/* Read the touched-up image, and fall back to the untouched one when the treatment did
   not produce a reading that stands up. The same two-pass rule the page uses. */
async function readBest(input) {
  if (!useEnhance) return { got: await readOnce(input.encoded), note: '' };

  let best = null, bestScore = -1, bestNote = '';
  for (const treatment of TREATMENTS) {
    const treated = touchUp(input.image, treatment);
    if (!treated) continue;
    const got = await readOnce(treated);
    const score = parseQuality(got);
    if (score > bestScore) { best = got; bestScore = score; bestNote = `${treatment.name} (${score}/10)`; }
    if (score >= COMPLETE) return { got, note: bestNote };
  }

  // Nothing came back complete, so the untouched photograph gets its turn.
  const original = await readOnce(input.encoded);
  const score = parseQuality(original);
  return score > bestScore
    ? { got: original, note: `untouched (${score}/10 beat ${bestScore})` }
    : { got: best ?? original, note: bestNote || `untouched (${score}/10)` };
}

/* What the reader is handed: the rendered receipt as it sits on disk, a photograph of it
   lying on a bench, or the corners of that photograph found and the paper cut out square. */
function inputFor(id, mode) {
  const file = path.join(BENCH, `${id}.png`);
  if (mode === 'file') {
    return useEnhance ? { image: decode(file), encoded: readFileSync(file) }
                      : { image: null, encoded: file };
  }

  const shot = photograph(decode(file), POSES[id]);
  if (mode === 'photo') return { image: shot, encoded: encode(shot), note: 'photographed' };

  const found = detectQuad(shot);
  if (!found) return { image: shot, encoded: encode(shot), note: 'NO CORNERS FOUND' };
  const cut = warp(shot, found.corners, MAX_PIXELS);
  return { image: cut, encoded: encode(cut), note: `cut to ${cut.width}x${cut.height}` };
}

async function scoreAll(mode) {
  const results = {};
  let totalFields = 0, totalCorrect = 0;

  for (const [id, want] of Object.entries(truth)) {
    if (!existsSync(path.join(BENCH, `${id}.png`))) {
      console.error(`missing ${id}.png — run bench/generate.mjs`);
      continue;
    }
    const started = Date.now();
    const input = inputFor(id, mode);
    const { got, note } = await readBest(input);

    const scored = {};
    for (const f of FIELDS) {
      scored[f] = correct(f, got[f], want[f]);
      totalFields++;
      if (scored[f]) totalCorrect++;
    }
    results[id] = { scored, got, ms: Date.now() - started, note: [input.note, note].filter(Boolean).join(', ') };
  }
  return { results, totalFields, totalCorrect };
}

const worker = await createWorker('eng');
// The comparison runs first so the table printed below is the scanned one.
const flat = useScan && againstFlat ? await scoreAll('photo') : null;
const { results, totalFields, totalCorrect } = await scoreAll(useScan ? 'scan' : 'file');
await worker.terminate();

/* ---------------------------------------------------------------- the table */
const mark = (b) => (b ? 'ok  ' : 'MISS');
console.log('receipt            ' + FIELDS.map((f) => f.padEnd(10)).join('') + ' score   ms');
console.log('-'.repeat(96));
for (const [id, r] of Object.entries(results)) {
  const hits = FIELDS.filter((f) => r.scored[f]).length;
  console.log(
    id.padEnd(19) +
    FIELDS.map((f) => (r.scored[f] ? 'ok' : 'MISS').padEnd(10)).join('') +
    `${hits}/${FIELDS.length}`.padEnd(8) + String(r.ms).padStart(5) + (r.note ? '  ' + r.note : ''));
}
console.log('-'.repeat(96));

// What each miss actually produced, so a fix has something to aim at.
for (const [id, r] of Object.entries(results)) {
  const misses = FIELDS.filter((f) => !r.scored[f]);
  if (!misses.length) continue;
  console.log(`\n${id}:`);
  for (const f of misses) {
    console.log(`  ${f.padEnd(10)} wanted ${JSON.stringify(truth[id][f])}  got ${JSON.stringify(r.got[f])}`);
  }
}

// None of the 13 prints a product code, so an item found here is some other line misread as one.
const itemsFound = Object.values(results).reduce((n, r) => n + (r.got.items?.length ?? 0), 0);
console.log(`\nitems: ${itemsFound} on ${Object.keys(results).length} receipts with no product code`);

const summary = `\nscored ${Object.keys(results).length} receipts, ${totalCorrect} of ${totalFields} fields`;

/* ---------------------------------------------------------------- baseline */
const baselinePath = path.join(BENCH, 'baseline.json');

if (process.argv.includes('--write-baseline')) {
  const perReceipt = Object.fromEntries(
    Object.entries(results).map(([id, r]) => [id, FIELDS.filter((f) => r.scored[f]).length]));
  writeFileSync(baselinePath, JSON.stringify({
    recorded: new Date().toISOString().slice(0, 10),
    receipts: Object.keys(results).length,
    correct: totalCorrect, total: totalFields, perReceipt,
  }, null, 2) + '\n');
  console.log(`${summary}\nbaseline written to bench/baseline.json`);
} else if (process.argv.includes('--against-baseline')) {
  const base = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const worse = Object.entries(results)
    .map(([id, r]) => [id, FIELDS.filter((f) => r.scored[f]).length])
    .filter(([id, hits]) => hits < (base.perReceipt[id] ?? 0))
    .map(([id, hits]) => `${id} ${base.perReceipt[id]} to ${hits}`);
  console.log(`\nregressions: ${worse.length ? worse.join(', ') : 'none'}`);
  const verdict = totalCorrect > base.correct ? 'IMPROVED'
                : totalCorrect === base.correct ? 'UNCHANGED' : 'WORSE';
  console.log(`${verdict} ${base.correct} to ${totalCorrect} of ${totalFields} fields`);
} else if (flat) {
  /* What the corner finder and the crop are worth, measured against the same photographs
     read whole. Both passes carry the ink touch-up, so this isolates the crop. */
  const hits = (r) => FIELDS.filter((f) => r.scored[f]).length;
  const worse = Object.entries(results)
    .filter(([id, r]) => hits(r) < hits(flat.results[id]))
    .map(([id, r]) => `${id} ${hits(flat.results[id])} to ${hits(r)}`);
  const verdict = totalCorrect > flat.totalCorrect ? 'SCAN IMPROVED'
                : totalCorrect === flat.totalCorrect ? 'SCAN UNCHANGED' : 'SCAN WORSE';
  console.log(summary);
  console.log(`the same photographs read whole: ${flat.totalCorrect} of ${flat.totalFields} fields`);
  console.log(`regressions: ${worse.length ? worse.join(', ') : 'none'}`);
  console.log(`${verdict} ${flat.totalCorrect} to ${totalCorrect} of ${totalFields} fields`);
} else {
  console.log(summary);
}
