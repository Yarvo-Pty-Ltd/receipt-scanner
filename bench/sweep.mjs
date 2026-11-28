// Sweeps the detector's shadow window against the thirteen photographs, which is how the
// value in public/scan.js was chosen rather than guessed.
//
//   node dev-mirror.mjs bench/sweep.mjs
//
// The window is the width of the local average subtracted before the brightness split, as
// a fraction of the frame's long edge. Too wide and a shadow across the scene survives it;
// too narrow and it starts subtracting the paper, at which point the split has nothing
// left to find. Needs pngjs, which lives in the mirror.
import { PNG } from 'pngjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { photograph, POSES } from './photograph.mjs';
import { detectQuad } from '../public/scan.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const truth = JSON.parse(readFileSync(path.join(here, 'truth.json'), 'utf8'));

const shots = {};
for (const id of Object.keys(truth)) {
  shots[id] = photograph(PNG.sync.read(readFileSync(path.join(here, `${id}.png`))), POSES[id]);
}

console.log('window   missed   over 2%   worst      mean worst   receipts over or missed');
console.log('-'.repeat(88));

for (const window of [0, 0.9, 0.8, 0.7, 0.6, 0.55, 0.5, 0.45, 0.4, 0.35, 0.3, 0.25, 0.2]) {
  let missed = 0, over = 0, worstAll = 0, sum = 0;
  const named = [];

  for (const [id, shot] of Object.entries(shots)) {
    const got = detectQuad(shot, { shadowWindow: window });
    if (!got) { missed++; named.push(`${id}:none`); continue; }
    const worst = Math.max(...shot.corners.map((p, i) => Math.hypot(p.x - got.corners[i].x, p.y - got.corners[i].y)));
    sum += worst;
    worstAll = Math.max(worstAll, worst);
    if (worst > 0.02 * Math.max(shot.width, shot.height)) { over++; named.push(`${id}:${worst.toFixed(0)}px`); }
  }

  console.log(`${String(window).padEnd(9)}${String(missed).padStart(6)}${String(over).padStart(10)}`
            + `${worstAll.toFixed(0).padStart(8)} px${(sum / Object.keys(shots).length).toFixed(1).padStart(13)} px   ${named.join(' ')}`);
}
