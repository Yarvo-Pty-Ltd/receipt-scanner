// The ink touch-up, on its own. It is a pure function over pixels, so it can be tested
// without a browser, a canvas or an image file: the fixtures below are built by hand so
// each one isolates a single property.
//
//   node test-enhance.mjs
import assert from 'node:assert/strict';
import { enhance, inkFraction, looksReadable, INK_MAX, TREATMENTS, textRuns } from './public/enhance.js';

let n = 0, bad = 0;
const ok = (what, cond, detail = '') => {
  n++;
  console.log(cond ? `ok ${n} ${what}` : `NOT OK ${n} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!cond) bad++;
};

/* Build an RGBA image from a function over x and y returning a grey level. */
function image(width, height, at) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = at(x, y);
      const i = (y * width + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

const greyAt = (result, x, y) => result.data[(y * result.width + x) * 4];

/* ---------------------------------------------------------------- degenerate input
   Every one of these arrives from a real camera at some point: a lens cap, a black frame
   in low light, a one pixel image from a broken capture. None may throw, because the page
   would lose the photograph. */
ok('null input is handled', enhance(null).changed === false);
ok('undefined input is handled', enhance(undefined).changed === false);
ok('an empty object is handled', enhance({}).changed === false);
ok('a 1x1 image is handled', enhance(image(1, 1, () => 128)).changed === false);
ok('a 2x2 image is handled', enhance(image(2, 2, () => 128)).changed === false);
ok('a truncated pixel buffer is handled',
   enhance({ data: new Uint8ClampedArray(8), width: 100, height: 100 }).changed === false);
ok('a blank white page is left alone', enhance(image(60, 60, () => 255)).changed === false);
ok('a black frame is left alone', enhance(image(60, 60, () => 0)).changed === false);
ok('a single flat colour is left alone', enhance(image(60, 60, () => 97)).changed === false);
ok('and a flat image is returned unchanged rather than empty',
   enhance(image(60, 60, () => 97)).data.length === 60 * 60 * 4);

/* ---------------------------------------------------------------- output shape */
{
  const r = enhance(image(80, 60, (x, y) => (y % 9 === 0 ? 40 : 240)));
  ok('the output is RGBA of the right size', r.data.length === 80 * 60 * 4);
  ok('the dimensions are carried through', r.width === 80 && r.height === 60);
  ok('every pixel is fully opaque', [...Array(80 * 60).keys()].every((p) => r.data[p * 4 + 3] === 255));
  ok('the output is grey, not tinted',
     [...Array(80 * 60).keys()].every((p) => r.data[p * 4] === r.data[p * 4 + 1] && r.data[p * 4 + 1] === r.data[p * 4 + 2]));
  ok('it reports that it changed the image', r.changed === true);
}

/* ---------------------------------------------------------------- the actual job
   A shadow across the page: paper on the left is bright, paper on the right is dark, and
   the ink on the right is darker still. A single global cutoff cannot serve both halves,
   which is the whole reason this function exists. */
{
  const W = 240, H = 120;
  const lit = (x) => 250 - (x / W) * 170;            // paper falls from 250 to 80
  const shadowed = image(W, H, (x, y) => {
    const paper = lit(x);
    const isInk = y % 12 >= 4 && y % 12 <= 6;        // horizontal bars of print
    return isInk ? paper * 0.55 : paper;
  });

  const before = { left: greyAt({ data: shadowed.data, width: W }, 20, 0), right: greyAt({ data: shadowed.data, width: W }, 220, 0) };
  ok('the fixture really is unevenly lit', before.left - before.right > 100,
     `${before.left} on the left, ${before.right} on the right`);

  const r = enhance(shadowed);
  const paperLeft = greyAt(r, 20, 0);
  const paperRight = greyAt(r, 220, 0);
  ok('after the touch-up the paper reads the same on both sides',
     Math.abs(paperLeft - paperRight) < 40, `${paperLeft} against ${paperRight}`);

  const inkLeft = greyAt(r, 20, 5);
  const inkRight = greyAt(r, 220, 5);
  ok('the ink on the bright side is still darker than its paper', paperLeft - inkLeft > 30,
     `paper ${paperLeft}, ink ${inkLeft}`);
  ok('and the ink on the shadowed side is too, which is what a global cutoff loses',
     paperRight - inkRight > 30, `paper ${paperRight}, ink ${inkRight}`);
}

/* ---------------------------------------------------------------- faint ink survives
   The reason this is not a threshold. On a faded docket the ink is barely darker than the
   paper; a hard cutoff drops it, and the benchmark showed that costing five of six fields
   on three separate receipts. */
{
  const W = 200, H = 100;
  const faint = image(W, H, (x, y) => (y % 10 >= 4 && y % 10 <= 5 ? 196 : 214));
  const r = enhance(faint);
  const paper = greyAt(r, 100, 0);
  const ink = greyAt(r, 100, 4);
  ok('faint ink is still present after the touch-up', ink < paper, `ink ${ink}, paper ${paper}`);
  ok('and the contrast between them has been widened, not flattened',
     paper - ink > 18, `separation ${paper - ink} from an original 18`);
  ok('and it did not become a solid block', inkFraction(r) < 0.9, String(inkFraction(r)));
}

/* ---------------------------------------------------------------- guards */
{
  const r = enhance(image(80, 80, (x, y) => (y % 10 === 0 ? 30 : 245)));
  ok('a normal page is judged readable', looksReadable(r));
  ok('ink is a small share of a receipt', inkFraction(r) < 0.5, String(inkFraction(r)));
  ok('an unchanged image is never called readable', looksReadable(enhance(image(40, 40, () => 200))) === false);
  ok('the ink ceiling is a fraction, not a percentage', INK_MAX > 0 && INK_MAX < 1);
}

/* ---------------------------------------------------------------- determinism
   The benchmark and the phone must get the same answer from the same photograph. */
{
  const pattern = image(120, 90, (x, y) => ((x * 7 + y * 13) % 251));
  const a = enhance(pattern), b = enhance(pattern);
  ok('the same image gives the same result every time',
     Buffer.from(a.data).equals(Buffer.from(b.data)));
  ok('and the input is not modified in place',
     pattern.data[0] === 0 && pattern.data[4] === 7);
}

/* ---------------------------------------------------------------- size
   A phone photograph is a few megapixels. This has to finish while somebody is holding
   the phone, not eventually. */
{
  const big = image(1200, 1600, (x, y) => (y % 14 < 3 ? 60 : 235));
  const started = Date.now();
  const r = enhance(big);
  const ms = Date.now() - started;
  ok('a two megapixel image is handled', r.changed === true);
  ok(`and finishes quickly (${ms} ms)`, ms < 4000, `${ms} ms`);
}

/* ---------------------------------------------------------------- the ladder
   No single gain served every receipt. The gentle one leaves a sun-blown header
   unreadable; the strong one recovers it and, on a creased docket, amplifies the creases
   into something the recogniser reads as print. Sweeping for one compromise value topped
   out at 76 of 78 on the benchmark. Trying them in order and stopping on the first
   complete reading reached 78. */
{
  ok('there is more than one treatment to try', TREATMENTS.length >= 2, String(TREATMENTS.length));
  ok('each one is named, so a reading can say which produced it',
     TREATMENTS.every((t) => typeof t.name === 'string' && t.name.length > 0));
  ok('and they are ordered gentlest first',
     TREATMENTS.every((t, i) => i === 0 || t.targetContrast >= TREATMENTS[i - 1].targetContrast),
     TREATMENTS.map((t) => t.targetContrast).join(' then '));

  /* The gain has to be measured on an image with TWO regions of different contrast,
     because that is the only case where it can do anything. On a uniformly crushed
     fixture the global stretch afterwards restores the separation on its own, and every
     setting from 5 to 120 lands within six levels of the others — an earlier version of
     this test compared a single-region image and was measuring nothing.

     So: the left half prints normally, the right half is crushed the way sun on the paper
     crushes it. One global curve cannot serve both, which is what the local gain is for. */
  const W = 300, H = 120;
  const twoRegions = image(W, H, (x, y) => {
    const isInk = y % 10 >= 4 && y % 10 <= 5;
    return x < W / 2
      ? (isInk ? 40 : 250)      // normal print
      : (isInk ? 240 : 252);    // the same print with its contrast crushed
  });
  const crushedSeparation = (t) => {
    const r = enhance(twoRegions, t);
    return greyAt(r, 230, 0) - greyAt(r, 230, 4);
  };
  const gentle = crushedSeparation(TREATMENTS[0]);
  const hard = crushedSeparation(TREATMENTS[TREATMENTS.length - 1]);

  ok('the crushed half starts nearly unreadable', 252 - 240 === 12);
  ok('the gentle treatment already lifts it well clear of that', gentle > 40,
     `${gentle} levels of separation`);
  ok('and the stronger one lifts it further still', hard > gentle,
     `${gentle} gently against ${hard} hard`);
  ok('neither inverts it, so ink stays darker than paper', gentle > 0 && hard > 0);
  ok('and the normal half is not wrecked to achieve it',
     (() => { const r = enhance(twoRegions, TREATMENTS[TREATMENTS.length - 1]);
              return greyAt(r, 70, 0) - greyAt(r, 70, 4) > 40; })());

  ok('calling it with no options uses the gentle default',
     enhance(twoRegions).data.length === enhance(twoRegions, TREATMENTS[0]).data.length
     && Buffer.from(enhance(twoRegions).data).equals(Buffer.from(enhance(twoRegions, TREATMENTS[0]).data)));
}

/* ================================================================ textRuns
   A built page of print: lines of word-sized blocks with paper between the lines. The bench has the real
   pages (bench.mjs --scan --turned); this pins the rule down on input that isolates it. */
{
  const word = (x) => (Math.floor(x / 9) * 7919) % 5 !== 0 && x % 9 < 7;          // runs of letters, gaps between words
  const across = (x, y) => (y % 40 >= 12 && y % 40 < 26 && x > 30 && x < 330 && word(x) ? 30 : 238);
  const page = image(360, 500, across);
  ok('textRuns: lines of print running across read as across', textRuns(page) === 'across', textRuns(page));
  ok('textRuns: the same page on its side reads as down', textRuns(image(500, 360, (x, y) => across(y, x))) === 'down');
  ok('textRuns: a blank sheet says nothing', textRuns(image(360, 500, () => 238)) === null);
  const t = (12 * Math.PI) / 180;
  const tilted = image(360, 500, (x, y) => across(x * Math.cos(t) + y * Math.sin(t) - 60, -x * Math.sin(t) + y * Math.cos(t) + 60));
  ok('textRuns: a page tilted 12 degrees, where no row is clear, is left alone', textRuns(tilted) === null, textRuns(tilted));
}

console.log(bad ? `\nenhance FAILED: ${bad} of ${n}` : `\nenhance ok: ${n} of ${n}`);
assert.equal(bad, 0, `${bad} enhance checks failed`);
