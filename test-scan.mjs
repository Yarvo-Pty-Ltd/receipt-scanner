// The document finder and the crop, on their own. Both are pure functions over pixels, so
// they test without a browser, a camera or an image file: every fixture below is a scene
// built by hand, which is what makes the expected corners a declared truth rather than
// whatever the detector happened to say.
//
//   node test-scan.mjs
import assert from 'node:assert/strict';
import { detectQuad, warp, nextHold, hintFor, HINT_AFTER, framedEnough, shape, MIN_ACROSS } from './public/scan.js';

let n = 0, bad = 0;
const ok = (what, cond, detail = '') => {
  n++;
  console.log(cond ? `ok ${n} ${what}` : `NOT OK ${n} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!cond) bad++;
};

/* ---------------------------------------------------------------- fixtures */

function image(width, height, at) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = at(x, y);
      const i = (y * width + x) * 4;
      if (Array.isArray(v)) { data[i] = v[0]; data[i + 1] = v[1]; data[i + 2] = v[2]; }
      else data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

const inside = (q, x, y) => {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
    if (c === 0) continue;
    const s = Math.sign(c);
    if (sign === 0) sign = s; else if (s !== sign) return false;
  }
  return true;
};

/* A photograph of paper: a dark textured bench, a bright quadrilateral of paper on it,
   and print inside the paper. The print matters: a blank rectangle is easier to find
   than a real docket, and the blur before the split is what has to survive it. */
function scene(width, height, quad, { paper = 232, bench = 74, print = true } = {}) {
  const grain = (x, y) => ((x * 7 + y * 13) % 11) - 5;
  return image(width, height, (x, y) => {
    if (!inside(quad, x, y)) return bench + grain(x, y) * 2;
    if (print && y % 9 < 2 && x % 23 > 3) return 55;   // lines of type across the docket
    return paper + grain(x, y);
  });
}

const rect = (x, y, w, h) => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];

const rotate = (quad, deg, cx, cy) => quad.map(({ x, y }) => {
  const a = (deg * Math.PI) / 180, dx = x - cx, dy = y - cy;
  return { x: cx + dx * Math.cos(a) - dy * Math.sin(a), y: cy + dx * Math.sin(a) + dy * Math.cos(a) };
});

const error = (got, want) => Math.max(...want.map((p, i) => Math.hypot(got[i].x - p.x, got[i].y - p.y)));

/* At exactly 45 degrees a rectangle has two corners equally entitled to be called the top
   left, so which one the ordering starts from is a coin toss and only the cycle is
   meaningful. Every other fixture is compared corner for corner. */
const cyclicError = (got, want) =>
  Math.min(...[0, 1, 2, 3].map((k) => error([0, 1, 2, 3].map((i) => got[(i + k) % 4]), want)));

/* ---------------------------------------------------------------- degenerate input
   All of these arrive from a real camera: a lens cap, a phone pointed at a wall, a frame
   grabbed before the stream was ready. None may throw and none may invent a document,
   because a wrong quad crops the receipt in half. */
ok('null is handled', detectQuad(null) === null);
ok('undefined is handled', detectQuad(undefined) === null);
ok('an empty object is handled', detectQuad({}) === null);
ok('a 1x1 image is handled', detectQuad(image(1, 1, () => 128)) === null);
ok('a truncated pixel buffer is handled',
   detectQuad({ data: new Uint8ClampedArray(8), width: 200, height: 200 }) === null);
ok('a blank white frame finds no document', detectQuad(image(200, 150, () => 255)) === null);
ok('a black frame finds no document', detectQuad(image(200, 150, () => 0)) === null);
ok('a flat colour finds no document', detectQuad(image(200, 150, () => 97)) === null);
ok('a gentle gradient with no paper in it finds no document',
   detectQuad(image(200, 150, (x) => 90 + (x / 200) * 14)) === null);
{
  // This was refused before the edge pass: there is no brightness step to find. The sheet's
  // print and outline still close it off from the bench, so it is found now, and the corners
  // have to land on the paper rather than on the print inside it.
  const truth = rect(60, 40, 180, 140);
  const got = detectQuad(scene(300, 220, truth, { paper: 228, bench: 226 }));
  ok('paper on a bench of the same brightness is found by its edges', got !== null);
  ok('and those corners land on the paper', got && error(got.corners, truth) < 6,
     got && `off by ${error(got.corners, truth).toFixed(1)} px`);
}

/* ---------------------------------------------------------------- finding it */
{
  const truth = rect(60, 40, 180, 140);
  const got = detectQuad(scene(320, 240, truth));
  ok('a docket square to the frame is found', got !== null);
  ok('its corners land within 4 px of the paper', got && error(got.corners, truth) < 4,
     got && `off by ${error(got.corners, truth).toFixed(1)} px`);
  ok('the corners come back clockwise from the top left', got
     && got.corners[0].x < got.corners[1].x && got.corners[1].y < got.corners[2].y
     && got.corners[2].x > got.corners[3].x);
  ok('the area is reported as a share of the frame',
     got && Math.abs(got.area - (180 * 140) / (320 * 240)) < 0.03);
}

{
  const truth = rotate(rect(70, 50, 160, 150), 12, 160, 120);
  const got = detectQuad(scene(320, 240, truth));
  ok('a docket turned 12 degrees is found', got !== null);
  ok('and its corners are still within 5 px', got && error(got.corners, truth) < 5,
     got && `off by ${error(got.corners, truth).toFixed(1)} px`);
}

{
  // 45 degrees is the case that defeats picking corners by x+y and x-y alone, which is
  // why the detector measures the paper's own orientation first.
  const truth = rotate(rect(90, 60, 130, 120), 45, 160, 120);
  const got = detectQuad(scene(320, 240, truth));
  ok('a docket turned 45 degrees is found', got !== null);
  ok('and it is not read as its own bounding box', got && cyclicError(got.corners, truth) < 6,
     got && `off by ${cyclicError(got.corners, truth).toFixed(1)} px`);
}

{
  // Shot from the side: the far edge is shorter than the near one. This is the shape a
  // plain crop cannot fix and the whole reason for the perspective warp.
  const truth = [{ x: 70, y: 30 }, { x: 250, y: 62 }, { x: 250, y: 186 }, { x: 70, y: 218 }];
  const got = detectQuad(scene(320, 240, truth));
  ok('a docket shot at an angle is found', got !== null);
  ok('and the near and far edges are not squared off', got && error(got.corners, truth) < 5,
     got && `off by ${error(got.corners, truth).toFixed(1)} px`);
}

{
  const truth = rect(40, 20, 250, 200);
  const got = detectQuad(scene(320, 240, truth, { paper: 250, bench: 30 }));
  ok('a long docket filling most of the frame is found', got !== null);
  ok('and its corners hold', got && error(got.corners, truth) < 4);
}

{
  // A solid dark header, which plenty of dockets have, cuts the sheet in two. Without the
  // closing pass the larger half becomes "the document" and the supplier name is cropped
  // off the top of the receipt before it is ever read.
  const truth = rect(70, 40, 170, 160);
  const src = scene(320, 240, truth);
  for (let y = 52; y < 64; y++) {
    for (let x = 71; x < 239; x++) {
      const i = (y * 320 + x) * 4;
      src.data[i] = src.data[i + 1] = src.data[i + 2] = 30;
    }
  }
  const got = detectQuad(src);
  ok('a docket with a solid dark header is found whole', got !== null);
  ok('and it is not cropped to the half below the header',
     got && error(got.corners, truth) < 5, got && `off by ${error(got.corners, truth).toFixed(1)} px`);
}

{
  // The other side of refusing paper that runs off the frame: a receipt held close, still
  // wholly in view, has to be accepted.
  const truth = rect(12, 10, 296, 220);
  const got = detectQuad(scene(320, 240, truth));
  ok('a receipt held close but wholly in view is still found', got !== null);
  ok('and its corners hold at the edge of the frame',
     got && error(got.corners, truth) < 5, got && `off by ${error(got.corners, truth).toFixed(1)} px`);
}

{
  // A phone held upright. The detector fits the long edge, not the width, so a portrait
  // frame costs the same as the landscape one and lands its corners just as closely.
  const truth = rect(90, 140, 300, 460);
  const got = detectQuad(scene(480, 740, truth));
  ok('a receipt in a portrait frame is found', got !== null);
  ok('and its corners hold there too', got && error(got.corners, truth) < 8,
     got && `off by ${error(got.corners, truth).toFixed(1)} px`);
}

/* ---------------------------------------------------------------- refusing to guess */
ok('paper running past every edge is refused, since its corners are not in view',
   detectQuad(scene(200, 150, rect(-20, -20, 240, 190))) === null);
ok('a scrap too small to be the document is refused',
   detectQuad(scene(320, 240, rect(140, 100, 40, 30))) === null);
{
  // Two bright things at opposite corners: the extremes of the pair describe a quad that
  // is mostly bench. Coverage is what throws it out.
  const two = image(320, 240, (x, y) =>
    (x < 90 && y < 70) || (x > 230 && y > 170) ? 235 : 60);
  ok('two separate bright patches are not welded into one document', detectQuad(two) === null);
}

/* ---------------------------------------------------------------- the crop */
{
  const truth = rect(60, 40, 180, 120);
  const src = scene(320, 240, truth, { print: false });
  const out = warp(src, truth, 2000 * 2000);
  ok('the crop comes back at the size of the paper',
     Math.abs(out.width - 180) <= 4 && Math.abs(out.height - 120) <= 4,
     `${out.width}x${out.height}`);
  ok('the crop is RGBA and fully opaque',
     out.data.length === out.width * out.height * 4
     && [...Array(out.width * out.height).keys()].every((p) => out.data[p * 4 + 3] === 255));

  const middle = out.data[((out.height >> 1) * out.width + (out.width >> 1)) * 4];
  ok('the middle of the crop is paper, not bench', middle > 200, `read ${middle}`);
  // Not the very first pixel: the crop is taken a sliver outside the corners on purpose,
  // so print at the edge of a docket is not clipped. Just inside that sliver is paper.
  const inset = Math.round(out.width * 0.04) + Math.round(out.height * 0.04) * out.width;
  ok('and so is the inside of its corner, so the bench was cut away',
     out.data[inset * 4] > 180, `read ${out.data[inset * 4]}`);
}

{
  // The test that says the perspective maths is right and not merely a crop: take a
  // skewed quad, warp it, and the print inside has to come back at even spacing. A crop
  // that ignored perspective would leave the lines closer together at the far edge.
  const truth = [{ x: 40, y: 20 }, { x: 280, y: 70 }, { x: 280, y: 210 }, { x: 40, y: 240 }];
  const src = image(320, 260, (x, y) => {
    if (!inside(truth, x, y)) return 40;
    // A grid drawn in the paper's own coordinates, so the warp must recover it square.
    const u = (x - 40) / 240;
    const top = 20 + u * 50, bottom = 240 - u * 30;
    const v = (y - top) / (bottom - top);
    return (Math.floor(v * 8) % 2 === 0) ? 230 : 70;
  });
  const out = warp(src, truth, 2000 * 2000);
  const column = (cx) => {
    const flips = [];
    for (let y = 1; y < out.height; y++) {
      const a = out.data[((y - 1) * out.width + cx) * 4], b = out.data[(y * out.width + cx) * 4];
      if ((a > 150) !== (b > 150)) flips.push(y);
    }
    return flips;
  };
  const left = column(Math.round(out.width * 0.1));
  const right = column(Math.round(out.width * 0.9));
  ok('the eight bands survive the warp at both edges',
     left.length >= 6 && right.length >= 6, `left ${left.length}, right ${right.length}`);
  ok('and they line up across it, which a crop without perspective could not do',
     left.length === right.length
     && left.every((y, i) => Math.abs(y - right[i]) <= Math.max(3, out.height * 0.03)),
     `left ${left} right ${right}`);
}

{
  const truth = rect(50, 30, 200, 160);
  const out = warp(scene(320, 240, truth), truth, 60 * 60);
  ok('the crop is capped at the pixels asked for', out.width * out.height <= 60 * 60,
     `${out.width}x${out.height}`);
  ok('and it keeps the paper\'s proportions', Math.abs(out.width / out.height - 200 / 160) < 0.08);
}

{
  // A docket is several times longer than it is wide. Capped by its long edge, as it was,
  // a 150 px cap left this one 37 px across; the print lives in the width. Capped by area
  // it keeps twice that. The iPhone 12 Bunnings docket is why.
  const truth = rect(110, 40, 100, 400);
  const out = warp(scene(320, 480, truth), truth, 150 * 150);
  ok('a long docket keeps its width under the cap', out.width >= 70, `${out.width}x${out.height}`);
  ok('and still fits the cap', out.width * out.height <= 150 * 150, `${out.width}x${out.height}`);
}

{
  // End to end on one scene: find it, cut it, and what comes out is the paper alone.
  const truth = [{ x: 55, y: 35 }, { x: 265, y: 60 }, { x: 258, y: 205 }, { x: 48, y: 225 }];
  const src = scene(340, 250, truth);
  const found = detectQuad(src);
  ok('a scene is found and cropped in one pass', found !== null);
  const out = warp(src, found.corners, 2000 * 2000);
  let bench = 0;
  for (let p = 0; p < out.width * out.height; p++) if (out.data[p * 4] < 90 && out.data[p * 4] > 20) bench++;
  const printed = 0.22 * out.width * out.height;   // the fixture's own lines of type
  ok('and the bench is gone from the result', bench < printed,
     `${bench} dark pixels of ${out.width * out.height}`);
}

/* ---------------------------------------------------------------- pale surfaces
   Built to the levels measured on the white bench an iPhone 12 photographed on 2026-09-14:
   bench 183-195 left of the docket and 120-143 right of it, paper about 172. The paper is
   darker than the bench on one side and brighter on the other, so no brightness cut can
   separate them. What a real sheet still has is the thin shadow along its edge where it
   lies on the bench, and that is what the edge pass encloses. */
const toSegment = (p, a, b) => {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
};

function paleBench(quad, { paper = true } = {}) {
  return image(240, 320, (x, y) => {
    let v = 215 - (x / 240) * 90 + (((x * 7 + y * 13) % 11) - 5) * 1.2;
    if ((x + 2 * y) % 97 === 0 && y > 200) v -= 40;                     // scratches in the bench
    if (!paper) return v;
    if (inside(quad, x, y)) {
      if (y % 9 < 2 && x > quad[0].x + 5 && x < quad[1].x - 5 && x % 23 > 3
          && y > quad[0].y + 20 && y < quad[3].y - 20) return 60;         // print, with margins
      return 172 + (((x * 3 + y * 5) % 7) - 3);
    }
    if (quad.some((a, i) => toSegment({ x, y }, a, quad[(i + 1) % 4]) <= 1.5)) return v - 30;
    return v;
  });
}

{
  const truth = [{ x: 75, y: 30 }, { x: 150, y: 32 }, { x: 150, y: 290 }, { x: 74, y: 288 }];
  const got = detectQuad(paleBench(truth));
  ok('a docket on a pale bench, darker than it on one side and brighter on the other, is found', got !== null);
  ok('and its corners land within 2% of the frame on the pale bench too',
     got && error(got.corners, truth) <= 0.02 * 320, got && `off by ${error(got.corners, truth).toFixed(1)} px`);
  ok('a bare pale bench with scratches in it finds no document',
     detectQuad(paleBench(truth, { paper: false })) === null);
}

/* ---------------------------------------------------------------- glossy tables
   The user's report of 2026-11-28: the finder struggles on a glossy surface under an overhead light. No
   field frame of it is filed yet, so these are built: a dark glossy table, the paper on it, and the
   light's reflection, as a soft shine (which fades over many pixels) or as a hard image of the fitting. */
{
  const glossy = (truth, shine) => image(360, 480, (x, y) => {
    const g = ((x * 7 + y * 13) % 11) - 5;
    const on = inside(truth, x, y);
    let v = on ? (y % 9 < 2 && x % 23 > 3 ? 55 : 215 + g) : 60 + g * 2;
    for (const s of shine) {
      if (s.box) { if (!on && inside(s.box, x, y)) v = 255; continue; }
      v += (255 - v) * Math.min(1, s.gain * Math.exp(-(((x - s.x) / s.rx) ** 2 + ((y - s.y) / s.ry) ** 2)));
    }
    return v;
  });
  const truth = rect(90, 80, 180, 320);
  const cases = {
    'a wide shine above the paper': [{ x: 180, y: 20, rx: 200, ry: 60, gain: 1.6 }],
    'a broad shine along one side of the paper': [{ x: 300, y: 300, rx: 120, ry: 110, gain: 1.2 }],
    'a small shine beside it': [{ x: 320, y: 100, rx: 25, ry: 20, gain: 1.6 }],
    'a shine on the paper itself': [{ x: 180, y: 240, rx: 50, ry: 40, gain: 1.6 }],
    'a tube light reflected across the table': [{ box: rect(0, 200, 360, 25) }],
    'a downlight reflected against its side': [{ box: rect(270, 150, 50, 50) }],
  };
  for (const [what, shine] of Object.entries(cases)) {
    const got = detectQuad(glossy(truth, shine));
    // Within 2% of the frame's long edge, the tolerance the bench scores to.
    ok(`glossy: ${what}, the paper is found to within 2%`, got !== null && error(got.corners, truth) < 0.02 * 480,
       got ? `off by ${error(got.corners, truth).toFixed(1)} px` : 'not found');
  }
}

/* ---------------------------------------------------------------- the hold
   On a white bench the phone's detector found a docket that never moved on 1 frame of 8, so
   a hold that restarted on every refusal could not reach the six readings the shutter waits
   for. */
{
  const q = rect(60, 40, 180, 140);
  let hold = { quads: [], misses: 0 };
  for (let i = 0; i < 3; i++) hold = nextHold(hold, q, true, 320, 240);
  hold = nextHold(hold, null, false, 320, 240);
  ok('one missed reading does not restart the hold', hold.quads.length === 3, String(hold.quads.length));
  hold = nextHold(hold, q, true, 320, 240);
  ok('and the next reading carries it on, without the miss counting towards the shutter',
     hold.quads.length === 4, String(hold.quads.length));
  hold = nextHold(nextHold(hold, null, false, 320, 240), null, false, 320, 240);
  ok('two missed readings in a row do restart it', hold.quads.length === 0, String(hold.quads.length));

  const moved = nextHold(nextHold({ quads: [], misses: 0 }, q, true, 320, 240), rect(120, 40, 180, 140), true, 320, 240);
  ok('a receipt that moved starts a new hold rather than joining the old one', moved.quads.length === 1,
     String(moved.quads.length));
}

{
  ok('the hint asks for the receipt while nothing has been found for a moment',
     /position/i.test(hintFor(null, 0, 500)), hintFor(null, 0, 500));
  const late = hintFor(null, 0, HINT_AFTER);
  ok('after 2 s with no lock the hint names a darker surface and the shutter',
     /darker/i.test(late) && /shutter/i.test(late), late);
}

/* ---------------------------------------------------------------- why a frame was refused, and what to say
   Asked for on 2026-11-28: long receipts never fired, and the only hint for any refusal was to find a darker
   surface. The finder now says what it saw. */
{
  const why = (img) => { let said = null; const got = detectQuad(img, { why: (r) => { said = r; } }); return got ? 'found' : said; };
  const long = why(scene(300, 400, rect(110, -20, 80, 440)));
  ok('why: a long docket running off the top and bottom is refused as off top and bottom',
     long?.why === 'off' && JSON.stringify(long.sides) === JSON.stringify(['bottom', 'top']), JSON.stringify(long));
  const side = why(scene(300, 400, rect(-40, 120, 190, 160)));
  ok('why: a docket off the left side is refused as off the left', side?.why === 'off' && JSON.stringify(side.sides) === JSON.stringify(['left']),
     JSON.stringify(side));
  const tiny = why(scene(300, 400, rect(140, 180, 24, 36)));
  ok('why: a docket too far away is refused as too small', tiny?.why === 'small', JSON.stringify(tiny));
  const dark = why(image(300, 400, (x, y) => 18 + ((x + y) % 5)));
  ok('why: a dark frame is refused as too dark', dark?.why === 'dark', JSON.stringify(dark));
  const flat = why(image(300, 400, () => 140));
  ok('why: a plain grey frame is refused as too faint', flat?.why === 'faint', JSON.stringify(flat));
  ok('why: a docket wholly in view is found, and says nothing', why(scene(300, 400, rect(70, 60, 160, 260))) === 'found');
}
{
  const off = { why: 'off', sides: ['bottom', 'top'] };
  ok('hint: off the top and bottom says move back until both ends show',
     /longer than the picture.*Move back until both ends show/.test(hintFor(null, 0, 900, off)), hintFor(null, 0, 900, off));
  ok('hint: but not before it has been off for a moment', hintFor(null, 0, 300, off) === 'Position the receipt in view', hintFor(null, 0, 300, off));
  ok('hint: off one side says centre it', /off the side\. Centre it/.test(hintFor(null, 0, 900, { why: 'off', sides: ['left'] })));
  ok('hint: off the bottom alone says move back or centre it', /runs off the bottom/.test(hintFor(null, 0, 900, { why: 'off', sides: ['bottom'] })));
  ok('hint: too dark says find light', /Too dark\. Move into better light/.test(hintFor(null, 0, 900, { why: 'dark' })));
  ok('hint: too small says move closer', /Move closer/.test(hintFor(null, 0, 900, { why: 'small' })));
  ok('hint: something on the paper says lay it flat', /flat with nothing on it/.test(hintFor(null, 0, 900, { why: 'patchy' })));
  ok('hint: too faint still says find a darker surface, after two seconds',
     /darker/.test(hintFor(null, 0, HINT_AFTER, { why: 'faint' })) && hintFor(null, 0, 900, { why: 'faint' }) === 'Position the receipt in view');
}
{
  // A 3024x4032 frame, in its own pixels. A Coles docket filmed end to end: 600 across, 3600 long.
  const coles = rect(1212, 216, 600, 3600);
  ok('long: a 1 to 6 docket 600 px across counts as framed', framedEnough({ area: 0.18 }, coles) && shape(coles).across === 600);
  ok('long: a small square docket still does not', !framedEnough({ area: 0.05 }, rect(1300, 1800, 400, 400)));
  ok('long: a docket that is a fifth of the frame still does, whatever its pixels', framedEnough({ area: 0.21 }, null));
  ok('long: a long docket too narrow to read alone is told to tap the shutter',
     /Long receipt: tap the shutter/.test(hintFor({ area: 0.08 }, 0, 0, null, rect(1400, 300, 400, 3400))));
  ok(`long: MIN_ACROSS is ${MIN_ACROSS} px, the gap between the 291 px that read nothing and the 810 that read whole`, MIN_ACROSS > 291 && MIN_ACROSS < 810);
}

console.log(bad ? `\nscan FAILED: ${bad} of ${n}` : `\nscan ok: ${n} of ${n}`);
assert.equal(bad, 0, `${bad} scan checks failed`);
