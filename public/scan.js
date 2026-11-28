// Find the receipt in a photograph and cut it out square.
//
// Two pure functions over RGBA pixels, the same shape as enhance.js, so Node runs the
// identical code the phone does:
//
//   detectQuad(image)               the four corners of the paper, or null
//   warp(image, corners, maxPixels) the paper alone, deskewed to a rectangle
//
// and a camera session on top of them that runs the detector on the live preview and
// fires its own shutter once the corners hold still.
//
// WHY SEGMENT RATHER THAN FIND EDGES
//
// The textbook document finder is Canny plus a Hough transform: pull every edge, vote for
// straight lines, intersect the four strongest. On a receipt that goes wrong in a way it
// does not on a page of A4, because a docket is covered in horizontal rules and the print
// itself lines up into ladders of edges that out-vote the paper's own boundary. What is
// reliably true instead is that the paper is the brightest large thing in the frame, so
// this splits bright from dark, takes the biggest connected piece, and reads the corners
// off its hull. It costs one pass over a 320 px frame, which is what lets it run live.
//
// That fails on a white bench, which can be brighter than the paper on one side and darker
// on the other. A second pass finds the region the sheet's edges close off instead, and the
// brightness answer is kept wherever it is not visibly larger than that region.

/* Detection resolution. The corners are wanted to about a percent of the frame, and a
   320 px width gives that while keeping the whole pass inside a video frame's budget. */
const WORK_WIDTH = 320;

/* How far apart the two brightness classes have to sit before the split means anything.
   Below this the frame is one tone: a lens cap, a blank wall, paper on white. */
const MIN_SEPARATION = 18;

/* The quad has to be a real share of the frame. */
const MIN_AREA = 0.10;
const MAX_AREA = 0.985;

/* A side of the quad lying along the edge of the frame is not an edge of the paper, it is
   where the paper left the picture, and cropping to it cuts the print off. Both ends of a
   side within this many working pixels of the same border is the test. */
const EDGE_MARGIN = 4;

/* Of the bright region, how much has to sit inside the quad the corners describe. An
   L-shaped patch of sunlight or two separate bright things pull their corners apart and
   leave the quad mostly empty, and this is what rejects them. */
const MIN_COVERAGE = 0.70;

/* A shadow lying across the scene moves the brightness of the paper under it below the
   brightness of sunlit bench elsewhere in the frame, and one cut through the whole
   histogram then keeps the lit half of the docket and throws the rest away. Subtracting a
   very wide local average first takes the drift out and leaves the step between paper and
   bench standing. The window is a fraction of the frame's long edge, and it has to stay
   wide: narrow it towards the size of the paper and it starts subtracting the paper
   itself. Swept against bench/scan.mjs. */
const SHADOW_WINDOW = 0.45;

/* Print severs paper. A line of type crossing a thin part of the sheet, or a solid dark
   header, splits the bright region in two and the larger half becomes "the document" with
   the rest of the receipt cropped away. Closing the mask first, growing it and then
   shrinking it back, bridges anything narrower than twice this many working pixels
   without moving the paper's own edge. Two is a line of type on a 320 px frame. */
const CLOSE_RADIUS = 2;

/* The edge pass, for a sheet on a pale surface. On a white bench an iPhone 12 photographed,
   the bench measured 183-195 left of the docket and 120-143 right of it, with the paper at
   157-178, so no brightness cut separates them: the brightness pass refused 7 of 8 frames
   and took a stretch of bench with the paper on the eighth. The outline and the print still
   make edges. A step of 12 levels across two pixels, bridged over 3, found the sheet within
   2% of the frame on 7 of those 8 frames; 10 found 4 or fewer and 8 found none. */
const EDGE_STEP = 12;
const EDGE_CLOSE = 3;

/* A glossy table under an overhead light shines, and the shine fades out over many pixels where paper
   stops in one or two. Seen across RAMP_REACH pixels each way, an edge of the paper (blurred to three
   pixels) changes about 1.5 times what it does across one; a ramp of shine changes RAMP_REACH times as
   much. Anything past RAMP is a ramp and is not a wall, so the shine cannot close the paper off. */
const RAMP_REACH = 4;
const RAMP = 2.5;

/* When both passes find something, the brightness quad is the precise one: on the 13 bench
   scenes it lands within 13 px of the truth where the edge box lands 21 to 169 px out, and
   its area is 0.66 to 0.94 of the box's. A brightness quad more than half as large again as
   the edge box has taken bench with the paper, as it did at 2.5 times on the white bench. */
const SPILL = 1.5;

/* A brightness corner this many working pixels outside the edge box has run along shine. */
const OUTSIDE = 8;

/* The crop is taken a touch outside the corners. The detector sits on the paper's edge
   to within a pixel or two of the working frame, which is five or six of the original,
   and print that close to the edge is worth more than the sliver of background. */
const PAD = 0.012;

const luma = (r, g, b) => (r * 299 + g * 587 + b * 114) / 1000;

/* ------------------------------------------------------------------ detect */

/**
 * @param {{data: Uint8ClampedArray|Buffer, width: number, height: number}} image RGBA
 * @returns {{corners: {x:number,y:number}[], area: number, coverage: number}|null}
 *   corners in the input's own pixels, clockwise from the top left.
 */
export function detectQuad(image, options = {}) {
  const small = downscale(image, WORK_WIDTH);
  if (!small) return null;

  blur(small);
  small.refused = [];
  let lit = 0;
  for (const v of small.gray) lit += v;
  small.mean = lit / small.gray.length;
  // The edge pass reads the blurred frame, so it goes before flatten() rewrites it.
  const edged = edgeBox(small);
  const bright = brightQuad(small, options.shadowWindow ?? SHADOW_WINDOW);
  const pick = bright && edged ? (spilled(bright, edged) ? edged : bright) : bright ?? edged;
  if (!pick) {
    options.why?.(refusal(small));
    return null;
  }

  // Back to the input's own pixels. A working pixel covers a block of the original, and
  // its centre is the honest position of that block.
  const out = pick.corners.map(({ x, y }) => ({
    x: clamp((x + 0.5) * small.sx, 0, image.width),
    y: clamp((y + 0.5) * small.sy, 0, image.height),
  }));
  return { corners: out, area: pick.area, coverage: pick.coverage };
}

/* Whether the brightness quad took bench with the paper: much larger than the edge box, or a corner
   well outside it. The second is shine on a glossy table lying against one side of the paper, which
   pulls one corner out along it while the area grows by only a sixth. */
function spilled(bright, edged) {
  if (bright.area > SPILL * edged.area) return true;
  const q = edged.corners;
  const turn = Math.sign(shoelace(q)) || 1;
  return bright.corners.some((p) => q.some((a, i) => {
    const b = q[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return -turn * ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / len > OUTSIDE;
  }));
}

/* The paper as the brightest large thing in the frame. */
function brightQuad(small, shadowWindow) {
  flatten(small, shadowWindow);
  const cut = split(small);
  if (!cut) { small.refused.push({ why: 'faint' }); return null; }

  const region = largestBright(mask(small, cut, CLOSE_RADIUS));
  if (!region) return null;

  const hull = convexHull(region.edge);
  if (hull.length < 4) return null;

  const corners = extremes(hull, dominantAngle(hull));
  return corners && accept(corners, region.count, small);
}

/* The paper as the region its edges close off from the border of the frame. Anything the
   bench can reach from the border without crossing an edge is outside; what is left is the
   sheet, its print, and edge pixels nothing reached. Steps are compared squared, which gives
   the same answer as the distance without a square root per pixel. */
function edgeBox(small) {
  const { gray, w, h } = small;
  const step = new Float32Array(w * h);
  const R = RAMP_REACH, R2 = R * w;
  for (let y = R; y < h - R; y++) {
    for (let x = R; x < w - R; x++) {
      const i = y * w + x;
      const gx = gray[i + 1] - gray[i - 1], gy = gray[i + w] - gray[i - w];
      const s = gx * gx + gy * gy;
      if (s < EDGE_STEP * EDGE_STEP) continue;
      const wx = gray[i + R] - gray[i - R], wy = gray[i + R2] - gray[i - R2];
      if (wx * wx + wy * wy <= RAMP * RAMP * s) step[i] = s;
    }
  }
  const walls = mask({ gray: step, w, h }, EDGE_STEP * EDGE_STEP, EDGE_CLOSE).on;

  const inside = new Uint8Array(w * h).fill(1);
  const stack = new Int32Array(w * h);
  let top = 0;
  const reach = (p) => { if (inside[p] && !walls[p]) { inside[p] = 0; stack[top++] = p; } };
  for (let x = 0; x < w; x++) { reach(x); reach((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { reach(y * w); reach(y * w + w - 1); }
  while (top > 0) {
    const p = stack[--top];
    const x = p % w, y = (p / w) | 0;
    if (x > 0) reach(p - 1);
    if (x < w - 1) reach(p + 1);
    if (y > 0) reach(p - w);
    if (y < h - 1) reach(p + w);
  }

  const region = largestBright({ on: inside, w, h });
  if (!region) return null;

  const hull = convexHull(region.edge);
  if (hull.length < 4) return null;

  const corners = box(hull, dominantAngle(hull));
  return corners && accept(corners, region.count, small);
}

/* The refusals both passes share. Each one is noted on `small`, so a frame with nothing accepted can
   still say what was wrong with what it saw. */
function accept(corners, count, small) {
  const area = Math.abs(shoelace(corners));
  const frame = small.w * small.h;
  const coverage = area > 0 ? count / area : 0;
  const no = (reason) => { small.refused.push(reason); return null; };
  const sides = offFrame(corners, small.w, small.h);
  // Off the edge first: a long docket running off the top and bottom is also often too big.
  if (sides.length) return no({ why: 'off', sides });
  if (area / frame < MIN_AREA) return no({ why: 'small' });
  if (area / frame > MAX_AREA) return no({ why: 'big' });
  if (coverage < MIN_COVERAGE) return no({ why: 'patchy' });
  return { corners, area: area / frame, coverage };
}

/* Darker than this on average, the frame is too dim to tell paper from bench: a car footwell at dusk,
   a hand over the lens. */
const DARK = 50;

/* Why nothing was taken from a frame, the most useful reason first: what to do about paper the finder
   saw beats what to do about paper it did not. { why: 'off', sides }, 'big', 'small', 'patchy', 'dark',
   'faint', or 'none'. */
function refusal(small) {
  const seen = small.refused;
  const off = seen.filter((r) => r.why === 'off');
  if (off.length) return { why: 'off', sides: [...new Set(off.flatMap((r) => r.sides))].sort() };
  for (const why of ['big', 'small', 'patchy']) if (seen.some((r) => r.why === why)) return { why };
  if (small.mean < DARK) return { why: 'dark' };
  return { why: seen.some((r) => r.why === 'faint') ? 'faint' : 'none' };
}

/* Box-average down until the long edge is the working size. Averaging rather than
   sampling matters: a nearest-neighbour shrink of a printed docket aliases the print into
   stripes that the split then reads as structure.

   The long edge, not the width: a phone held upright hands over a 1080x1920 frame, and
   fitting that to 320 wide leaves 182,000 pixels to work on against 57,000 for the same
   camera turned sideways. Same corner precision, a third of the frame cost. */
function downscale(image, target) {
  const width = image?.width | 0, height = image?.height | 0;
  const src = image?.data;
  if (!src || width < 8 || height < 8 || src.length < width * height * 4) return null;

  const scale = Math.min(1, target / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const gray = new Float32Array(w * h);
  const seen = new Float32Array(w * h);

  for (let y = 0; y < height; y++) {
    const oy = Math.min(h - 1, ((y * h) / height) | 0);
    for (let x = 0; x < width; x++) {
      const ox = Math.min(w - 1, ((x * w) / width) | 0);
      const i = (y * width + x) * 4;
      const p = oy * w + ox;
      gray[p] += luma(src[i], src[i + 1], src[i + 2]);
      seen[p]++;
    }
  }
  for (let p = 0; p < gray.length; p++) if (seen[p]) gray[p] /= seen[p];

  return { gray, w, h, sx: width / w, sy: height / h };
}

/* One 3x3 box blur, separable. Enough to stop print and paper grain from fragmenting the
   bright region into speckle, not enough to move the paper's edge. */
function blur(small) {
  const { gray, w, h } = small;
  const tmp = new Float32Array(gray.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const l = x > 0 ? gray[y * w + x - 1] : gray[y * w + x];
      const r = x < w - 1 ? gray[y * w + x + 1] : gray[y * w + x];
      tmp[y * w + x] = (l + gray[y * w + x] + r) / 3;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = y > 0 ? tmp[(y - 1) * w + x] : tmp[y * w + x];
      const d = y < h - 1 ? tmp[(y + 1) * w + x] : tmp[y * w + x];
      gray[y * w + x] = (u + tmp[y * w + x] + d) / 3;
    }
  }
}

/* Take the low-frequency drift out of the frame: subtract a wide box average and add the
   frame's own average back, so the levels stay where a threshold expects them. An integral
   image makes the window's cost independent of its width. */
function flatten(small, fraction) {
  if (!(fraction > 0) || fraction >= 1) return;
  const { gray, w, h } = small;
  const radius = Math.round((fraction * Math.max(w, h)) / 2);
  if (radius < 2) return;

  const sums = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += gray[y * w + x];
      sums[(y + 1) * (w + 1) + (x + 1)] = sums[y * (w + 1) + (x + 1)] + row;
    }
  }
  const total = sums[h * (w + 1) + w];
  const mean = total / (w * h);

  const out = new Float32Array(gray.length);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius), y1 = Math.min(h, y + radius + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius), x1 = Math.min(w, x + radius + 1);
      const sum = sums[y1 * (w + 1) + x1] - sums[y0 * (w + 1) + x1]
                - sums[y1 * (w + 1) + x0] + sums[y0 * (w + 1) + x0];
      const local = sum / ((y1 - y0) * (x1 - x0));
      out[y * w + x] = gray[y * w + x] - local + mean;
    }
  }
  gray.set(out);
}

/* Otsu's threshold: the cut that leaves the two classes furthest apart. Returns null when
   the classes are not actually apart, which is the whole test for "there is no document
   here" and costs nothing extra. */
function split(small) {
  const hist = new Float64Array(256);
  for (const v of small.gray) hist[clamp(Math.round(v), 0, 255)]++;

  const total = small.gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];

  let below = 0, weighted = 0, best = -1, threshold = 0, meanLow = 0, meanHigh = 0;
  for (let t = 0; t < 256; t++) {
    below += hist[t];
    if (below === 0) continue;
    const above = total - below;
    if (above === 0) break;
    weighted += t * hist[t];
    const low = weighted / below;
    const high = (sum - weighted) / above;
    const variance = below * above * (high - low) * (high - low);
    if (variance > best) { best = variance; threshold = t; meanLow = low; meanHigh = high; }
  }
  if (best < 0 || meanHigh - meanLow < MIN_SEPARATION) return null;
  return threshold;
}

/* Bright or not, closed against print: grow the mask, then shrink it back.
 *
 * On a binary mask the two morphological passes are counting rather than comparing. Over
 * any window, dilation is "one or more pixels are set" and erosion is "every pixel is
 * set", so a summed-area table answers both in constant time per pixel whatever the
 * radius. Written the obvious way, with a min and a max over the window, this was 8.4 ms
 * of the detector's 13 and would have set the live frame rate on a phone.
 *
 * The window is clipped at the edges of the frame rather than reaching past them, which
 * is exactly what replicating the border pixel would give: a copy of the nearest edge
 * pixel is already inside the clipped window, so it can change neither the maximum nor
 * the minimum. Paper running off the edge is therefore not eaten from the outside by the
 * same pass that is bridging the print inside it. */
function mask(small, threshold, radius) {
  const { gray, w, h } = small;
  let on = new Uint8Array(gray.length);
  for (let p = 0; p < gray.length; p++) on[p] = gray[p] > threshold ? 1 : 0;

  const sums = new Int32Array((w + 1) * (h + 1));
  const pass = (src, wanted) => {
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += src[y * w + x];
        sums[(y + 1) * (w + 1) + (x + 1)] = sums[y * (w + 1) + (x + 1)] + row;
      }
    }
    const out = new Uint8Array(src.length);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - radius), y1 = Math.min(h, y + radius + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - radius), x1 = Math.min(w, x + radius + 1);
        const set = sums[y1 * (w + 1) + x1] - sums[y0 * (w + 1) + x1]
                  - sums[y1 * (w + 1) + x0] + sums[y0 * (w + 1) + x0];
        // 'all' for the erosion, 'any' for the dilation.
        out[y * w + x] = wanted === 'all' ? (set === (y1 - y0) * (x1 - x0) ? 1 : 0)
                                          : (set > 0 ? 1 : 0);
      }
    }
    return out;
  };

  on = pass(on, 'any');
  return { on: pass(on, 'all'), w, h };
}

/* The largest connected patch of the mask, flood filled with an explicit stack because a
   320 px frame recurses tens of thousands deep. Only the first and last pixel of each row
   can lie on the hull, so those are all that comes back. */
function largestBright({ on, w, h }) {
  const label = new Int32Array(w * h).fill(-1);
  const stack = new Int32Array(w * h);
  const sizes = [];

  for (let start = 0; start < on.length; start++) {
    if (label[start] !== -1 || !on[start]) continue;
    const id = sizes.length;
    let top = 0, count = 0;
    stack[top++] = start;
    label[start] = id;
    while (top > 0) {
      const p = stack[--top];
      count++;
      const x = p % w, y = (p / w) | 0;
      if (x > 0) push(p - 1);
      if (x < w - 1) push(p + 1);
      if (y > 0) push(p - w);
      if (y < h - 1) push(p + w);
    }
    sizes.push(count);

    function push(q) {
      if (label[q] === -1 && on[q]) { label[q] = id; stack[top++] = q; }
    }
  }

  if (!sizes.length) return null;
  let winner = 0;
  for (let i = 1; i < sizes.length; i++) if (sizes[i] > sizes[winner]) winner = i;

  const edge = [];
  for (let y = 0; y < h; y++) {
    let first = -1, last = -1;
    for (let x = 0; x < w; x++) {
      if (label[y * w + x] !== winner) continue;
      if (first < 0) first = x;
      last = x;
    }
    if (first >= 0) {
      edge.push({ x: first, y });
      if (last !== first) edge.push({ x: last, y });
    }
  }
  return { count: sizes[winner], edge };
}

/* Andrew's monotone chain. */
function convexHull(points) {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const half = (list) => {
    const out = [];
    for (const p of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(pts), ...half([...pts].reverse())];
}

const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/* The orientation of the smallest rectangle that contains the hull, by rotating calipers.
   A rectangle's minimum-area box lies on one of its own edges, so trying every hull edge
   finds it. This is what lets the corners be picked at any rotation instead of assuming
   the receipt is roughly upright. */
function dominantAngle(hull) {
  let best = Infinity, angle = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const ux = dx / len, uy = dy / len;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of hull) {
      const u = p.x * ux + p.y * uy;
      const v = -p.x * uy + p.y * ux;
      if (u < minU) minU = u; if (u > maxU) maxU = u;
      if (v < minV) minV = v; if (v > maxV) maxV = v;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (area < best) { best = area; angle = Math.atan2(uy, ux); }
  }
  return angle;
}

/* The four hull points that reach furthest along the box's diagonals. Real points, so a
   corner is never cut off the way simplifying the hull would cut it, and the same four
   come back whether the paper is square to the frame or turned. */
function extremes(hull, angle) {
  const picked = [];
  for (let k = 0; k < 4; k++) {
    const d = angle + Math.PI / 4 + (k * Math.PI) / 2;
    const dx = Math.cos(d), dy = Math.sin(d);
    let best = null, score = -Infinity;
    for (const p of hull) {
      const s = p.x * dx + p.y * dy;
      if (s > score) { score = s; best = p; }
    }
    picked.push(best);
  }

  // Four distinct points, or the hull was a sliver and there is no quadrilateral in it.
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      if (Math.hypot(picked[i].x - picked[j].x, picked[i].y - picked[j].y) < 3) return null;
    }
  }

  return clockwise(picked);
}

/* The smallest rectangle around the hull, in the orientation dominantAngle found. The edge
   pass uses it: its region is the print plus whatever outline the edges closed around it,
   and the extremes of that hull taper to the last line of print while the box keeps the
   sheet's full width to the bottom. On the 8 white-bench frames the extremes missed by 90
   to 99 px at 1280 and the box by 20 to 34. */
function box(hull, angle) {
  const ux = Math.cos(angle), uy = Math.sin(angle);
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const p of hull) {
    const u = p.x * ux + p.y * uy, v = -p.x * uy + p.y * ux;
    if (u < minU) minU = u; if (u > maxU) maxU = u;
    if (v < minV) minV = v; if (v > maxV) maxV = v;
  }
  const at = (u, v) => ({ x: u * ux - v * uy, y: u * uy + v * ux });
  return clockwise([at(minU, minV), at(maxU, minV), at(maxU, maxV), at(minU, maxV)]);
}

/* Four points in order, clockwise from the top left. */
function clockwise(points) {
  const cx = points.reduce((s, p) => s + p.x, 0) / 4;
  const cy = points.reduce((s, p) => s + p.y, 0) / 4;
  const ordered = [...points].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  const start = ordered.reduce((lo, p, i, all) => (p.x + p.y < all[lo].x + all[lo].y ? i : lo), 0);
  const quad = [0, 1, 2, 3].map((i) => ordered[(start + i) % 4]);

  // Convex and in order, or the four points cross over each other and the warp would fold.
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const c = cross(quad[i], quad[(i + 1) % 4], quad[(i + 2) % 4]);
    if (Math.abs(c) < 1e-9) return null;
    const s = Math.sign(c);
    if (sign === 0) sign = s;
    else if (s !== sign) return null;
  }
  return quad;
}

/* The edges of the picture a side of the quad runs along: 'left', 'top', 'right', 'bottom'. Empty
   when the paper is wholly in view. */
function offFrame(quad, w, h) {
  const borders = { left: (p) => p.x, top: (p) => p.y, right: (p) => w - 1 - p.x, bottom: (p) => h - 1 - p.y };
  const sides = new Set();
  for (let i = 0; i < 4; i++) {
    const a = quad[i], b = quad[(i + 1) % 4];
    for (const [side, to] of Object.entries(borders)) if (to(a) <= EDGE_MARGIN && to(b) <= EDGE_MARGIN) sides.add(side);
  }
  return [...sides];
}

const shoelace = (q) => (q[0].x * q[1].y - q[1].x * q[0].y + q[1].x * q[2].y - q[2].x * q[1].y
                       + q[2].x * q[3].y - q[3].x * q[2].y + q[3].x * q[0].y - q[0].x * q[3].y) / 2;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/* ------------------------------------------------------------------- warp */

/**
 * Cut the quadrilateral out and flatten it into a rectangle. Bilinear, so the print keeps
 * its grey gradations: enhance.js runs after this and it wants the greys, not a resampled
 * staircase.
 *
 * @param {{data: Uint8ClampedArray|Buffer, width: number, height: number}} image RGBA
 * @param {{x:number,y:number}[]} corners clockwise from the top left
 * @param {number} maxPixels the most pixels the result may hold
 * @returns {{data: Uint8ClampedArray, width: number, height: number}}
 */
export function warp(image, corners, maxPixels = 2000 * 2000) {
  const quad = expand(corners, PAD);
  const side = (a, b) => Math.hypot(quad[b].x - quad[a].x, quad[b].y - quad[a].y);
  let w = Math.round((side(0, 1) + side(3, 2)) / 2);
  let h = Math.round((side(0, 3) + side(1, 2)) / 2);
  /* Down to the cap, never up to it. Blowing a small crop up to 2000 px was measured on
     the benchmark and cost two fields, one of them a total misread as 1264.35 for
     1284.35: interpolation invents edges and the recogniser reads them. The cap is on
     area, not the long edge, because a docket's length would otherwise take the pixels
     its width needs. */
  const scale = Math.min(1, Math.sqrt(maxPixels / Math.max(1, w * h)));
  // Floor, so rounding can never carry the result past the cap.
  w = Math.max(8, Math.floor(w * scale));
  h = Math.max(8, Math.floor(h * scale));

  const m = squareToQuad(quad);
  const out = new Uint8ClampedArray(w * h * 4);
  const src = image.data, sw = image.width, sh = image.height;

  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const denom = m.a13 * u + m.a23 * v + 1;
      const sx = (m.a11 * u + m.a21 * v + m.a31) / denom;
      const sy = (m.a12 * u + m.a22 * v + m.a32) / denom;
      sample(src, sw, sh, sx, sy, out, (y * w + x) * 4);
    }
  }
  return { data: out, width: w, height: h };
}

/* Push the corners out from the centre. Print sits right up against the edge of a docket
   and the detector's corner is the paper's edge, so a tight cut clips it. */
function expand(corners, by) {
  const cx = corners.reduce((s, p) => s + p.x, 0) / 4;
  const cy = corners.reduce((s, p) => s + p.y, 0) / 4;
  return corners.map((p) => ({ x: p.x + (p.x - cx) * by, y: p.y + (p.y - cy) * by }));
}

/* Heckbert's unit square to quadrilateral map, "Projective Mappings for Image Warping".
   Closed form, so no linear solver: (0,0) lands on the first corner and the rest follow
   clockwise. The perspective terms are the two that a plain affine crop cannot express,
   and they are the reason a receipt shot from an angle comes back rectangular. */
function squareToQuad(q) {
  const [p0, p1, p2, p3] = q;
  const sumx = p0.x - p1.x + p2.x - p3.x;
  const sumy = p0.y - p1.y + p2.y - p3.y;

  if (Math.abs(sumx) < 1e-9 && Math.abs(sumy) < 1e-9) {
    return { a11: p1.x - p0.x, a21: p2.x - p1.x, a31: p0.x,
             a12: p1.y - p0.y, a22: p2.y - p1.y, a32: p0.y, a13: 0, a23: 0 };
  }
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x;
  const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y;
  const den = dx1 * dy2 - dy1 * dx2;
  const a13 = (sumx * dy2 - dx2 * sumy) / den;
  const a23 = (dx1 * sumy - sumx * dy1) / den;
  return {
    a11: p1.x - p0.x + a13 * p1.x, a21: p3.x - p0.x + a23 * p3.x, a31: p0.x,
    a12: p1.y - p0.y + a13 * p1.y, a22: p3.y - p0.y + a23 * p3.y, a32: p0.y,
    a13, a23,
  };
}

function sample(src, sw, sh, x, y, out, at) {
  const fx = clamp(x - 0.5, 0, sw - 1), fy = clamp(y - 0.5, 0, sh - 1);
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, sw - 1), y1 = Math.min(y0 + 1, sh - 1);
  const tx = fx - x0, ty = fy - y0;
  const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4;
  const i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
  for (let c = 0; c < 3; c++) {
    const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * tx;
    const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * tx;
    out[at + c] = top + (bot - top) * ty;
  }
  out[at + 3] = 255;
}

/**
 * Whether four corners describe a quadrilateral worth cutting: convex, in order, inside
 * the picture and a real share of it. The corner handles on the review screen can be
 * dragged into a bow tie, and warping one of those folds the receipt over itself.
 */
export function usableQuad(corners, width, height) {
  if (!Array.isArray(corners) || corners.length !== 4) return false;
  if (!corners.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y)
                         && p.x >= -1 && p.y >= -1 && p.x <= width + 1 && p.y <= height + 1)) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const c = cross(corners[i], corners[(i + 1) % 4], corners[(i + 2) % 4]);
    if (c === 0) return false;
    const s = Math.sign(c);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return Math.abs(shoelace(corners)) / (width * height) >= MIN_AREA / 2;
}

/* -------------------------------------------------------------- the camera
   Everything below wants a browser. It is only reached through startScan(), so Node can
   import this file for the two functions above without any of it running. */

/* How still the corners have to hold, as a fraction of the frame, and for how many
   readings. A tenth of a second apart, so six is a little over half a second of steady
   hands: long enough that a pan across the bench does not fire it, short enough that
   nobody starts wondering whether the button is broken. */
const STILL_TOLERANCE = 0.02;
const HOLD_READINGS = 6;
const DETECT_INTERVAL = 100;

/* A docket further away than this is found, outlined and hinted about, but the shutter
   will not fire on it by itself: a fifth of a 3024x4032 frame is 2.4 MP of paper, a fifth
   of a 1080x1920 one is 0.4 MP, and a Bunnings docket cut out at 0.3 MP read nothing. The
   button still works, so this decides what happens on its own rather than what is
   allowed. */
const MIN_AUTO_AREA = 0.2;

/* Or this many pixels across the docket's short side, on the full frame. What makes print readable is
   pixels across the paper, not its share of the picture: the Bunnings docket read nothing cut out 291 px
   across and read whole at 810. A long Coles docket filmed end to end in a 3024x4032 frame is well under
   a fifth of the frame and still about 700 px across, so it fires on this instead. */
export const MIN_ACROSS = 600;

const side = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/* The docket's short side and its length over width, in the quad's own pixels. */
export function shape(quad) {
  const across = (side(quad[0], quad[1]) + side(quad[3], quad[2])) / 2;
  const along = (side(quad[0], quad[3]) + side(quad[1], quad[2])) / 2;
  return { across: Math.min(across, along), long: Math.max(across, along) / Math.max(1, Math.min(across, along)) };
}

/* Whether a found docket is framed well enough to fire on by itself. */
export function framedEnough(found, quad) {
  if (!found) return false;
  return found.area >= MIN_AUTO_AREA || (!!quad && shape(quad).across >= MIN_ACROSS);
}

export const cameraAvailable = () =>
  typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

/**
 * Open the back camera, track the receipt in it, and fire the shutter when the corners
 * hold still. Returns a handle: stop() releases the camera, shoot() takes the photo now.
 *
 * @param {HTMLVideoElement} video
 * @param {HTMLCanvasElement} overlay drawn on, sized to the video's displayed box
 * @param {{onState: Function, onShot: Function, onError: Function}} handlers
 */
export async function startScan(video, overlay, { onState, onShot, onError }) {
  let stream;
  try {
    /* The still is a video frame, so the stream's resolution is the photo's resolution.
       Asking for 1080p gave an iPhone 12 a 1080x1920 frame and a docket crop of 291 px
       across, where the print was 7 px tall and nothing on it read. The same phone hands
       over 3024x4032 when asked. Ideal, not exact, so a phone with less gives its best. */
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
      audio: false,
    });
  } catch (err) {
    onError?.(err);
    return null;
  }

  video.srcObject = stream;
  video.setAttribute('playsinline', '');   // iOS Safari otherwise takes the video fullscreen
  video.muted = true;
  try { await video.play(); } catch { /* a paused preview still draws frames once visible */ }

  const work = document.createElement('canvas');
  const workCtx = work.getContext('2d', { willReadFrequently: true });
  const still = document.createElement('canvas');

  let hold = { quads: [], misses: 0 }, lastQuad = null, last = 0, frame = 0, stopped = false, shooting = false;
  let lastFound = performance.now();
  const startedAt = performance.now();
  let why = null;   // what the finder last said about a frame it took nothing from

  const loop = (now) => {
    if (stopped) return;
    frame = requestAnimationFrame(loop);
    if (now - last < DETECT_INTERVAL) return;
    last = now;

    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;

    // The canvas does the shrinking, so it has to shrink the same way detectQuad would:
    // to the long edge, which on a phone held upright is the height.
    const fit = WORK_WIDTH / Math.max(vw, vh);
    const w = Math.max(1, Math.round(vw * fit)), h = Math.max(1, Math.round(vh * fit));
    if (work.width !== w || work.height !== h) { work.width = w; work.height = h; }
    workCtx.drawImage(video, 0, 0, w, h);

    let found = null;
    try {
      found = detectQuad(workCtx.getImageData(0, 0, w, h), { why: (r) => { why = r; } });
    } catch { /* the frame was not ready; the next one will be */ }

    const quad = found && found.corners.map((p) => ({ x: (p.x / w) * vw, y: (p.y / h) * vh }));
    lastQuad = quad ?? lastQuad;

    // Only a docket framed closely enough to be worth reading counts towards the hold.
    const framed = framedEnough(found, quad);
    if (found) { lastFound = now; why = null; }
    hold = nextHold(hold, quad, framed, vw, vh);
    const progress = Math.min(1, hold.quads.length / HOLD_READINGS);

    // Through a forgiven miss the outline stays where it was rather than blinking off.
    const shown = quad ?? hold.quads[hold.quads.length - 1] ?? null;
    draw(overlay, video, shown, progress);
    onState?.({ quad: shown, progress, hint: hintFor(found, hold.quads.length, now - lastFound, why, quad) });

    if (hold.quads.length >= HOLD_READINGS) shoot(quad, true);
  };
  frame = requestAnimationFrame(loop);

  function shoot(quad, auto = false) {
    if (shooting || stopped) return;
    shooting = true;
    const vw = video.videoWidth, vh = video.videoHeight;
    still.width = vw; still.height = vh;
    still.getContext('2d').drawImage(video, 0, 0);

    // Re-read the corners on the full frame. The live pass runs on a 320 px copy, and a
    // pixel of error there is six on the photograph the crop is actually cut from.
    let corners = quad ?? null;
    try {
      const exact = detectQuad(still.getContext('2d').getImageData(0, 0, vw, vh));
      if (exact) corners = exact.corners;
    } catch { /* keep the live corners */ }

    stop();
    // How the shot went, for the receipt's record: whether the shutter fired by itself, how long it took,
    // what the finder last said if it found nothing, and the corners it put down before anyone moved them.
    onShot?.(still, corners, { auto, ms: Math.round(performance.now() - startedAt), why: corners ? null : why,
                               found: corners ? corners.map((p) => ({ x: p.x / vw, y: p.y / vh })) : null });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
  }

  // The button takes the last outline seen, even one too far away to have fired by itself.
  return { stop, shoot: () => shoot(lastQuad) };
}

/* The same quad twice, within a fiftieth of the frame at every corner. Compared against
   the whole run of held readings, not just the one before, so a slow drift across the
   bench cannot creep past the test one small step at a time. */
function steady(held, quad, vw, vh) {
  if (!held.length) return false;
  const tolerance = STILL_TOLERANCE * Math.max(vw, vh);
  return held.every((old) => old.every((p, i) => Math.hypot(p.x - quad[i].x, p.y - quad[i].y) <= tolerance));
}

/* One missed reading is forgiven. On a white bench the live detector found a docket that
   never moved on 1 frame of 8, and a hold that restarts on every refusal never reaches six.
   Two misses in a row is the camera moving off the receipt, and that does restart it. A
   forgiven miss adds nothing to the count, so the shutter still waits for six real readings. */
export const MISSES_ALLOWED = 1;

export function nextHold(hold, quad, framed, vw, vh) {
  if (!framed) {
    return hold.quads.length && hold.misses < MISSES_ALLOWED
      ? { quads: hold.quads, misses: hold.misses + 1 }
      : { quads: [], misses: 0 };
  }
  return { quads: steady(hold.quads, quad, vw, vh) ? [...hold.quads, quad] : [quad], misses: 0 };
}

/* After this long with nothing found, say what to do about it. The shutter button takes the
   photograph anyway and opens the corners for dragging, and a darker surface gives the
   detector the brightness step a white bench does not. A refusal the finder can name gets its hint
   sooner, since it says exactly what to do. */
export const HINT_AFTER = 2000;
export const REASON_AFTER = 700;

/* `why` is what detectQuad reported for the frame when it took nothing; `quad` the docket in frame pixels
   when it took something. Every hint names the one thing to do. Before 2026-11-28 a docket running off
   the top and bottom was told to find a darker surface. */
export function hintFor(found, holding, waited = 0, why = null, quad = null) {
  if (!found) {
    if (why?.why === 'off' && waited >= REASON_AFTER) {
      const s = why.sides;
      if (s.includes('top') && s.includes('bottom')) return 'The receipt is longer than the picture. Move back until both ends show';
      if (s.includes('left') && s.includes('right')) return 'The receipt is wider than the picture. Move back a little';
      if (s.includes('top') || s.includes('bottom')) return `The receipt runs off the ${s.includes('top') ? 'top' : 'bottom'}. Move back or centre it`;
      return 'Part of the receipt is off the side. Centre it in the picture';
    }
    if (why?.why === 'big' && waited >= REASON_AFTER) return 'Too close. Move back a little';
    if (why?.why === 'small' && waited >= REASON_AFTER) return 'Too far away. Move closer';
    if (why?.why === 'patchy' && waited >= REASON_AFTER) return 'Lay the receipt flat with nothing on it';
    if (why?.why === 'dark' && waited >= REASON_AFTER) return 'Too dark. Move into better light, or tap the shutter';
    return waited >= HINT_AFTER
      ? "Can't find the edges. Put the receipt on something darker, or tap the shutter"
      : 'Position the receipt in view';
  }
  if (found.area > MAX_AREA * 0.9) return 'Move back a little';
  if (!framedEnough(found, quad)) {
    // A docket too long to get closer to without running off the ends: the button is the way.
    return quad && shape(quad).long >= 3.5 ? 'Long receipt: tap the shutter when it is all in view' : 'Move closer';
  }
  return holding > 1 ? 'Hold steady…' : 'Receipt found';
}

/* The outline, drawn over the preview. It fills as the hold builds, so the shutter going
   off is the end of something visible rather than a surprise. */
function draw(overlay, video, quad, progress) {
  const box = video.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(box.width * dpr), h = Math.round(box.height * dpr);
  if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; }
  const ctx = overlay.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  if (!quad) return;

  // object-fit: cover on the preview, so the video is cropped to the box before it is
  // scaled. Without matching that here the outline sits off the paper.
  const scale = Math.max(w / video.videoWidth, h / video.videoHeight);
  const ox = (w - video.videoWidth * scale) / 2;
  const oy = (h - video.videoHeight * scale) / 2;
  const at = (p) => [p.x * scale + ox, p.y * scale + oy];

  ctx.beginPath();
  ctx.moveTo(...at(quad[0]));
  for (const p of quad.slice(1)) ctx.lineTo(...at(p));
  ctx.closePath();
  ctx.fillStyle = `rgba(0,138,138,${0.10 + 0.22 * progress})`;
  ctx.fill();
  ctx.strokeStyle = '#00E0D0';
  ctx.lineWidth = (2 + 2 * progress) * dpr;
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.fillStyle = '#00E0D0';
  for (const p of quad) {
    const [x, y] = at(p);
    ctx.beginPath();
    ctx.arc(x, y, (4 + 3 * progress) * dpr, 0, Math.PI * 2);
    ctx.fill();
  }
}
