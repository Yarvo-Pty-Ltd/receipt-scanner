// Self-check for the field logic. Everything here is arithmetic on a receipt, so it
// runs with no network, no key and no browser: `node test.mjs`.
import assert from 'node:assert/strict';
import { validAbn, validEan, formatAbn, checkGst, checkDate, money, auDate,
         validateSubmission, docketCategory, CATEGORIES, PAYMENTS } from './public/checks.js';

let checks = 0;
const is = (actual, expected, what) => { assert.deepEqual(actual, expected, what); checks++; };

/* ---------------------------------------------------------------- ABN */
// Both of these are real and in use: Yarvo Pools, and Bunnings on a docket.
// If the checksum is ever broken, these two fail first.
is(validAbn('96 685 754 394'), true, 'Yarvo Pools ABN validates');
is(validAbn('96685754394'), true, 'the same ABN validates unspaced');
is(validAbn('26 008 672 179'), true, 'Bunnings Group ABN validates');
is(validAbn('51 824 753 556'), true, 'the ATO worked example validates');

// Every single-digit corruption of a valid ABN must fail, which is the whole point of
// running the checksum on something a model read off a photograph.
const good = '96685754394';
let caught = 0;
for (let i = 0; i < 11; i++) {
  for (let d = 0; d <= 9; d++) {
    if (Number(good[i]) === d) continue;
    const bad = good.slice(0, i) + d + good.slice(i + 1);
    if (!validAbn(bad)) caught++;
  }
}
is(caught, 99, 'all 99 single-digit misreads of the Yarvo ABN are caught');

is(validAbn('9668575439'), false, 'ten digits is not an ABN');
is(validAbn('966857543940'), false, 'twelve digits is not an ABN');
is(validAbn(''), false, 'an empty string is not an ABN');
is(validAbn(null), false, 'null is not an ABN');
is(validAbn('96685754a94'), false, 'a letter is not an ABN');
is(formatAbn('96685754394'), '96 685 754 394', 'an ABN prints in 2-3-3-3');
is(formatAbn('nope'), 'nope', 'a non-ABN prints back unchanged');

/* ---------------------------------------------------------------- product codes */
// The two EAN-13 codes on the Mt Gravatt Bunnings docket of 2026-09-11.
is(validEan('4892210181954'), true, 'the Ryobi surface cleaner code validates');
is(validEan('9312261107567'), true, 'the Ultrapost code validates');
const ean = '4892210181954';
let eanCaught = 0;
for (let i = 0; i < 13; i++) {
  for (let d = 0; d <= 9; d++) {
    if (Number(ean[i]) === d) continue;
    if (!validEan(ean.slice(0, i) + d + ean.slice(i + 1))) eanCaught++;
  }
}
is(eanCaught, 117, 'all 117 single-digit misreads of a product code are caught');
is(validEan('4892210161954'), false, 'the misread Tesseract and RapidOCR returned is caught');
is(validEan('892210181954'), false, 'twelve digits is not an EAN-13');
is(validEan(null), false, 'null is not a product code');
is(validEan('48922101819a4'), false, 'a letter is not a product code');

/* ---------------------------------------------------------------- GST */
// $110.00 GST inclusive carries exactly $10.00.
is(checkGst(110, 10).level, 'ok', 'GST of exactly 1/11 passes');
is(checkGst(184.20, 16.75).level, 'ok', 'a real hardware docket passes inside rounding');
is(checkGst(110, 11).level, 'error', 'GST above 1/11 of the total is impossible');
is(checkGst(110, 110).level, 'error', 'GST equal to the total is impossible');
// The case that matters: a servo docket with a pie on it carries less than 1/11, and
// flagging that as an error would train the crew to click past every warning.
is(checkGst(110, 4).level, 'note', 'GST below 1/11 is a note, not an error');
is(checkGst(110, 0).level, 'note', 'a GST-free receipt is a note, not an error');
is(checkGst(0, 0).level, 'error', 'a zero total is an error');
is(checkGst(-5, 0).level, 'error', 'a negative total is an error');
is(checkGst(110, -1).level, 'error', 'negative GST is an error');
is(checkGst('abc', 1).level, 'error', 'an unreadable total is an error');
is(checkGst(110, 'abc').level, 'error', 'unreadable GST is an error');
is(checkGst('110', '10').level, 'ok', 'figures arriving as strings still pass');
// The Yarrabilba Coles docket: 27.10 with 1.95 GST, the water GST free, the other four lines marked taxable.
const coles = [5.60, 0.30, 4.60, 4.60, 12.00].map((line, i) => ({ line, taxable: i > 0 }));
is(checkGst(27.10, 1.95, coles).level, 'ok', 'GST that the marked taxable lines account for passes with no note');
is(checkGst(27.10, 1.95, coles.map((c, i) => (i === 3 ? { ...c, taxable: false } : c))).level, 'ok', 'and still with one mark lost to the scan');
is(checkGst(27.10, 1.46, coles).level, 'note', 'a GST the taxable lines do not account for is still a note');
is(/marked taxable come to 21\.50/.test(checkGst(27.10, 1.46, coles).message), true, 'and the note says what the taxable lines come to');
is(checkGst(27.10, 1.95, coles.map((c) => ({ ...c, taxable: false }))).level, 'note', 'a docket that marks nothing keeps the plain note');
is(checkGst(27.10, 1.95, coles.slice(1)).level, 'note', 'lines that do not add up to the total explain nothing');

/* ---------------------------------------------------------------- dates */
const today = new Date('2026-09-03T00:00:00Z');
is(checkDate('2026-09-03', today).level, 'ok', 'today passes');
is(checkDate('2026-08-19', today).level, 'ok', 'a fortnight ago passes');
is(checkDate('2026-09-04', today).level, 'error', 'tomorrow is a misread');
is(checkDate('2027-03-09', today).level, 'error', 'a swapped day and month landing in the future is caught');
is(checkDate('2025-01-04', today).level, 'note', 'a receipt over a year old is a note');
is(checkDate('2026-02-30', today).level, 'error', '30 February is not a date');
is(checkDate('2026-13-01', today).level, 'error', 'month 13 is not a date');
is(checkDate('03/09/2026', today).level, 'error', 'a non-ISO date is rejected');
is(checkDate('', today).level, 'error', 'a missing date is rejected');
is(checkDate(null, today).level, 'error', 'a null date is rejected');

/* ---------------------------------------------------------------- formatting */
is(money(184.2), '184.20', 'money pads to two places');
is(money('184.205'), '184.21', 'money rounds to two places');
is(money('abc'), '', 'money of a non-number is empty');
is(auDate('2026-09-03'), '03/09/2026', 'dates print day first, as on the invoices');
is(auDate('nope'), 'nope', 'a non-date prints back unchanged');

/* ---------------------------------------------------------------- submission */
const valid = {
  supplier: 'Bunnings Warehouse', date: '2026-08-19', reference: 'T-4471',
  total: '184.20', gst: '16.75', abn: '96685754394',
  purchasedBy: 'Sam Crew', payment: 'PowerPass Card', category: 'Materials',
  job: 'Burleigh Heads', note: '',
};
is(validateSubmission(valid).ok, true, 'a complete receipt passes');
is(validateSubmission({ ...valid, abn: '' }).ok, true, 'a receipt with no ABN passes');
is(validateSubmission({ ...valid, abn: '96685754393' }).ok, false, 'a misread ABN is blocked');
is(validateSubmission({ ...valid, supplier: '  ' }).ok, false, 'a blank supplier is blocked');
is(validateSubmission({ ...valid, purchasedBy: '' }).ok, false, 'an unsigned receipt is blocked');
is(validateSubmission({ ...valid, otherSender: true, sentBy: '' }).ok, false, 'a ticked sender with no name is blocked');
is(validateSubmission({ ...valid, otherSender: true, sentBy: 'Alex Crew' }).ok, true, 'a ticked sender with a name passes');
is(validateSubmission({ ...valid, otherSender: false, sentBy: '' }).ok, true, 'Sent by is not asked for when the tick is off');
is(validateSubmission({ ...valid, payment: 'Card' }).ok, false, 'the old Card option is no longer accepted');
is(validateSubmission({ ...valid, time: '07:17' }).ok, true, 'a receipt time passes');
is(validateSubmission({ ...valid, time: '7:17pm' }).ok, false, 'a time not in 24 hour HH:MM is blocked');
is(validateSubmission({ ...valid, category: 'Bribes' }).ok, false, 'an invented category is blocked');
is(validateSubmission({ ...valid, payment: 'Crypto' }).ok, false, 'an invented payment method is blocked');
is(validateSubmission({ ...valid, gst: '99' }).ok, false, 'impossible GST is blocked');
is(validateSubmission({ ...valid, date: '2030-01-01' }).ok, false, 'a future date is blocked');
is(validateSubmission({ ...valid, job: '' }).ok, true, 'the job is optional');
is(validateSubmission({}).ok, false, 'an empty submission is blocked');
is(validateSubmission(null).ok, false, 'a null submission is blocked');
is(validateSubmission(undefined).ok, false, 'an undefined submission is blocked');

// The one that would go wrong silently: a receipt whose GST is legitimately low must
// still send, carrying its note rather than an error.
const servo = { ...valid, supplier: 'Ampol Foodary', total: '96.40', gst: '7.20' };
const checked = validateSubmission(servo);
is(checked.ok, true, 'a part GST-free receipt still sends');
is(checked.notes.length, 1, 'and it carries a note saying why the GST looks light');

is(CATEGORIES.length > 0 && CATEGORIES.every((c) => typeof c === 'string'), true, 'categories are strings');
is(PAYMENTS.join(' | '), 'PowerPass Card | Yarvo Pools Card | Yarvo Landscaping Card', 'the payment methods are the three company cards');

/* ---------------------------------------------------------------- categories per item
   Asked for on 2026-09-14: a docket with item lines takes its category from its items. Food and Bulk
   Landscaping Supplies joined the list, and Fuel, Subcontractor and Freight left it. */
is(CATEGORIES.join(' | '), 'Materials | Tools | Hire | Consumables | Food | Bulk Landscaping Supplies | Other', 'the categories as of 2026-09-14');
is(validateSubmission({ ...valid, category: 'Fuel' }).ok, false, 'Fuel is no longer a category');
is(validateSubmission({ ...valid, category: 'Food' }).ok, true, 'Food is a category');
is(docketCategory([{ category: 'Tools' }, { category: 'Tools' }]), 'Tools', 'items all in one category give the docket that category');
is(docketCategory([{ category: 'Tools' }, { category: 'Materials' }]), 'Mixed', 'items in more than one category make the docket Mixed');
is(docketCategory([{ category: 'Tools' }, { category: '' }]), '', 'an item still without a category leaves the docket without one');
is(docketCategory([]), '', 'no items gives no docket category');
const item = { code: '4892210181954', description: 'OUTDOOR SURFACE CLEANER RYOBI', qty: 1, unit: 199, line: 199, category: 'Tools' };
const itemised = { ...valid, category: 'Mixed', items: [item, { ...item, code: '9312261107567', category: 'Materials' }] };
is(validateSubmission(itemised).ok, true, 'a Mixed docket whose items each carry a category passes');
is(validateSubmission({ ...itemised, category: '', items: [item, { ...item, code: '9312261107567', category: '' }] })
  .errors.some((e) => /^Item 2 .*needs a category/.test(e)), true, 'an item with no category is blocked, by its number');
is(validateSubmission({ ...itemised, category: 'Snacks', items: [{ ...item, category: 'Snacks' }] }).ok, false, 'an item category not on the list is blocked');
is(validateSubmission({ ...itemised, category: 'Tools' }).ok, false, 'a docket category that disagrees with its items is blocked');
is(validateSubmission({ ...valid, category: 'Mixed' }).ok, false, 'Mixed is refused on a docket with no items');
is(validateSubmission({ ...valid, category: 'Tools', items: [{ ...item, code: '4892210181955' }] }).ok, false, 'an item code that fails its check digit is blocked');

is(validateSubmission({ ...valid, total: '27.10', gst: '1.95', category: 'Food',
  items: coles.map((c) => ({ ...c, description: 'X', qty: 1, unit: c.line, category: 'Food' })) }).notes.length, 0,
  'the form raises no GST note on that docket');

console.log(`all ${checks} checks passed`);
