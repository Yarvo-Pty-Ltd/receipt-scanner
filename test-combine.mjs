// The combination of several OCR readings, run on text shaped like what the readers actually
// returned for the Bunnings docket and the benchmark's Mitre 10 docket.
//
//   node test-combine.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { combineReadings } from './public/combine.js';
import { parseReceipt } from './public/parse.js';
import { rowsFromBoxes } from './public/rows.js';

let n = 0, bad = 0;
const ok = (what, cond, detail = '') => {
  n++;
  console.log(cond ? `ok ${n} ${what}` : `NOT OK ${n} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!cond) bad++;
};
const combine = (texts) => combineReadings(texts.map((t) => parseReceipt(t, [])), texts);

/* ---------------------------------------------------------------- money */
{
  const r = combine([
    'Total $270.44\nGST INCLUDED IN THE TOTAL $24.50',
    'Total $270.44\nGST INCLUDED IN THE TOTAL $24.51',
    'Total $270.44\nGST INCLUDED IN THE TOTAL $24.58',
  ]);
  ok('the GST that agrees with the total beats readings that outnumber it', r.gst === 24.58, String(r.gst));
  ok('and the agreeing pair is not put up for checking', r.corroborated && !r.check.includes('gst'), r.check.join(','));
}
{
  const r = combine(['Total $270.44\nGST $24.50', 'Total $270.44\nGST $24.50']);
  ok('with no agreeing pair the most common figures stand', r.total === 270.44 && r.gst === 24.5, `${r.total} ${r.gst}`);
  ok('and both are put up for checking', r.check.includes('total') && r.check.includes('gst'), r.check.join(','));
}

{
  // Scan 4 of the Bunnings docket, Ethan's first phone test: Tesseract dropped the "2" off
  // $270.44, gutenye read it whole, and ppu-paddle-ocr read "Tota1" and found no total. One
  // vote each, and the reader listed first used to win.
  const r = combine([
    '5 @ SubTotal: 3 X $270.44\n. Total 70.44\nGST INCLUDED IN THE TOTAL B= $24.50\nPouerPass ) $270.44',
    '5@ SubTotal: $270.44\nTotal $270.44\nGST INCLUDED IN THE TOTAL $24.50\nPouerPass $270.44',
  ]);
  ok('a tied total goes to the amount printed most often across the readings', r.total === 270.44, String(r.total));
  ok('and a GST that does not agree with it is still put up for checking',
     r.check.includes('gst') && r.check.includes('total'), r.check.join(','));
}

/* ---------------------------------------------------------------- reference */
{
  const r = combine([
    'Invoice Nunber Details: 0103/01494662\nS0103 R14 P154 C222543 #014-94662-8103-2026-09-11',
    'Invoice Nunber Details: 6103/01494662\nSB103 R14 P154 C222543 #014-94662-8103-2026-09-11',
    'Invoice Nuaber Details: 0103/01494662\nS8103R14 P154 C222543 #014-94662-8103-2026-09-11',
  ]);
  ok('a reference misread by every reader is put right by the store number in the barcode line',
     r.reference === '8103/01494662', r.reference);
  ok('and it is put up for checking, since the readers disagreed', r.check.includes('reference'), r.check.join(','));
}
{
  const r = combine([
    'Docket: 8103-0088-2210\nSTORE 8103\nLANE 0103',
    'Docket: 8103-0088-2210\nSTORE 8103',
  ]);
  ok('a reference whose own number is printed elsewhere more often is kept', r.reference === '8103-0088-2210', r.reference);
}
{
  const r = combine(['Docket: 4471-0088-2210\nTILL 12', 'Docket: 4471-0088-2210']);
  ok('a reference nothing contradicts passes through', r.reference === '4471-0088-2210', r.reference);
}

/* ---------------------------------------------------------------- supplier */
{
  const r = combine(['MITRE LACKS CREEK\nTOTAL 1.00', 'MITRE1OSLACKSCREEK\nTOTAL 1.00', 'MITRE 10 SLACKS CREEK\nTOTAL 1.00']);
  ok('three different readings of a name settle on the one closest to the others', r.supplier === 'MITRE 10 SLACKS CREEK', r.supplier);
  ok('and a name the readers disagreed on is put up for checking', r.check.includes('supplier'), r.check.join(','));
}
{
  const r = combine(['MT GRAVATT\nABN 26 008 672 179', 'MT GRAVATT\nABN 26 008 672 175', 'ZUNNIN']);
  ok('a supplier named by a checksummed ABN beats any count of readings', r.supplier === 'Bunnings Warehouse' && r.abn === '26008672179',
     `${r.supplier} ${r.abn}`);
  ok('and is not put up for checking', !r.check.includes('supplier'), r.check.join(','));
}

/* ---------------------------------------------------------------- date and edges */
{
  const r = combine(['Fri 11/09/2026 07:17', 'Fri 11/09/2026 07:17', 'Fri 11/03/2026 07:17']);
  ok('the date most readers agree on is kept', r.date === '2026-09-11', r.date);
  ok('and it is still put up for checking', r.check.includes('date'), r.check.join(','));
  const timed = combine(['Fri 11/09/2026 07:17', 'Fri 11/09/2026 07:17', 'Fri 11/09/2026 07:47']);
  ok('the receipt time most readings agree on is kept', timed.time === '07:17', timed.time);
}
{
  const r = combine(['ACME HARDWARE\nTOTAL 110.00\nGST 10.00']);
  ok('a single reading passes through unchanged',
     r.supplier === 'ACME HARDWARE' && r.total === 110 && r.gst === 10 && r.corroborated, JSON.stringify(r));
  const none = combineReadings([], []);
  ok('no readings at all gives an empty reading, not an error', none.total === 0 && none.missing.includes('total'), JSON.stringify(none));
}

/* ---------------------------------------------------------------- rows */
{
  const box = (text, x, y, w, h, tilt = 0) => {
    const at = (px, py) => [px * Math.cos(tilt) - py * Math.sin(tilt), px * Math.sin(tilt) + py * Math.cos(tilt)];
    return { text, confidence: 90, points: [at(x, y), at(x + w, y), at(x + w, y + h), at(x, y + h)] };
  };
  const flat = rowsFromBoxes([box('96.40', 300, 10, 60, 20), box('TOTAL', 10, 12, 60, 20), box('3.60', 300, 40, 50, 20), box('CHANGE', 10, 42, 70, 20)]);
  ok('boxes on one printed line become one line of text, label first', flat.text === 'TOTAL 96.40\nCHANGE 3.60', flat.text);
  const turned = 9 * Math.PI / 180;
  const skew = rowsFromBoxes([box('TOTAL', 10, 100, 60, 20, turned), box('96.40', 300, 100, 60, 20, turned),
                              box('CHANGE', 10, 130, 70, 20, turned), box('3.60', 300, 130, 50, 20, turned)]);
  ok('on a docket photographed at 9 degrees the label still meets its own amount', skew.text === 'TOTAL 96.40\nCHANGE 3.60', skew.text);
}

/* ---------------------------------------------------------------- items and the store
   The 4 saved scans of the Mt Gravatt docket as Tesseract, gutenye and ppu-paddle-ocr read them, in
   the order serve.mjs --read runs them. */
{
  const fixtures = JSON.parse(readFileSync(new URL('./ocr-fixtures.json', import.meta.url), 'utf8'));
  const brief = (items) => items.map((i) => `${i.code} ${i.qty} x ${i.unit} = ${i.line}`).join(' | ');
  const WANT = '4892210181954 1 x 199 = 199 | 9312261107567 4 x 17.86 = 71.44';
  const scans = ['camera-app', 'scanner-1', 'scanner-2', 'scanner-3'];
  const got = scans.map((scan) => ({
    scan,
    r: combine(['tesseract', 'gutenye', 'ppu-small'].map((reader) => fixtures[`real-bunnings/${scan}/${reader}`].text)),
  }));
  const wrong = got.filter(({ r }) => brief(r.items) !== WANT).map(({ scan, r }) => `${scan}: ${brief(r.items)}`);
  ok(`each of the ${scans.length} real scans lists both items with the docket's quantities and amounts`, wrong.length === 0, wrong.join(' || '));
  ok('and describes each item as the docket does',
     got.every(({ r }) => /SURFACE CLEANER/.test(r.items[0]?.description ?? '') && /ULTRAPOST/.test(r.items[1]?.description ?? '')),
     got.map(({ r }) => r.items.map((i) => i.description).join(' / ')).join(' || '));
  ok('and items that add up to the total are not put up for checking', got.every(({ r }) => !r.check.includes('items')),
     got.map(({ r }) => r.check.join(',')).join(' | '));
  // Spacing aside: on the camera app photo only gutenye read a store, as MTGRAVATT.
  const stores = got.map(({ r }) => r.store);
  ok('and names the store MT GRAVATT on every scan', stores.every((s) => s.replace(/\s/g, '') === 'MTGRAVATT'), stores.join(' | '));
}
{
  // The phone's scan of 2026-09-14 14:08, top lines as Tesseract, gutenye and ppu-paddle-ocr read them.
  // "MT GRAVATT 7d" and "MT GRAVATT" tied as closest to the others, and the tie went to Tesseract.
  const r = combine([
    'EE a\nZAUNNINGS\n‘warehouse I\n\nMT GRAVATT 7d\nBUNNTNGS GROUP LTHITED\nABN 26 006 672 176 ) 3 J\nPh: (07) 3850 4100',
    'BUNNINGS\nWsarerncouuse\nMT GRAVATT\nBUNNINGS GROUP LIHITED\nABN 26008672 179\nPh: (07) 3850 4100\nFri 11/09/2026 07:17:23 AM',
    'BUNNINGS\nwareheuse A\nMT GRAVATT i2y\nBUNNINGS GROUP LIMITED\nABN 26 008 672 179 10\nPh: (07) 3850 4100 1\nFri 11/09/2026 07:17:23 AM',
  ]);
  ok("the phone's scan combines to the store MT GRAVATT, without the noise one reader put after it", r.store === 'MT GRAVATT', r.store);
}
{
  const r = combine(['4892210181954 SCREWS\n1 @ $5.00 $5.00\nTOTAL 5.00', '4892210161954 SCREWS\n1 @ $5.00 $5.00\nTOTAL 5.00']);
  ok('an item code only one reader read right is still listed once', r.items.length === 1 && r.items[0].code === '4892210181954',
     JSON.stringify(r.items));
  const none = combine(['892210181954 SCREWS\n1 @ $5.00 $5.00\nTOTAL 5.00']);
  ok('and an item no reader read a valid code for is left off, with the list put up for checking',
     none.items.length === 0 && none.check.includes('items'), `${JSON.stringify(none.items)} ${none.check}`);
}

console.log(bad ? `\ncombine FAILED: ${bad} of ${n}` : `\ncombine ok: ${n} of ${n}`);
assert.equal(bad, 0, `${bad} combine checks failed`);
