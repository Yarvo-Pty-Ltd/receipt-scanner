// Several OCR readings of one receipt into one set of fields.
//
// A pure function, like parse.js: each reader's parsed fields and raw text in, one reading out,
// in the shape parseReceipt returns so the review screen takes either. Per field, a value that
// a check stands behind beats a value that more readers agree on.
//
// Measured on four scans of one crumpled Bunnings docket: the best single reader got 17 of 24
// fields, and gutenye (PaddleOCR v4), ppu-paddle-ocr (v6 small) and Tesseract combined this way
// got 24 of 24, with 78 of 78 on the 13 benchmark receipts.
import { settleItems } from './parse.js';
import { checkGst } from './checks.js';

const WHY_DATE = 'Nothing on a receipt checks its date, so read this one off the paper.';
const WHY_MONEY = 'The total and the GST do not agree, so one of them was misread.';

/* The most frequent value; the first one seen wins a tie. */
function vote(values, key = (v) => v) {
  const counts = new Map();
  for (const v of values) {
    const k = key(v);
    const entry = counts.get(k) ?? { v, n: 0 };
    entry.n++;
    counts.set(k, entry);
  }
  let best = null;
  for (const entry of counts.values()) if (!best || entry.n > best.n) best = entry;
  return best?.v;
}

/* Edit distance, for telling which of several readings of a name the others sit closest to. */
function distance(a, b) {
  const row = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

const nameKey = (s) => s.toUpperCase().replace(/\s+/g, '');

/* A supplier name read differently by every reader: the reading closest to all the others,
   ignoring spacing. The benchmark's Mitre 10 docket came back as "MITRE LACKS CREEK",
   "MITRE1OSLACKSCREEK" and "MITRE 10 SLACKS CREEK", a three-way tie on a plain count. A tie
   that remains goes against a digit beside an O, I or l, which is OCR mixing letters into a
   number. */
function consensus(names) {
  if (!names.length) return '';
  const mixed = (s) => (/\d[OIl]|[OIl]\d/.test(s) ? 1 : 0);
  return names
    .map((n) => ({ n, d: names.reduce((s, m) => s + distance(nameKey(n), nameKey(m)), 0), m: mixed(n) }))
    .sort((a, b) => a.d - b.d || a.m - b.m)[0].n;
}

/* Same-length readings of a reference voted character by character. A tie at a position goes
   to a digit over a letter. */
function voteReference(readings) {
  if (!readings.length) return '';
  const length = vote(readings.map((r) => r.length));
  const same = readings.filter((r) => r.length === length);
  let out = '';
  for (let i = 0; i < length; i++) {
    const counts = new Map();
    for (const r of same) counts.set(r[i], (counts.get(r[i]) ?? 0) + 1);
    const top = Math.max(...counts.values());
    let tied = [...counts.entries()].filter(([, n]) => n === top).map(([c]) => c);
    if (tied.length > 1 && tied.some((c) => /\d/.test(c))) tied = tied.filter((c) => /\d/.test(c));
    out += tied[0];
  }
  return out;
}

/* Money as parse.js reads it: two decimals, not the tail of a longer number. */
const MONEY = /(?:^|[^\d.,])\$?\s*(\d+(?:,\d{3})*\.\d{2})(?!\d)/g;

/* The total most readers found; a tie goes to the amount printed most often across all their
   text. A receipt prints its total more than once, as the subtotal and on the tender line, and
   a misread copy appears only where it was misread. On Ethan's first phone test Tesseract read
   the Bunnings total as 70.44 and gutenye as 270.44, one vote each, and the reader listed first
   took it; 270.44 was printed 8 times across the three readings and 70.44 once. */
function mostSeen(values, texts) {
  if (!values.length) return 0;
  const seen = (v) => texts.reduce((n, t) => n + [...String(t ?? '').matchAll(MONEY)]
    .filter((m) => Math.abs(Number(m[1].replace(/,/g, '')) - v) < 0.005).length, 0);
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || seen(b[0]) - seen(a[0]))[0][0];
}

/* The characters OCR swaps for one another in receipt print. */
const CONFUSABLE = new Set(['0', '6', '8', '9', '3', '5', 'B', 'S']);

/* A reference's leading number against the numbers printed elsewhere on the docket. When a
   number one swapped character away is seen more often than the reference's own, and at least
   twice, it replaces it. Every reader read the Bunnings docket's "8103/01494662" as 0103, 6103
   or B103 somewhere, and its barcode line carries the store number 8103 twice. Counted rather
   than looked for, because the barcode's copy is misread too ("S0103"). Lines carrying a
   document label are the reference itself and are skipped. */
function corroborate(ref, texts) {
  const lead = ref.split(/[/-]/)[0].toUpperCase();
  if (lead.length < 4) return ref;
  const lines = texts.flatMap((t) => String(t ?? '').split('\n'))
    .filter((l) => !/INVOICE|RECEIPT|DOCKET|ORDER|REF/i.test(l));
  const windows = lines.flatMap((l) => l.match(/\d+/g) ?? [])
    .flatMap((run) => [...Array(Math.max(0, run.length - lead.length + 1)).keys()].map((i) => run.slice(i, i + lead.length)));
  const own = windows.filter((w) => w === lead).length;
  const tally = new Map();
  for (const w of windows) {
    const diff = [...w].map((c, i) => (c === lead[i] ? -1 : i)).filter((i) => i >= 0);
    if (diff.length === 1 && CONFUSABLE.has(lead[diff[0]]) && CONFUSABLE.has(w[diff[0]])) tally.set(w, (tally.get(w) ?? 0) + 1);
  }
  const best = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= 2 && best[1] > own ? best[0] + ref.slice(lead.length) : ref;
}

/* Item lines across readers, matched on product code. Only a code whose check digit passed is a key,
   so an item no reader read a valid code for is left off, and the lines then fail to add up to the
   total, which puts the list up for checking. The order is that of the reading that found the most
   codes. Per item, readings whose quantity times price matches their own line total are preferred:
   on the camera app photo gutenye read the Ultrapost's total as 71.43 and ppu-paddle-ocr lost it. */
function combineItems(list, total) {
  const coded = (p) => (p.items ?? []).filter((i) => i.code).length;
  const order = [];
  for (const p of [...list].sort((a, b) => coded(b) - coded(a))) {
    for (const i of p.items ?? []) if (i.code && !order.includes(i.code)) order.push(i.code);
  }
  const items = order.map((code) => {
    const seen = list.flatMap((p) => (p.items ?? []).filter((i) => i.code === code));
    const agreeing = seen.filter((i) => i.qty !== null && i.unit !== null && i.line !== null
      && Math.abs(Math.round(i.qty * i.unit * 100) / 100 - i.line) < 0.005);
    const best = agreeing.length ? vote(agreeing, (i) => `${i.qty}|${i.unit}|${i.line}`) : null;
    const pick = (field) => (best ? best[field] : vote(seen.map((i) => i[field]).filter((v) => v !== null && v !== undefined)) ?? null);
    return {
      code,
      description: consensus(seen.map((i) => i.description).filter(Boolean)),
      qty: pick('qty'), unit: pick('unit'), line: pick('line'),
    };
  });
  const settled = settleItems(items, total);
  if (!items.length && list.some((p) => p.items?.length)) {
    settled.why = 'No product code on the docket passed its check digit, so the items were left off. Read them off the docket.';
  }
  return settled;
}

/**
 * @param {object[]} readings parseReceipt results, one per reader
 * @param {string[]} texts each reader's raw text, in the same order
 */
export function combineReadings(readings, texts = []) {
  const list = (readings ?? []).filter(Boolean);

  const abn = vote(list.map((p) => p.abn).filter(Boolean)) ?? '';     // parse.js keeps only checksummed ABNs
  // parse.js names a supplier it knows by ABN itself, at full confidence.
  const named = abn ? list.find((p) => p.abn === abn && p.confidence?.supplier === 100) : null;
  const names = list.map((p) => p.supplier).filter(Boolean);
  const supplier = named?.supplier ?? consensus(names);
  // ponytail: not put up for checking when the readers disagree, since a person reads the branch off the
  // paper in a second. Flag it like the supplier if a wrong store starts reaching accounts.
  const store = consensus(list.map((p) => p.store).filter(Boolean));

  const date = vote(list.map((p) => p.date).filter(Boolean)) ?? '';
  const time = vote(list.map((p) => p.time).filter(Boolean)) ?? '';

  // A total and a GST that check each other beat any number of readings that do not.
  const totals = list.map((p) => p.total).filter((t) => t > 0);
  const gsts = list.map((p) => p.gst).filter((g) => g > 0);
  const agrees = (t, g) => Math.abs(g - t / 11) <= 0.02;
  const pairs = totals.flatMap((t) => gsts.filter((g) => agrees(t, g)).map((g) => [t, g]));
  let total, gst;
  if (pairs.length) {
    total = vote(pairs.map(([t]) => t));
    gst = vote(pairs.filter(([t]) => t === total).map(([, g]) => g));
  } else {
    total = mostSeen(totals, texts);
    gst = vote(gsts) ?? 0;
  }
  const corroborated = total > 0 && gst > 0 && agrees(total, gst);

  const references = list.map((p) => p.reference).filter(Boolean);
  const reference = references.length ? corroborate(voteReference(references), texts) : '';
  const { items, why: itemsWhy } = combineItems(list, total);

  const check = [];
  const why = {};
  const flag = (field, reason) => { if (!check.includes(field)) { check.push(field); why[field] = reason; } };
  if (date) flag('date', WHY_DATE);
  if (total > 0 && gst > 0 && !corroborated) {
    const reason = checkGst(total, gst, items).message || WHY_MONEY;   // one reason on screen, as parse.js
    flag('total', reason); flag('gst', reason);
  }
  if (itemsWhy) flag('items', itemsWhy);
  if (!named && new Set(names.map(nameKey)).size > 1) flag('supplier', 'The readers disagreed on this name.');
  if (new Set(references).size > 1) flag('reference', 'The readers disagreed on this number.');

  const missing = [];
  if (!supplier) missing.push('supplier');
  if (!date) missing.push('date');
  if (!total) missing.push('total');

  return { supplier, store, abn, date, time, total, gst, reference, items, corroborated, check, why, missing };
}
