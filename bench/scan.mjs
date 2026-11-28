// Score the corner finder on photographs of the thirteen bench receipts.
//
//   node dev-mirror.mjs bench/scan.mjs           the table
//   node dev-mirror.mjs bench/scan.mjs --write   and write the scenes out as PNGs to look at
//
// The scene and its four true corners are built by bench/photograph.mjs from the placement,
// so the error below is measured against where the paper was put, not against what the
// finder said about it. Needs pngjs, which lives in the mirror.
import { PNG } from 'pngjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { photograph, POSES } from './photograph.mjs';
import { detectQuad, warp } from '../public/scan.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const truth = JSON.parse(readFileSync(path.join(here, 'truth.json'), 'utf8'));
const write = process.argv.includes('--write');
if (write) mkdirSync(path.join(here, 'scan'), { recursive: true });

/* A corner is right when it is within this share of the frame's long edge. At 1280 px that
   is 26 px, or about two millimetres on a docket held at arm's length: close enough that
   the crop keeps the print and loses the bench. */
const TOLERANCE = 0.02;

const save = (name, img) => {
  const png = new PNG({ width: img.width, height: img.height });
  png.data = Buffer.from(img.data);
  writeFileSync(path.join(here, 'scan', `${name}.png`), PNG.sync.write(png));
};

console.log('receipt              corner error   worst   area   coverage');
console.log('-'.repeat(66));

let found = 0, within = 0, total = 0, scored = 0;
const failures = [];

for (const id of Object.keys(truth)) {
  const file = path.join(here, `${id}.png`);
  if (!existsSync(file)) { console.error(`missing ${id}.png, run bench/generate.mjs`); continue; }
  total++;

  const shot = photograph(PNG.sync.read(readFileSync(file)), POSES[id]);
  if (write) save(id, shot);

  const got = detectQuad(shot);
  if (!got) {
    console.log(`${id.padEnd(20)} NOT FOUND`);
    failures.push(`${id}: no document found`);
    continue;
  }
  found++;

  const errors = shot.corners.map((p, i) => Math.hypot(p.x - got.corners[i].x, p.y - got.corners[i].y));
  const worst = Math.max(...errors);
  const mean = errors.reduce((a, b) => a + b, 0) / 4;
  const limit = TOLERANCE * Math.max(shot.width, shot.height);
  if (!shot.clipped) {
    scored++;
    if (worst <= limit) within++;
    else failures.push(`${id}: worst corner ${worst.toFixed(1)} px, over the ${limit.toFixed(0)} px allowed`);
  }

  console.log(`${id.padEnd(20)} ${mean.toFixed(1).padStart(8)} px ${worst.toFixed(1).padStart(7)} px`
            + `${got.area.toFixed(2).padStart(7)}${got.coverage.toFixed(2).padStart(9)}`
            + (shot.clipped ? '   source clipped, not scored' : worst <= limit ? '' : '   OVER'));

  if (write) save(`${id}-crop`, warp(shot, got.corners, 1400 * 1400));
}

console.log('-'.repeat(66));
for (const f of failures) console.log(f);

/* ---------------------------------------------------------------- real frames
   Frames an iPhone 12 sent from the scan probe on 2026-09-14: the Bunnings docket on a
   white bench, where the live lock found the paper on 1 frame of 8. Stored at the 320 px
   the detector works at, which also leaves the docket too small to read, with corners
   marked by hand on the full frames. They are scored the same way, and timed, because
   these are the frames that need the edge pass as well as the brightness one. */
const REAL = path.join(here, 'real');
const realTruth = existsSync(path.join(REAL, 'truth.json'))
  ? JSON.parse(readFileSync(path.join(REAL, 'truth.json'), 'utf8')) : {};
const realIds = Object.keys(realTruth);
const COST_LIMIT_MS = 15;
let realFound = 0, realWithin = 0;
const costs = [];

if (realIds.length) {
  console.log('\nreal frame           corner error   worst   median ms');
  console.log('-'.repeat(66));
}
for (const id of realIds) {
  const frame = PNG.sync.read(readFileSync(path.join(REAL, `${id}.png`)));
  const times = [];
  let got = null;
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    got = detectQuad(frame);
    times.push(performance.now() - t0);
  }
  const median = times.sort((a, b) => a - b)[7];
  costs.push(median);
  if (!got) { console.log(`${id.padEnd(20)} NOT FOUND ${median.toFixed(1).padStart(22)}`); continue; }
  realFound++;

  const errors = realTruth[id].corners.map((p, i) => Math.hypot(p.x - got.corners[i].x, p.y - got.corners[i].y));
  const worst = Math.max(...errors);
  const limit = TOLERANCE * Math.max(frame.width, frame.height);
  if (worst <= limit) realWithin++;
  console.log(`${id.padEnd(20)} ${(errors.reduce((a, b) => a + b, 0) / 4).toFixed(1).padStart(8)} px `
            + `${worst.toFixed(1).padStart(7)} px ${median.toFixed(1).padStart(9)}` + (worst <= limit ? '' : '   OVER'));
}

console.log(`\nfound ${found} of ${total}, within ${(TOLERANCE * 100).toFixed(0)}% of the frame on ${within} of ${scored}` + (scored < total ? `, ${total - scored} not scored` : ''));
if (realIds.length) {
  const worstCost = Math.max(...costs);
  console.log(`real: found ${realFound} of ${realIds.length}, within ${(TOLERANCE * 100).toFixed(0)}% of the frame on ${realWithin} of ${realIds.length}`);
  console.log(`cost: ${worstCost.toFixed(1)} ms on the slowest real frame at 320 px, limit ${COST_LIMIT_MS} ms ${worstCost <= COST_LIMIT_MS ? 'COST-OK' : 'COST-OVER'}`);
}
const realOk = !realIds.length || realWithin >= realIds.length - 1;
process.exit(found === total && within === scored && realOk ? 0 : 1);
