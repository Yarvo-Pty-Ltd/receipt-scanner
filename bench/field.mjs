// The finder against the field: every camera frame the phone filed because the finder needed help
// (nothing found, the shutter pressed, a corner moved), scored against where a person put the corners.
// The frames build up in the receipts repo on their own, from 2026-11-28 on; this replays them against
// the finder as it is now, so a change can be measured on real failures instead of guessed at.
//
//   node bench/field.mjs ["G:/My Drive/Yarvo/Admin/receipt-scanner/receipts"]
//
// Python with Pillow decodes the JPEGs, as record.py's tests already need.
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectQuad } from '../public/scan.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.argv[2] ?? path.join(here, '..', 'receipts');
const WITHIN = 0.02;   // a corner within 2% of the frame's long edge counts as right

const dirs = (d) => (existsSync(d) ? readdirSync(d) : []).map((n) => path.join(d, n)).filter((p) => statSync(p).isDirectory());
const folders = dirs(path.join(root, 'captures')).flatMap((v) => (existsSync(path.join(v, 'details.json')) ? [v] : dirs(v)));

// RGBA off a JPEG, through Pillow: width and height on the first line, the pixels after.
function decode(file) {
  const run = spawnSync('python', ['-c', [
    'import sys',
    'from PIL import Image',
    'im = Image.open(sys.argv[1]).convert("RGBA")',
    'sys.stdout.buffer.write(f"{im.width} {im.height}\\n".encode() + im.tobytes())',
  ].join('\n'), file], { maxBuffer: 256 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`could not decode ${file}: ${run.stderr}`);
  const nl = run.stdout.indexOf(10);
  const [width, height] = run.stdout.subarray(0, nl).toString().split(' ').map(Number);
  return { width, height, data: run.stdout.subarray(nl + 1) };
}

let seen = 0, found = 0, right = 0;
for (const folder of folders) {
  const frameFile = path.join(folder, 'frame.jpg');
  if (!existsSync(frameFile)) continue;
  const d = JSON.parse(readFileSync(path.join(folder, 'details.json'), 'utf8'));
  const truth = d.scan?.corners;
  if (!Array.isArray(truth) || truth.length !== 4) continue;
  seen++;
  const img = decode(frameFile);
  let why = null;
  const got = detectQuad(img, { why: (r) => { why = r; } });
  const name = path.relative(path.join(root, 'captures'), folder);
  if (!got) {
    console.log(`${name.padEnd(60)} not found (${why?.why ?? 'none'}${why?.sides ? ` ${why.sides.join(' ')}` : ''})`);
    continue;
  }
  found++;
  const long = Math.max(img.width, img.height);
  const err = Math.max(...truth.map((p, i) => Math.hypot(got.corners[i].x - p.x * img.width, got.corners[i].y - p.y * img.height))) / long;
  if (err <= WITHIN) right++;
  console.log(`${name.padEnd(60)} found, worst corner ${(err * 100).toFixed(1)}% of the frame${err <= WITHIN ? '' : ' OFF'}`);
}
console.log(`\nfield: ${seen} frames, found ${found}, within ${WITHIN * 100}% on ${right}`);
