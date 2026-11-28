// Touch up the ink on a photographed receipt so the print is legible.
//
// A pure function over raw RGBA pixels. The browser hands it an ImageData from a canvas;
// the benchmark hands it a decoded PNG in Node. Both run this exact code, so a score
// measured on the bench is a score the phone will get.
//
// WHAT THIS DOES, AND WHY IT IS NOT A THRESHOLD
//
// The obvious treatment is adaptive thresholding: decide ink or paper per pixel against
// the average of its neighbourhood, and hand the recogniser clean black on white. That was
// written first and measured, and it was worse overall — 56 of 78 fields against a
// baseline of 70. Per receipt:
//
//   shadow across the docket   2/6 -> 6/6      the illumination fix works
//   photographed in low light  5/6 -> 6/6
//   faded thermal              6/6 -> 1/6      a hard cutoff destroys faint ink
//   severely faded             6/6 -> 2/6
//   out of focus               6/6 -> 1/6      and chops the soft edges of blurred glyphs
//
// The lesson is that the illumination and the legibility are different problems. On a
// faded docket the ink is only slightly darker than the paper, so any cutoff either drops
// strokes or fragments them, and Tesseract reads the surviving fragments as other letters.
// It wants the grey gradations, not a decision made for it.
//
// So this flattens the lighting and leaves the greys alone. Two steps:
//
//   1. Flat field. Divide each pixel by the average of the region around it. Paper goes to
//      white wherever it sits in the frame, so a shadow or a patch of glare stops mattering,
//      while ink keeps its depth relative to the paper beside it.
//   2. Global stretch. With the lighting now even, one contrast curve over the whole image
//      is safe, and that is what lifts faint ink. Percentile ends, so a single black speck
//      or blown highlight cannot set the range.

/* The window is a fraction of the image width: wide enough to contain both ink and paper,
   narrow enough that a shadow edge does not sit inside it. */
const WINDOW_FRACTION = 8;

/* Where paper should land after flat fielding. Below 255 on purpose, so the stretch that
   follows has headroom and does not clip the paper into the ink. */
const PAPER_LEVEL = 235;

/* Percentile ends for the stretch. The dark end is low because ink is a small share of a
   receipt: reach further in and the curve starts on paper texture instead of print. */
const DARK_PERCENTILE = 0.004;
const LIGHT_PERCENTILE = 0.60;

/* The local spread below which a region counts as crushed by glare or dimness, and has
   its ink depth scaled up to compensate.

   Deliberately low. Swept against the benchmark at 14, 18, 22, 26 and 46, which scored
   76, 73, 76, 75 and 75 of 78. Only 14 came back with no receipt worse than the baseline.
   The higher values start boosting regions that were never crushed, and on a creased
   docket that means amplifying the creases and on a soft one the blur, both of which the
   recogniser then reads as print. Boost only what is genuinely flat. */
const TARGET_CONTRAST = 14;

/* The ceiling on that scaling. Unbounded, it turns paper grain into speckle the
   recogniser reads as punctuation. */
const MAX_GAIN = 6;

/* Below this spread there is nothing to stretch, and pushing it only amplifies noise. */
const FLAT_REGION_RANGE = 12;

/* Rec. 601 luma. Receipt ink is neutral, so any sensible weighting works, but this matches
   what every other imaging tool means by grayscale. */
const luma = (r, g, b) => (r * 299 + g * 587 + b * 114) / 1000;

/**
 * @param {{data: Uint8ClampedArray|Buffer, width: number, height: number}} image RGBA
 * @returns {{data: Uint8ClampedArray, width: number, height: number, changed: boolean, range: number}}
 */
export function enhance(image, options = {}) {
  const width = image?.width | 0;
  const height = image?.height | 0;
  const src = image?.data;

  // A degenerate image is handed straight back rather than crashing the capture. The page
  // falls back to the untouched photo, which is always better than no photo.
  if (!src || width < 3 || height < 3 || src.length < width * height * 4) {
    return { data: src ?? new Uint8ClampedArray(0), width, height, changed: false, range: 0 };
  }

  const targetContrast = options.targetContrast ?? TARGET_CONTRAST;

  const pixels = width * height;
  const gray = new Float64Array(pixels);
  let min = 255, max = 0;
  for (let i = 0, p = 0; p < pixels; p++, i += 4) {
    const v = luma(src[i], src[i + 1], src[i + 2]);
    gray[p] = v;
    if (v < min) min = v;
    if (v > max) max = v;
  }

  // A blank or single-colour image has no ink to find.
  if (max - min < FLAT_REGION_RANGE) {
    return { data: Uint8ClampedArray.from(src), width, height, changed: false, range: max - min };
  }

  /* Integral image with a row and column of padding, so the window lookup needs no bounds
     test in the inner loop. Float64 because a large image of white sums past 2^32. */
  const integral = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      rowSum += gray[y * width + x];
      integral[(y + 1) * (width + 1) + (x + 1)] = integral[y * (width + 1) + (x + 1)] + rowSum;
    }
  }

  const half = Math.max(2, Math.floor(width / WINDOW_FRACTION / 2));

  /* Squares as well as values, so the same window lookup yields a local standard
     deviation. That is what step 1b needs, and it costs one more pass. */
  const squares = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      const v = gray[y * width + x];
      rowSum += v * v;
      squares[(y + 1) * (width + 1) + (x + 1)] = squares[y * (width + 1) + (x + 1)] + rowSum;
    }
  }

  /* ---- step 1: flat field, and a local gain where the contrast is crushed --
     Evening out the brightness is not enough on its own. Sun on the paper compresses a
     region's whole range: on the benchmark's glare receipt the ink under the highlight
     sits about fifteen levels below the paper, where the same print elsewhere sits two
     hundred below. Flat fielding moves that region to the right brightness and leaves it
     just as flat, and fifteen levels is not enough for the recogniser.

     So the ink depth is scaled by how much local contrast the region has lost. The gain
     only ever boosts, never cuts, and it is capped, because an unbounded gain turns the
     grain of blank paper into speckle that reads as punctuation. Paper is unaffected by
     construction: it sits at the local mean, so there is no depth to scale. */
  const flat = new Float64Array(pixels);
  const histogram = new Uint32Array(256);

  for (let y = 0; y < height; y++) {
    const y0 = y - half < 0 ? 0 : y - half;
    const y1 = y + half >= height ? height - 1 : y + half;
    for (let x = 0; x < width; x++) {
      const x0 = x - half < 0 ? 0 : x - half;
      const x1 = x + half >= width ? width - 1 : x + half;

      const count = (x1 - x0 + 1) * (y1 - y0 + 1);
      const window = (a) => a[(y1 + 1) * (width + 1) + (x1 + 1)]
                          - a[y0 * (width + 1) + (x1 + 1)]
                          - a[(y1 + 1) * (width + 1) + x0]
                          + a[y0 * (width + 1) + x0];

      const localMean = window(integral) / count;
      const variance = window(squares) / count - localMean * localMean;
      const localStd = variance > 0 ? Math.sqrt(variance) : 0;

      const p = y * width + x;
      // Guard the divide: a genuinely black region has a mean near zero.
      const levelled = localMean < 1 ? 0 : (gray[p] / localMean) * PAPER_LEVEL;

      let gain = localStd < 0.5 ? 1 : targetContrast / localStd;
      if (gain < 1) gain = 1;
      if (gain > MAX_GAIN) gain = MAX_GAIN;

      const deepened = PAPER_LEVEL - (PAPER_LEVEL - levelled) * gain;
      const clamped = deepened < 0 ? 0 : deepened > 255 ? 255 : deepened;
      flat[p] = clamped;
      histogram[clamped | 0]++;
    }
  }

  /* ---- step 2: global stretch -------------------------------------------- */
  // Percentile ends rather than the extremes, so one dark speck cannot set the curve.
  let low = 0, high = 255, seen = 0;
  const darkAt = pixels * DARK_PERCENTILE;
  const lightAt = pixels * LIGHT_PERCENTILE;
  for (let v = 0; v < 256; v++) {
    seen += histogram[v];
    if (seen >= darkAt) { low = v; break; }
  }
  seen = 0;
  for (let v = 0; v < 256; v++) {
    seen += histogram[v];
    if (seen >= lightAt) { high = v; break; }
  }
  if (high - low < 8) { low = 0; high = 255; }   // nothing to stretch, pass it through

  const scale = 255 / (high - low);
  const out = new Uint8ClampedArray(pixels * 4);
  for (let p = 0, i = 0; p < pixels; p++, i += 4) {
    const v = (flat[p] - low) * scale;
    const value = v < 0 ? 0 : v > 255 ? 255 : v;
    out[i] = out[i + 1] = out[i + 2] = value;
    out[i + 3] = 255;
  }

  return { data: out, width, height, changed: true, range: max - min };
}

/* How much of the result is dark. Used only as a sanity check: a treatment that turned the
   page to soot has gone wrong, and the original photograph is the better input. */
export function inkFraction(result) {
  const { data, width, height } = result;
  if (!data?.length) return 0;
  let dark = 0;
  for (let i = 0; i < width * height * 4; i += 4) if (data[i] < 96) dark++;
  return dark / (width * height);
}

export const INK_MAX = 0.62;

export function looksReadable(result) {
  return Boolean(result.changed) && inkFraction(result) <= INK_MAX;
}

/* The ladder the reader climbs.

   One setting could not serve every receipt. The gentle gain leaves a sun-blown header
   unreadable; the strong one recovers it and, on a creased or soft docket, amplifies the
   creases and the blur into something the recogniser reads as print. Sweeping for a single
   compromise gave 76 of 78 at best.

   So the caller tries them in order and stops as soon as a reading comes back complete,
   then falls back to the untouched photograph if none did. Most receipts are finished by
   the first rung, so the extra passes are paid only on the ones that need them. */
export const TREATMENTS = [
  { name: 'touched up', targetContrast: TARGET_CONTRAST },
  { name: 'touched up hard', targetContrast: 46 },
];

/* Which way the print runs: 'across' for a page the right way up or upside down, 'down' for one on its
   side, null when the page does not say. A landscape A4 invoice shot with the phone turned, or turned on
   the desk to fill an upright frame, reaches the reader on its side, and Tesseract reads nothing off that.

   Lines of print leave empty rows of paper between them and almost no empty columns, so whichever of the
   two has more empty runs is the gap between lines. Measured on the 15 bench receipts photographed and
   cut out, then touched up: empty rows less empty columns came to +0.29 to +0.73 upright and -0.29 to -0.74
   on the side. On two of them read flat, turned in CSS by 9 and 12 degrees, it came to 0.02, because a
   tilted line of print leaves no row empty: under TURN_MARGIN the answer is null and the page is left as it
   was. Which of the two sides is the top the pixels do not say; the reader's confidence does (app.js). */
const TURN_MARGIN = 0.15;
const TURN_WORK = 600;

/* The reader's mean confidence below which a page may be the wrong way up, and the other way is read too.
   On the 15 bench pages cut out of a photograph and touched up, upright read 74 to 94 and every wrong
   quarter turn 28 to 50. */
export const UPRIGHT_CONFIDENCE = 60;

export function textRuns(image) {
  const { data, width, height } = image;
  if (!data?.length || !width || !height) return null;
  const scale = Math.min(1, TURN_WORK / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const gray = new Uint8Array(w * h);
  const hist = new Uint32Array(256);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(height - 1, Math.floor(y / scale));
    for (let x = 0; x < w; x++) {
      const i = (sy * width + Math.min(width - 1, Math.floor(x / scale))) * 4;
      const v = luma(data[i], data[i + 1], data[i + 2]) | 0;
      gray[y * w + x] = v;
      hist[v]++;
    }
  }
  const level = (share) => { let n = 0; for (let v = 0; v < 256; v++) { n += hist[v]; if (n >= share * w * h) return v; } return 255; };
  const paper = level(0.9), dark = level(0.02);
  if (paper - dark < FLAT_REGION_RANGE * 3) return null;   // nothing printed to go on
  const cut = (paper + dark) / 2;

  // A twentieth in from each side, so the paper's own edge and what lies around it are not counted.
  const x0 = Math.round(w * 0.05), x1 = Math.round(w * 0.95), y0 = Math.round(h * 0.05), y1 = Math.round(h * 0.95);
  const rows = new Uint32Array(h), cols = new Uint32Array(w);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (gray[y * w + x] < cut) { rows[y]++; cols[x]++; }
  const empty = (counts, a, b) => {
    let most = 0;
    for (let i = a; i < b; i++) most = Math.max(most, counts[i]);
    let n = 0;
    for (let i = a; i < b; i++) if (counts[i] <= most * 0.03) n++;
    return n / Math.max(1, b - a);
  };
  const lean = empty(rows, y0, y1) - empty(cols, x0, x1);
  return lean > TURN_MARGIN ? 'across' : lean < -TURN_MARGIN ? 'down' : null;
}
