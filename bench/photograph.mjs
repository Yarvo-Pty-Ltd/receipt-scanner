// Turn a rendered receipt into a photograph of one.
//
// The thirteen bench images are dockets filling their own canvas, which is not what a
// phone sees. This puts one on a bench, at an angle, under a light, and hands back the
// scene together with the four corners it placed the paper on. Those corners are the
// declared truth the corner finder is scored against: they come from the placement, never
// from the finder's own answer.
//
// Two callers, one scene: bench/scan.mjs measures the corners, bench.mjs --scan reads the
// fields off the crop. Both see the same photograph, so a corner error and a missed field
// can be traced to each other.
//
// Two of the thirteen, skewed-shot and crumpled, are already photographs: receipts.html
// turns them in CSS, so their PNG carries the flat grey of that page around the paper. For
// those the paper inside the source is located first and the truth is that quad carried
// through the placement, not the canvas corners. Crumpled goes further: its transform runs
// the sheet off its own screenshot, so two of its corners are not in the source at all.
// That is reported as `clipped` rather than declared as a truth, because no corner finder
// can be scored against a corner nobody photographed.
//
// Locating the paper uses the same detector this benchmark scores, on the easiest input it
// will ever see (a noiseless screenshot on an exactly uniform ground), so paperQuad()
// checks its own answer by counting how much of that ground survives inside the crop and
// refuses to declare a truth it cannot stand behind. The score that does not depend on
// this at all is bench.mjs --scan, which reads fields off the crop.
//
// Known limit: the paper's edge is hard here where a lens would soften it, and there is no
// drop shadow under the sheet. Both make the paper slightly easier to find than reality.
// The poses, the lighting and the bench are the parts that carry the difficulty.

import { detectQuad } from '../public/scan.js';

/* The frame the phone hands the reader. A current phone hands over more than this (an
   iPhone 12 gives the page 3024x4032), so at 2000 px the bench errs on the hard side. Any
   smaller would be measuring a photograph nobody takes: at 1280 px the condensed docket
   lost its totals to resolution alone. */
const W = 2000, H = 1500;

/* The page colour receipts.html renders on, #7a7a7a. A source whose corners are this
   exact grey has ground around its paper; anything else is paper to the edge. Testing for
   the known colour rather than for "dark" matters, because the faded, severely faded and
   dusk dockets all print on paper darker than a threshold would allow. */
const GROUND = 122;
const GROUND_TOLERANCE = 6;

/* How much of a source has to be that grey before the sheet inside it counts as turned.
   Measured across the thirteen: the two that receipts.html transforms show 8.9% and 18.7%,
   every flat one is under 0.3%, and the shadowed docket reaches 3.0% only because its
   shadow gradient passes through the same grey on its way to black. */
const GROUND_SHARE = 0.05;

/* One pose per bench receipt, by name, so the same receipt gets the same photograph on
   every run and a score is comparable across runs. `fill` is how much of the frame the
   paper takes, `top`/`bottom` and `left`/`right` narrow one edge against the other, which
   is what a camera held off square does, and `turn` is degrees of rotation. */
export const POSES = {
  'plain-docket':   { fill: 0.72, top: 1,    bottom: 1,    left: 1,    right: 1,    turn: 2 },
  'faded-thermal':  { fill: 0.68, top: 0.86, bottom: 1,    left: 1,    right: 1,    turn: -4 },
  'condensed-font': { fill: 0.70, top: 1,    bottom: 1,    left: 0.9,  right: 1,    turn: 6 },
  'skewed-shot':    { fill: 0.66, top: 0.8,  bottom: 1,    left: 1,    right: 0.92, turn: -9 },
  'dot-matrix':     { fill: 0.74, top: 1,    bottom: 0.88, left: 1,    right: 1,    turn: 3 },
  'long-docket':    { fill: 0.78, top: 0.92, bottom: 1,    left: 1,    right: 1,    turn: -2 },
  'trade-invoice':  { fill: 0.80, top: 1,    bottom: 1,    left: 1,    right: 0.9,  turn: 1 },
  /* The shadow in this one is painted across the docket in receipts.html, so the bench
     under it has to fall into the same shadow or the fixture is asking the finder to spot
     a step in brightness that no real photograph would have. The stops follow the CSS
     gradient, read in the paper's own coordinates. */
  'shadow-cast':    { fill: 0.70, top: 0.9,  bottom: 1,    left: 1,    right: 1,    turn: 8,
                      shade: (u, v) => {
                        const t = 0.85 * u + 0.15 * (1 - v);
                        return t < 0.38 ? 0.98 - 0.04 * (t / 0.38)
                             : t < 0.62 ? 0.94 - 0.49 * ((t - 0.38) / 0.24)
                             : 0.45 - 0.11 * ((t - 0.62) / 0.38);
                      } },
  'glare-blowout':  { fill: 0.68, top: 1,    bottom: 1,    left: 0.88, right: 1,    turn: -6 },
  'severe-fade':    { fill: 0.64, top: 0.85, bottom: 1,    left: 1,    right: 1,    turn: 12 },
  'low-light':      { fill: 0.72, top: 1,    bottom: 0.9,  left: 1,    right: 1,    turn: -3 },
  'soft-focus':     { fill: 0.70, top: 0.9,  bottom: 1,    left: 0.95, right: 1,    turn: 5 },
  'crumpled':       { fill: 0.66, top: 1,    bottom: 1,    left: 1,    right: 0.88, turn: -12 },
  'a4-portrait':    { fill: 0.88, top: 0.94, bottom: 1,    left: 1,    right: 1,    turn: 2 },
  'a4-landscape':   { fill: 0.86, top: 1,    bottom: 1,    left: 0.94, right: 1,    turn: -3 },
};

/**
 * @param {{data: Uint8Array|Buffer, width: number, height: number}} receipt RGBA
 * @param {object} pose one of POSES
 * @returns {{data: Uint8ClampedArray, width: number, height: number, corners: {x,y}[]}}
 */
export function photograph(receipt, pose) {
  const corners = place(receipt.width, receipt.height, pose);
  const forward = squareToQuad(corners);
  const inv = invert(forward);
  const bench = benchLevel(receipt);
  const data = new Uint8ClampedArray(W * H * 4);

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const at = (y * W + x) * 4;
      const denom = inv[6] * x + inv[7] * y + inv[8];
      const u = (inv[0] * x + inv[1] * y + inv[2]) / denom;
      const v = (inv[3] * x + inv[4] * y + inv[5]) / denom;
      const lit = light(x, y);

      if (u >= 0 && u < 1 && v >= 0 && v < 1) {
        sample(receipt, u * (receipt.width - 1), v * (receipt.height - 1), data, at, lit);
      } else {
        const grain = 10 * Math.sin(x * 0.08 + Math.sin(y * 0.021) * 3) + (((x * 13 + y * 7) % 9) - 4);
        // The paper's own coordinates run on past its edges, which is what lets a shadow
        // painted across the docket be continued across the bench it is lying on.
        const shade = pose.shade ? pose.shade(clamp01(u), clamp01(v)) : 1;
        const v8 = (bench + grain) * lit * shade;
        data[at] = v8 * 1.06; data[at + 1] = v8 * 0.94; data[at + 2] = v8 * 0.78;   // timber
        data[at + 3] = 255;
      }
    }
  }
  const paper = paperQuad(receipt);
  return { data, width: W, height: H, corners: through(forward, paper.quad), clipped: paper.clipped };
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/* Where the paper sits inside the source image, in unit coordinates. The whole canvas for
   a docket rendered flat; the turned sheet inside it for the two that receipts.html has
   already photographed. */
function paperQuad(receipt) {
  const whole = { quad: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], clipped: false };
  const isGround = (x, y) => {
    const i = (y * receipt.width + x) * 4;
    return [0, 1, 2].every((c) => Math.abs(receipt.data[i + c] - GROUND) <= GROUND_TOLERANCE);
  };
  let ground = 0, looked = 0;
  for (let y = 0; y < receipt.height; y += 2) {
    for (let x = 0; x < receipt.width; x += 2) { looked++; if (isGround(x, y)) ground++; }
  }
  if (ground / looked < GROUND_SHARE) return whole;

  const found = detectQuad(receipt);
  if (!found) throw new Error('photograph: the paper inside a pre-photographed source could not be located');

  // Check the answer before it becomes a truth: inside the quad, almost nothing may still
  // be the page's grey ground.
  let onGround = 0, inside = 0;
  for (let y = 0; y < receipt.height; y += 3) {
    for (let x = 0; x < receipt.width; x += 3) {
      if (!within(found.corners, x, y)) continue;
      inside++;
      if (isGround(x, y)) onGround++;
    }
  }
  if (onGround / inside > 0.06) {
    throw new Error(`photograph: the located paper is ${(100 * onGround / inside).toFixed(1)}% page ground, so it is not the paper`);
  }
  // A turned sheet touches every edge of its own screenshot at one corner, so a corner on
  // the border proves nothing. A run of paper along a border does: that is the sheet
  // carrying on past the edge of the picture, and its real corner was never photographed.
  const along = (points) => points.filter(([x, y]) => !isGround(x, y)).length / points.length;
  const cols = [...Array(receipt.width).keys()];
  const rows = [...Array(receipt.height).keys()];
  const clipped = [
    along(cols.map((x) => [x, 0])), along(cols.map((x) => [x, receipt.height - 1])),
    along(rows.map((y) => [0, y])), along(rows.map((y) => [receipt.width - 1, y])),
  ].some((share) => share > 0.15);
  return { quad: found.corners.map((p) => ({ x: p.x / receipt.width, y: p.y / receipt.height })), clipped };
}

function within(quad, x, y) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i], b = quad[(i + 1) % 4];
    const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
    if (c === 0) continue;
    const s = Math.sign(c);
    if (sign === 0) sign = s; else if (s !== sign) return false;
  }
  return true;
}

/* Carry a quad given in the source's unit coordinates out into the scene. */
const through = (m, quad) => quad.map(({ x, y }) => {
  const w = m[6] * x + m[7] * y + m[8];
  return { x: (m[0] * x + m[1] * y + m[2]) / w, y: (m[3] * x + m[4] * y + m[5]) / w };
});

/* The bench is darker than the paper on it, in the same light. Taking it as a fraction of
   the receipt's own paper level rather than a fixed number is what keeps the low-light
   docket a genuinely low-light photograph instead of a dim receipt on a bright bench. */
function benchLevel(receipt) {
  const hist = new Uint32Array(256);
  const d = receipt.data;
  for (let i = 0; i < d.length; i += 4) hist[Math.round((d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000)]++;
  const want = (d.length / 4) * 0.9;
  let seen = 0, paper = 255;
  for (let v = 0; v < 256; v++) { seen += hist[v]; if (seen >= want) { paper = v; break; } }
  return Math.max(22, Math.min(112, paper * 0.34));
}

/* A soft light off to one side, the way a shed light or a window falls. Mild on purpose:
   the receipts already carry their own shadow, glare and dusk. */
const light = (x, y) => 0.86 + 0.26 * (1 - Math.hypot(x / W - 0.35, y / H - 0.3) / 1.2);

/* Where the sheet lands. A rectangle of the receipt's own proportions, narrowed on one
   edge for perspective, turned, and centred. */
function place(rw, rh, pose) {
  const fit = Math.min((W * pose.fill) / rw, (H * pose.fill) / rh);
  const w = (rw * fit) / 2, h = (rh * fit) / 2;
  const turn = (pose.turn * Math.PI) / 180;
  return [{ x: -w, y: -h }, { x: w, y: -h }, { x: w, y: h }, { x: -w, y: h }]
    .map((p) => ({ x: p.x * (p.y < 0 ? pose.top : pose.bottom), y: p.y }))
    .map((p) => ({ x: p.x, y: p.y * (p.x < 0 ? pose.left : pose.right) }))
    .map((p) => ({
      x: W / 2 + p.x * Math.cos(turn) - p.y * Math.sin(turn),
      y: H / 2 + p.x * Math.sin(turn) + p.y * Math.cos(turn),
    }));
}

/* Unit square to quadrilateral as a 3x3, row major. Written out as a matrix here rather
   than in the closed form public/scan.js uses, so the fixture and the code under test are
   not two copies of one arithmetic mistake. */
function squareToQuad(q) {
  const [p0, p1, p2, p3] = q;
  const sx = p0.x - p1.x + p2.x - p3.x, sy = p0.y - p1.y + p2.y - p3.y;
  if (Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9) {
    return [p1.x - p0.x, p3.x - p0.x, p0.x, p1.y - p0.y, p3.y - p0.y, p0.y, 0, 0, 1];
  }
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dy1 = p1.y - p2.y, dy2 = p3.y - p2.y;
  const den = dx1 * dy2 - dy1 * dx2;
  const g = (sx * dy2 - dx2 * sy) / den;
  const h = (dx1 * sy - sx * dy1) / den;
  return [p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x,
          p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y,
          g, h, 1];
}

function invert(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, (c * h - b * i) / det, (b * f - c * e) / det,
          B / det, (a * i - c * g) / det, (c * d - a * f) / det,
          C / det, (b * g - a * h) / det, (a * e - b * d) / det];
}

function sample(src, x, y, out, at, lit) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, src.width - 1), y1 = Math.min(y0 + 1, src.height - 1);
  const tx = x - x0, ty = y - y0;
  const i00 = (y0 * src.width + x0) * 4, i10 = (y0 * src.width + x1) * 4;
  const i01 = (y1 * src.width + x0) * 4, i11 = (y1 * src.width + x1) * 4;
  for (let c = 0; c < 3; c++) {
    const top = src.data[i00 + c] + (src.data[i10 + c] - src.data[i00 + c]) * tx;
    const bot = src.data[i01 + c] + (src.data[i11 + c] - src.data[i01 + c]) * tx;
    out[at + c] = (top + (bot - top) * ty) * lit;
  }
  out[at + 3] = 255;
}
