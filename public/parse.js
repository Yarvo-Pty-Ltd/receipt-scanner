// Turn the text an OCR engine produces into the seven fields a receipt needs.
//
// A pure function: text and per-word confidence in, fields out. Nothing here touches the
// DOM, the network or a clock, so test-parse.mjs runs it against real Tesseract output
// captured from real receipt images.
//
// Every rule below came from looking at what Tesseract actually returns, not from
// imagining it. The comments name the receipt that forced each one.
import { validAbn, validEan, taxableExplains, checkGst } from './checks.js';

/* Per-word confidence is a weak signal and is treated as one.

   Measured on the test fixtures: wrong values scored 87, 79, 72 and 68, while correct
   values scored 96, 96, 93, 92, 90, 88 and 85. There is no threshold that separates them
   — a cut at 88 would flag two correct figures and still miss the wrong date at 87. An
   earlier reading of one image suggested a clean split at 85 and it did not survive
   re-rendering the same receipt.

   So confidence only catches the badly mangled, and the real checking is done by
   evidence that does not depend on it:
     ABN     an eleven digit checksum, which proves or disproves the read outright
     money   a GST-inclusive total carries one eleventh in tax, so the two figures
             check each other, and a single misread digit in either breaks the match
     date    nothing on a receipt corroborates its date, and it is the field the engine
             got wrong most often, so it is always put up for confirmation rather than
             being silently trusted */
export const LOW_CONFIDENCE = 75;

/* Money needs two decimals. "48.22L" on a fuel line has them too, which is why the total
   is found by its label and not by hunting the page for the largest number.

   The leading (?:^|[^\d.,]) is not decoration. Without it the pattern matched the tail of
   a longer number: "TOTAL 1284.35" read as 284.35, a thousand dollars out, silently, on
   any four figure amount printed without a thousands separator. It is written as a
   consumed character rather than a lookbehind because Safari only gained lookbehind in
   16.4, and a SyntaxError parsing this module would take the whole page down on an older
   iPhone instead of degrading. */
const MONEY = /(?:^|[^\d.,])(\$?\s*\d+(?:,\d{3})*\.\d{2})(?!\d)/g;

// A decimal point is the first thing a condensed or faded print loses: "37.52" comes back
// as "3752". Only ever used where another figure can confirm the reinterpretation.
const BARE_CENTS = /(?:^|[^\d.,])(\d{3,7})(?![\d.,])/g;

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
                 jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const num = (s) => Number(String(s).replace(/[$,\s]/g, ''));

function lastMoneyOn(line) {
  const found = [...line.matchAll(MONEY)].map((m) => m[1]);
  return found.length ? num(found[found.length - 1]) : null;
}

/* The confidence of a field is the confidence of the worst word it was built from. A
   field assembled from one bad word is only as trustworthy as that word. */
function confidenceOf(fragment, words) {
  if (!words?.length || !fragment) return null;
  const wanted = String(fragment).replace(/[\s$,]/g, '');
  if (!wanted) return null;
  const hits = words.filter((w) => {
    const t = String(w.text ?? '').replace(/[\s$,]/g, '');
    return t && (t.includes(wanted) || wanted.includes(t)) && t.length > 1;
  });
  return hits.length ? Math.min(...hits.map((w) => w.confidence)) : null;
}

/* ---------------------------------------------------------------- ABN
   The only field that can be proved rather than guessed: eleven digits with a weighted
   checksum. A run that validates is right, whatever the OCR confidence said. */
/* A trade invoice can print the customer's ABN beside the supplier's, and on anything this
   app reads the customer is Yarvo Pools, so its ABN is never the supplier's. */
const YARVO_ABN = '96685754394';

/* Suppliers named by their ABN. A trading name is usually a logo, which is not text, so the
   first line of a docket is often the store printed under it: an iPhone 12 scan of a
   Bunnings docket sent "MT GRAVATT" to accounts. An ABN that passes its checksum proves
   who issued the docket, so where this table knows the ABN the name comes from here.
   Adding a supplier is one line; check the ABN on abr.business.gov.au before adding it. */
const SUPPLIERS = {
  '26008672179': 'Bunnings Warehouse',   // Bunnings Group Limited, off the Mt Gravatt docket
  '25008747073': "Hungry Jack's",        // Hungry Jack's Pty Ltd, off the Mt Gravatt North docket
  '45004189708': 'Coles',                // Coles Supermarkets Australia Pty Ltd, off the Yarrabilba docket
};

/* An ABN whose leading digits the engine lost. Coles prints "Tax Invoice ABN: 45 004 189 708" in a
   small thin face at the very top, and both photos of the Yarrabilba docket came back
   "ABN i 004 189 708": nine digits, which fail the checksum and were rightly refused. The tail that
   did come through is matched against the ABNs this phone already knows, from the table above and
   from every receipt it has filed, which carry whatever a person typed in. Nine digits or more, and
   exactly one known ABN ending in them, or nothing is filled: any eleven digits pass the checksum one
   time in 89, but a tail of nine matching a known supplier by chance is one in a billion per supplier.
   A recalled ABN is still put up for checking, because the evidence is the tail, not the whole. */
const ABN_TAIL = 9;

function recallAbn(text, known) {
  for (const [, after] of String(text).matchAll(/\bABN\b[^\n\d]{0,4}([\d \t]{8,20})/gi)) {
    const tail = after.replace(/\s/g, '');
    if (tail.length < ABN_TAIL || tail.length > 10) continue;
    const hits = [...new Set(known.map((k) => k.abn))].filter((abn) => abn.endsWith(tail));
    if (hits.length === 1) return { abn: hits[0], digits: tail.length };
  }
  return null;
}

/* Every supplier this phone can name by ABN: the table above, then the receipts already filed, so a
   supplier typed in once is named the same way, and filed in the same vendor folder, every time after.
   `filed` is [{ supplier, abn }], from the receipts repo's index. */
function knownSuppliers(filed) {
  const list = Object.entries(SUPPLIERS).map(([abn, supplier]) => ({ abn, supplier }));
  for (const f of Array.isArray(filed) ? filed : []) {
    const abn = String(f?.abn ?? '').replace(/\s/g, '');
    if (abn.length === 11 && validAbn(abn) && f.supplier && !list.some((k) => k.abn === abn)) list.push({ abn, supplier: String(f.supplier) });
  }
  return list;
}

function findAbn(text) {
  // Tesseract spaces ABNs as printed, so accept spacing anywhere inside the eleven.
  for (const [, run] of text.matchAll(/\b(\d[\d\s]{9,17}\d)\b/g)) {
    const digits = run.replace(/\s/g, '');
    if (digits.length !== 11 || digits === YARVO_ABN) continue;
    if (validAbn(digits)) return digits;
  }

  /* A labelled ABN with other digits printed beside it: RapidOCR read a Bunnings docket's
     "ABN 26 008 672 179" correctly and put a "10" from beside it on the same row, and the run
     of thirteen was refused whole. So after an ABN label the digit groups are taken from the
     first one until they make eleven. Only from the first group and only to a group
     boundary: sliding along would let a misread ABN pass by borrowing the digits beside it,
     and any eleven digits pass the checksum one time in 89. */
  for (const [, groups] of text.matchAll(/\bABN[:.\s]*((?:\d+[ \t]*)+)/gi)) {
    let digits = '';
    for (const group of groups.trim().split(/\s+/)) {
      digits += group;
      if (digits.length >= 11) break;
    }
    if (digits.length === 11 && digits !== YARVO_ABN && validAbn(digits)) return digits;
  }
  return '';
}

/* ---------------------------------------------------------------- date */
function findDate(lines) {
  for (const line of lines) {
    // 19/08/2026, 19-08-26, 19.08.2026 — day first, which is how Australia prints them.
    const slash = /\b(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})\b/.exec(line);
    if (slash) {
      const [, d, m, y] = slash;
      const iso = toIso(Number(d), Number(m), Number(y));
      if (iso) return { iso, source: slash[0] };
    }
    // 19 Aug 2026 / 19 AUGUST 2026
    const named = /\b(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{2,4})\b/.exec(line);
    if (named) {
      const m = MONTHS[named[2].slice(0, 3).toLowerCase()];
      if (m) {
        const iso = toIso(Number(named[1]), m, Number(named[3]));
        if (iso) return { iso, source: named[0] };
      }
    }
    // Already ISO, which some invoices print.
    const iso8601 = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(line);
    if (iso8601) {
      const iso = toIso(Number(iso8601[3]), Number(iso8601[2]), Number(iso8601[1]));
      if (iso) return { iso, source: iso8601[0] };
    }
  }
  return { iso: '', source: '' };
}

/* Whether another line of the docket carries the same date as the one taken. Day first, any separator,
   two or four digit year. The digit before the day is refused by consuming it, not by a lookbehind: see
   MONEY above for what a lookbehind does to an older iPhone. */
function datedTwice(lines, date) {
  let seen = 0;
  for (const line of lines) {
    for (const [, d, m, y] of line.matchAll(/(?:^|\D)(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4}|\d{2})(?!\d)/g)) {
      if (toIso(Number(d), Number(m), Number(y)) === date.iso) { seen++; break; }
    }
    if (seen >= 2) return true;
  }
  return false;
}

function toIso(day, month, year) {
  if (year < 100) year += 2000;
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  if (year < 2000 || year > 2100) return '';
  const at = new Date(Date.UTC(year, month - 1, day));
  // Rejects 31 February and friends: the Date rolls over and no longer matches.
  if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return '';
  return at.toISOString().slice(0, 10);
}

/* ---------------------------------------------------------------- total
   Found by its label. Three traps, all seen in real OCR output:
     "suBTOTAL 184.20"  the subtotal, and OCR mangles the case
     "TOTAL GST 8.24"   a GST line that happens to say TOTAL
     "CASH 100.00"      what was handed over, not what was charged */
/* GST read with its T as an I, a 1 or an l: the phone's second scan of the Yarrabilba Coles docket returned
   "GSI INCLUDED IN TOTAL $1.95", which said TOTAL and not GST, so 1.95 went up as the total and the GST as
   0.00. "INCLUDED IN TOTAL" is the tax line however its first word reads. */
const NOT_A_TOTAL = /SUB\s*-?\s*TOTA[L1I]|\bGS[TI1l]\b|GST|TAX|INCLU[DO]ED\s+IN|CHANGE|TENDER|CASH|ROUNDING|SAVINGS|POINTS/i;
// The L can come back as a 1 or an I: ppu-paddle-ocr read a Bunnings docket's "Total $270.44"
// as "Tota1 $270.44" and found no total at all. The T and O go too: Tesseract read a Hungry
// Jack's card slip's "TOTAL $ 47.85" as "10TAL" on one photo and "TaTAL" on another, and a Coles
// docket's "Total for 7 items: $27.10" as "lotal for 7 items".
const TOTAL_LABEL = /\b[T1lI][O0A]TA[L1I]S?\b|\bAMOUNT\s+(?:DUE|PAYABLE)\b|\bBALANCE\s+DUE\b/i;

/* Every total line, and when they disagree the amount printed most often on the docket. A
   docket prints its total on the total line, the card line and the card slip; a total line that
   borrowed a neighbour's amount holds a figure printed once. PaddleOCR v6 small moved each amount
   on a Hungry Jack's docket up a row, "GST Tax" / "Take Away Total 4.35" / "47.85", and 4.35 went
   to accounts as the total while 47.85 was printed three times below it. A tie keeps the first. */
/* An A4 invoice labels its total "TOTAL (inc GST)", "Total incl. GST" or "Invoice Total GST inclusive", which
   said GST, so a full-sheet invoice was read with no total at all. The qualifier comes off before the test.
   "GST INCLUDED IN TOTAL" is untouched: INCLUDED is not INC. */
const INC_GST = /\(?\s*\b(?:inc|incl|including|inclusive(?:\s+of)?)\b\.?\s*(?:of\s+)?GST\s*\)?|\bGST\s+inclusive\b/gi;

function findTotal(lines) {
  const found = [];
  for (const line of lines) {
    if (!TOTAL_LABEL.test(line) || NOT_A_TOTAL.test(line.replace(INC_GST, ' '))) continue;
    const value = lastMoneyOn(line);
    if (value !== null && value > 0) found.push({ value, source: line });
  }
  if (found.length < 2) return found[0] ?? { value: null, source: '' };
  const printed = (v) => lines.reduce((n, l) => n + [...l.matchAll(MONEY)].filter((m) => Math.abs(num(m[1]) - v) < 0.005).length, 0);
  return found.reduce((best, f) => (printed(f.value) > printed(best.value) ? f : best));
}

/* ---------------------------------------------------------------- GST
   "TAX INVOICE R-99812" carries digits and must not be read as a tax amount. */
const GST_LABEL = /\bGS[TI1l]\b|\bTAX\b/i;
/* "Subtotal (ex GST) 1284.35" says GST and carries money, and is not the tax line — on
   the A4 trade invoice it was being read as the GST amount. "TAX INVOICE R-99812" carries
   digits and is not one either. */
const NOT_A_GST = /TAX\s+INVOICE|ABN|TAX\s+FILE|SUB\s*-?\s*TOTAL|\bEX\b|EXCLUD/i;

function findGst(lines, total) {
  for (const line of lines) {
    if (!GST_LABEL.test(line) || NOT_A_GST.test(line)) continue;
    const value = lastMoneyOn(line);
    if (value !== null) return { value, source: line };

    // No decimal point on the line. A condensed or faded print loses one first: the
    // benchmark's condensed receipt returned "TOTAL GST 3752" for 37.52. The digits are
    // still there, and a GST-inclusive total says exactly what the tax should be, so the
    // reading is accepted only when those two agree. It can never invent a figure.
    if (total !== null && total > 0) {
      for (const [, digits] of line.matchAll(BARE_CENTS)) {
        const asCents = Number(digits) / 100;
        if (Math.abs(asCents - total / 11) <= 0.02) return { value: asCents, source: digits };
      }
    }
  }

  /* Still nothing. On a receipt photographed at an angle the engine put the amount and its
     label on separate lines and in the wrong order: "ER 8.24" then "TOTAL GST". So a label
     line carrying no money will accept a bare amount sitting immediately either side of it.

     The guard is arithmetic, not a guess: GST can never exceed one eleventh of a
     GST-inclusive total, so anything above that is refused. Only GST gets this treatment.
     The same trick on the total would happily swallow a line item, and there is no ceiling
     to check it against. */
  if (total === null || total <= 0) return { value: null, source: '' };
  const ceiling = total / 11 + 0.02;

  for (let i = 0; i < lines.length; i++) {
    if (!GST_LABEL.test(lines[i]) || NOT_A_GST.test(lines[i])) continue;
    if (lastMoneyOn(lines[i]) !== null) continue;

    for (const near of [lines[i - 1], lines[i + 1]]) {
      if (!near) continue;
      const value = lastMoneyOn(near);
      if (value === null || value <= 0 || value > ceiling) continue;
      // The neighbour has to be essentially just the amount, or it is somebody else's line.
      const leftover = near.replace(MONEY, ' ').replace(/[^A-Za-z0-9]/g, '');
      if (leftover.length <= 3) return { value, source: near };
    }
  }
  return { value: null, source: '' };
}

/* ---------------------------------------------------------------- reference
   The label, then the first whole run after it that carries a digit. Every reference number
   has one, and OCR mangles the words in between: the 12 MP rescan of a Bunnings docket read
   "Invoice Number Details: 8103/01494662" as "Invoice Nunber Details", and the old pattern,
   which listed the words it expected between label and number, sent "Nunber" to accounts.
   The label has to start a word, or "PREFERRED" reads as REF. The run has to end at a
   space or the end of the line, so the 1284 of a 1284.35 is never a reference. A card
   terminal's reference joins its parts with underscores, "Reference 20260911_2_20063_20058" on a
   Hungry Jack's slip, and every reader read that line and the parser dropped it. */
const REFERENCE_LABEL = /\b(?:TAX\s+INVOICE|INVOICE|RECEIPT|DOCKET|ORDER|REF)/i;
const REFERENCE_RUN = /(?:^|[\s:#])([A-Z0-9][A-Z0-9\-/_]*\d[A-Z0-9\-/_]*)(?=$|[\s;,)])/i;

function findReference(lines) {
  for (const line of lines) {
    const label = REFERENCE_LABEL.exec(line);
    if (!label) continue;
    const m = REFERENCE_RUN.exec(line.slice(label.index + label[0].length));
    // A date on the same line is not a reference number, and neither is a lone quantity.
    if (m && m[1].length >= 4 && !/^\d{1,2}[/\-.]\d{1,2}/.test(m[1])) return m[1];
  }
  return '';
}

/* ---------------------------------------------------------------- supplier
   The weakest field by far: a trading name is usually a logo, carries no label, and has
   nothing to check it against. It is also the safest to get wrong, because a person
   reads it off the paper in a second. The heuristic is the top of the docket. */
const NOT_A_NAME = /^\s*$|ABN|^\d|PH:|PHONE|^\W+$|\b(?:QLD|NSW|VIC|SA|WA|NT|ACT)\b\s*\d{4}/i;

/* A docket's own labels, read with the colon lost. The phone's scan of the Yarrabilba Coles docket on
   2026-11-28 came back "Served By. Assisted di", the full stop where the colon was, so the colon test
   below let it through and it went up as the supplier. */
const STAFF_LABEL = /\b(?:SERVED\s*BY|STORE\s*MANAGER|MANAGER|REGISTER|CASHIER|OPERATOR|TERMINAL|TRADING\s*HOURS)\b/i;

/* A banner addressed to the customer, printed above the store: a Hungry Jacks docket opens
   "Your order number is 992", and that went to accounts as the supplier. */
const TO_THE_CUSTOMER = /\b(?:YOUR|WELCOME|THANK\s*YOU)\b/i;

/* On a multi-column invoice the engine runs the columns together, so the trading name
   arrives welded to whatever sat beside it: "REECE PTY LTD TAX INVOICE". Rejecting the
   whole line for containing a document label threw the name away and left the parser
   reading "Account: YARVO POOLS" — the customer, not the supplier. Strip the labels
   instead, and keep what is left. */
const DOCUMENT_LABEL = /\b(?:TAX\s+INVOICE|INVOICE|RECEIPT|STATEMENT|CREDIT\s+NOTE|DOCKET|QUOTE)\b/gi;

/* The edge of the paper, read as print. A crop that keeps a sliver of the bench, or a
   docket photographed against a dark surface, puts a hard vertical line beside the trading
   name and the engine returns it as "| BUNNINGS WAREHOUSE". Five of the thirteen benchmark
   receipts failed on exactly that and nothing else. No trading name begins or ends with
   punctuation, so it comes off. */
const EDGE_NOISE = [/^[^A-Za-z0-9]+/, /[^A-Za-z0-9)]+$/];

/* A word the reader gave almost no confidence is a mark it was guessing at, not print. The landscape A4
   invoice cut out of a bench photograph read "NEE." at 0% off the strip of table above the sheet, and
   that went up as the supplier. Only a line made of nothing else is passed over. */
const NOISE_CONFIDENCE = 20;

function findSupplier(lines, words = []) {
  const noise = new Set((words ?? []).filter((w) => w?.confidence < NOISE_CONFIDENCE).map((w) => w.text));
  for (const line of lines.slice(0, 6)) {
    if (noise.size && line.trim().split(/\s+/).every((t) => noise.has(t))) continue;
    const trimmed = EDGE_NOISE.reduce((s, re) => s.replace(re, ''),
      line.replace(DOCUMENT_LABEL, ' ').replace(/\s{2,}/g, ' ').trim()).trim();
    // A line that was only a label is not a name, and neither is one naming the customer.
    if (trimmed.length < 3 || /:/.test(trimmed) || NOT_A_NAME.test(trimmed) || TO_THE_CUSTOMER.test(trimmed) || STAFF_LABEL.test(trimmed)) continue;
    if (!/[A-Za-z]{3}/.test(trimmed)) continue;
    /* "MITRE 1O SLACKS CREEK": RapidOCR and PaddleOCR read the benchmark's Mitre 10 docket
       with a letter O where the zero of a number belongs. Only an O straight after a digit and
       ending that number goes back to a zero, so a word such as OFFICEWORKS is left alone. */
    return trimmed.replace(/(\d)[Oo](?![A-Za-z])/g, (m, digit) => `${digit}0`).slice(0, 80);
  }
  return '';
}

/* A supplier this phone already knows, named in the docket's own words. When the ABN is lost, the name is
   usually still printed somewhere it reads: "Coles Supermarkets Australia Pty Ltd" under the logo,
   "Coles QLD AU" on the card line. A line carrying money or a long number is an item line, where
   "SHELL HELIX OIL" on a Bunnings docket is a product and not the supplier, so those are passed over.
   The whole name has to be there, five letters or more, starting a word (a consumed non-letter rather
   than a lookbehind, for Safari before 16.4). Only asked when no ABN was read at all: a proved ABN that
   is not a known one belongs to some other business, and "Coles Express" on a Viva Energy docket would
   otherwise be filed as Coles. */
function namedSupplier(lines, known) {
  const names = [...new Set(known.map((k) => k.supplier))]
    .filter((name) => letters(name).length >= 5)
    .map((name) => ({ name, re: new RegExp(`(?:^|[^A-Za-z])${[...letters(name)].join('[^A-Za-z\\n]{0,2}')}(?![a-z])`, 'i') }));
  for (const line of lines) {
    if (/\d+\.\d{2}\b|\d\s\d{2}\s*$|\d{6,}/.test(line)) continue;
    const hit = names.find((n) => n.re.test(line));
    if (hit) return hit.name;
  }
  return '';
}

/* ---------------------------------------------------------------- time
   The time of the sale, printed beside the date on most dockets: "Fri 11/09/2026 07:17:23 AM",
   "15/08/2026 14:32". The date's own line is read first, because a time anywhere else on a
   docket is as likely an opening hours line. Seconds are dropped; 12 hour times become 24. */
const TIME = /(?:^|[^\d:])([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?(?:\s*([AaPp])\.?[Mm]\.?(?![A-Za-z]))?(?![\d:])/;

function findTime(lines, dateSource) {
  const dateLine = dateSource ? lines.find((l) => l.includes(dateSource)) : null;
  for (const line of dateLine ? [dateLine, ...lines] : lines) {
    const m = TIME.exec(line);
    if (!m) continue;
    let hour = Number(m[1]);
    const half = m[3]?.toUpperCase();
    if (half) {
      if (hour < 1 || hour > 12) continue;
      hour = (hour % 12) + (half === 'P' ? 12 : 0);
    }
    return `${String(hour).padStart(2, '0')}:${m[2]}`;
  }
  return '';
}

/* ---------------------------------------------------------------- store
   The branch the docket came from. Bunnings prints it under the logo, above BUNNINGS GROUP LIMITED and
   the ABN: "MT GRAVATT". Hungry Jack's prints "Hungry Jacks Mt Gravatt North" over "1329 Logan Rd".
   So the store is read upward from the ABN line, or from the date when no ABN line came through, past
   the legal name and the phone number. A street address takes the line above it along. The chain's
   own name comes off the line, and the logo or the trading name above ends the search. */
const LEGAL_NAME = /\b(?:GRO?UP|PTY|LTD|INC|L\w{3,5}ED)\b/i;   // LIMITED came back LIHITED, LINITED, LII1ED
const PHONE = /\bPH\b|PHONE|FAX|\(0\d\)|\b\d{4}\s?\d{4}\b/i;
const DATED = /\b\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}\b/;
// A trade invoice can print Yarvo's own name and address as the customer, above the supplier's ABN.
const CUSTOMER = /YARVO|CUSTOMER|DELIVER|ACCOUNT|BILL\s+TO|SHIP\s+TO|SOLD\s+TO/i;
const ADDRESS = /^\d+[A-Za-z]?(?:[/-]\d+)?\s+[A-Za-z]/;
const letters = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');

function findStore(lines, known, supplier) {
  const head = lines.slice(0, 12);
  let at = head.findIndex((l) => /ABN/i.test(l));
  if (at < 0) at = head.findIndex((l) => DATED.test(l));
  // Customer details right above the anchor mean the lines there are Yarvo's address, not the store's.
  if (at <= 0 || lines.slice(Math.max(0, at - 5), at).some((l) => CUSTOMER.test(l))) return '';

  const chain = known ? known.split(/\s+/).map(letters) : [];
  const taken = [];
  for (let i = at - 1; i >= Math.max(0, at - 5); i--) {
    // "1 MT GRAVATT", "f MT GRAVATT |", "MT GRAVATT 2": a lone character at either end is OCR noise. So
    // is a short chunk mixing digits and lower case after it: the phone's scan of 2026-09-14 came back
    // "MT GRAVATT 7d" from Tesseract and "MT GRAVATT i2y" from PaddleOCR v6, and the first was filed.
    // ponytail: a store really ending in "3a" loses it; key on the chunk's shape if one turns up.
    const line = EDGE_NOISE.reduce((s, re) => s.replace(re, ''), lines[i].replace(DOCUMENT_LABEL, ' ').replace(/\s+/g, ' ').trim())
      .replace(/^[A-Za-z0-9]\s+(?=\S\S)/, '').replace(/\s+[A-Za-z0-9]$/, '')
      .replace(/\s+(?=\S*\d)(?=\S*[a-z])\S{1,3}$/, '').trim();
    if (/ABN/i.test(line) || PHONE.test(line) || LEGAL_NAME.test(line)) continue;
    if (TO_THE_CUSTOMER.test(line) || line.includes(':') || DATED.test(line)) break;
    const rest = line.split(' ').filter((w) => !chain.includes(letters(w))).join(' ');
    if (known && !rest) break;                                   // the logo, and the store is below it
    if (!/[A-Za-z]{3}/.test(rest)) continue;
    if (!known && letters(rest) === letters(supplier)) break;    // the trading name itself
    taken.unshift(rest);
    if (!ADDRESS.test(rest) || taken.length === 2) break;
  }
  return taken.join(', ').slice(0, 80);
}

/* A store name put back the way it was filed before. The phone's scan of the Yarrabilba docket on
   2026-11-28 read the store as YAKRRABILBA; Coles at YARRABILBA was already on file. Only stores filed
   under the same supplier are candidates, the name has to be within one edit (two for a name of ten
   letters or more), and only one filed store may be that close, or the reading is left as it is.
   A branch is not chosen by a guess: a different branch of the same chain is never one letter away
   in practice, and when two filed ones are, neither is used. `filed` is [{ supplier, store }]. */
function recallStore(read, supplier, filed) {
  const key = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const got = key(read);
  if (!got || !supplier) return '';
  const stores = [...new Set((Array.isArray(filed) ? filed : [])
    .filter((f) => f?.store && letters(f.supplier) === letters(supplier)).map((f) => String(f.store)))];
  const exact = stores.find((s) => key(s) === got);
  if (exact) return exact;
  const allowed = got.length >= 10 ? 2 : got.length >= 5 ? 1 : 0;
  const near = stores.map((s) => ({ s, d: editDistance(got, key(s)) })).filter((c) => c.d <= allowed);
  if (!near.length) return '';
  const best = Math.min(...near.map((c) => c.d));
  const closest = near.filter((c) => c.d === best);
  return closest.length === 1 ? closest[0].s : '';
}

function editDistance(a, b) {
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

/* ---------------------------------------------------------------- item lines
   Bunnings starts each item line with its EAN-13 product code, and prints the quantity, unit price and
   line total under the description:
     4892210181954 OUTDOOR SURFACE CLEANER RYOBI
             18V SKIN OSC1800
             1 @ $199.00                      $199.00
   Twelve to fourteen digits and then a word start an item, so a code read with a digit dropped or
   doubled is still listed, its code left blank. Eleven would be an unlabelled ABN. A code is kept only
   when its check digit passes: 72 readings of the Mt Gravatt docket's two codes by 9 readers misread
   12 of them, and every one of the 12 failed it. */
const ITEM_START = /^[^A-Za-z0-9]*(?:[A-Za-z]\s+)?(\d{12,14})\s+(?=\S*[A-Za-z])(.+)$/;
// "5 @ SubTotal: $270.44" ends the items. Tesseract read it once as "Sublotan".
const ITEM_END = /\bSU[BD]\s*-?\s*[TL][O0]?[TL]A|\b[T1lI][O0A]TA[L1I]/i;
/* "4 @ $17.86". The readers turned the @ into a 0, a d or nothing, and the dollar sign into an S. Some
   separator is required, or Tesseract's "4817.86" reads as 481 at 7.86. */
const QTY = /^[^A-Za-z0-9$]*(?:[A-Za-z]\s+)?(\d{1,4})(?:\s*[^\s\d$.,]\s*|\s+0\s+|\s+)[$sS]?\s*(\d+(?:,\d{3})*\.\d{2})(?!\d)/;
/* "5.0% DISC", read as "5.08 DISC" and "5,08 D1SC". On a line whose total was lost it is the last
   figure left, and ppu-paddle-ocr's "4 @ $17.86 6 5.08 DISC" would otherwise be a $5.08 item. */
const DISCOUNT = /\d+[.,]\d*\s*%?\s*[D0O][I1l][S5s]C/gi;

const describe = (said) => said
  .map((s) => EDGE_NOISE.reduce((t, re) => t.replace(re, ''), s.replace(MONEY, ' ').trim()))
  .join(' ').replace(/\s+/g, ' ').trim()
  // "P0ST", "OUTD00R", "0SC1800": a zero against letters is an O. "C1800" keeps its zeros.
  .replace(/([A-Za-z])(0+)(?=[A-Za-z])/g, (m, letter, zeros) => letter + 'O'.repeat(zeros.length))
  .replace(/\b0(?=[A-Za-z]{2})/g, 'O')
  // "18U SKIN": the readers swap this face's V and U, and the Ryobi's 18V came back 18U and 16U. A lone
  // number and U is a voltage. ponytail: a description that really says "4U" reads 4V.
  .replace(/\b(\d{1,3})U\b/g, '$1V')
  .slice(0, 120);

function findItems(lines) {
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const start = ITEM_START.exec(lines[i]);
    if (!start) continue;
    const said = [start[2]];
    let qty = null, unit = null, line = null;
    // PaddleOCR grouped into rows put the line total on the description line, above its quantity.
    let carried = lastMoneyOn(start[2]);
    for (let j = i + 1; j <= i + 3 && j < lines.length; j++) {
      if (ITEM_START.test(lines[j]) || ITEM_END.test(lines[j])) break;
      const bare = lines[j].replace(DISCOUNT, ' ');
      const q = QTY.exec(bare);
      if (q) {
        qty = Number(q[1]);
        unit = num(q[2]);
        line = lastMoneyOn(bare.slice(q[0].length));
        break;
      }
      // Figures and no words: the quantity line, read too badly to take apart, with its total still on it.
      if (!/[A-Za-z]{3}/.test(bare) && lastMoneyOn(bare) !== null) { line = lastMoneyOn(bare); break; }
      said.push(lines[j]);
      carried = lastMoneyOn(lines[j]) ?? carried;
    }
    items.push({
      code: start[1].length === 13 && validEan(start[1]) ? start[1] : '',
      description: describe(said),
      qty, unit, line: line ?? carried,
    });
  }
  return items;
}

/* Whether the item lines stand up, and the one repair the arithmetic allows. A line total is quantity
   times unit price, and the lines add up to the total. Where the lines as read do not add up and
   quantity times price does, to the cent, the line totals are taken from quantity times price:
   gutenye read the Ultrapost's $71.44 as 71.43 and 71.41, and Tesseract as 871.44. Nothing else is
   corrected. To the cent because that is how both figures are printed; a cash rounding line is off by
   up to 2 cents and puts the list up for checking. Shared with combine.js. An A4 invoice prices its lines
   before GST, so lines that add up to the total less its GST stand up too. */
export function settleItems(items, total, gst = 0) {
  if (!items?.length) return { items: [], why: '' };
  const priced = (i) => (i.qty !== null && i.unit !== null ? Math.round(i.qty * i.unit * 100) / 100 : null);
  const sum = (list, value) => list.reduce((s, i) => s + (value(i) ?? NaN), 0);
  const same = (a, b) => Math.abs(a - b) < 0.005;
  const settled = total > 0 && !same(sum(items, (i) => i.line), total) && same(sum(items, priced), total)
    ? items.map((i) => ({ ...i, line: priced(i) }))
    : items;

  let why = '';
  if (settled.some((i) => !i.code && i.coded !== false)) {
    why = 'A product code failed its check digit, so it was left blank. Read it off the docket.';
  } else if (!(total > 0) || ![total, total - (gst || 0)].some((t) => same(sum(settled, (i) => i.line), t))) {
    why = 'The item lines do not add up to the total, so one of them was misread or missed.';
  } else if (settled.some((i) => priced(i) === null || !same(priced(i), i.line))) {
    why = "An item's quantity times its price does not match its line total, so one of them was misread.";
  }
  return { items: settled, why };
}

/* ---------------------------------------------------------------- supermarket dockets
   Coles prints no product codes, so none of the above finds its items, and its reference is a receipt
   number too short for findReference. The Yarrabilba docket, as Tesseract read it on the phone:

     tore: 4784 - CS YARRABILBA
     Register: 116 Receipt: 442              <- printed 4422, last digit lost
     Description $
     COLES WATER 12X600ML 12PACK 5 60        <- printed 5.60
     *%POWLRADE BERRY [CE 600ML 4.60
     2 @ $2.30 EACH
     lotal for 7 items: \ $27.10
     ...
     11111264784116442200                    <- under the barcode: 1, 111126, 4784, 116, 4422, 00

   The store line is a number, a dash and the name. The number under the barcode is printed large and
   comes through whole: the date as DDMMYY, the store number, the register and the receipt number. */
// The dash reads as ~ or = as often as a dash, and the line can end in a stray mark off the paper's edge.
const STORE_LINE = /(?:^|[:\s])(\d{3,5})\s*[-~=–—]\s*(?:C[S5]\s+)?([A-Za-z][A-Za-z .'-]{2,40}?)[\s|!.,;:]*$/;
const REGISTER = /\bReg(?:ister)?\b\s*:?\s*(\d{1,4})\b/i;

function findStoreLine(lines) {
  for (const line of lines.slice(0, 8)) {
    const m = STORE_LINE.exec(line.trim());
    if (m) return { number: m[1], name: m[2].trim() };
  }
  return null;
}

/* The docket's own number, read off the barcode line and confirmed by two things printed above it: the
   store number and the register must both appear in it, side by side, and the four digits after them are
   the receipt number. Without both witnesses nothing is taken, so a phone number or a card reference
   cannot pass for it. */
function findDocketNumber(lines, storeNo, register) {
  if (!storeNo || !register) return '';
  const key = `${storeNo}${register}`;
  for (const line of lines) {
    for (const [run] of line.matchAll(/\d{16,24}/g)) {
      const at = run.indexOf(key);
      const receipt = at < 0 ? '' : run.slice(at + key.length, at + key.length + 4);
      if (/^\d{4}$/.test(receipt)) return `${storeNo}/${register}/${receipt}`;
    }
  }
  return '';
}

/* Item lines with no product code: a description with its amount at the end, and "2 @ $2.30 EACH" under it
   when more than one was bought. Taken from the line after the column heading ("Description $") down to the
   total. Tesseract dropped the decimal point from "5.60" and returned "5 60", so a final pair of digits
   after a space is cents, but only on these lines, where the total checks the sum. The * and % in front
   mark specials and taxable items and come off. */
const COLUMN_HEADING = /^\W*Descr?iption\b/i;
const ENDING_AMOUNT = /(?:^|\s)\$?(\d{1,5})(?:[.,]|\s)(\d{2})\s*$/;
const UNITS = /\bfor\s+(\d{1,3})\s+items?\b/i;
const LOOSE_QTY = /^\W*(\d{1,3})\s*[@a&]\s*\$?\s*(\d{1,4})[.,\s](\d{2})\b/i;

/* The total, when no line labelled total gave one or the one it gave disagrees with the docket: the item
   lines added up, but only when that sum is printed on the docket's payment line too, so two parts of the
   docket agree on it. The phone's second scan of the Yarrabilba Coles docket lost "Total for 7 items:
   $27.10" and took 1.95 off the GST line; its five lines come to 27.10, and "EFT $27.10" says the same. */
const PAID = /\b(?:EFT|EFTPOS|PURCHASE|VISA|MASTER\s*CARD|DEBIT|CREDIT|CARD|PAID|AMEX|PO[WVU]ER\s*PASS|AUD)\b/i;

function totalFromItems(lines, items, current) {
  if (items.length < 2 || items.some((i) => !(i.line >= 0))) return null;
  const sum = Math.round(items.reduce((s, i) => s + i.line, 0) * 100) / 100;
  if (!(sum > 0) || (current !== null && Math.abs(current - sum) < 0.005)) return null;
  const paid = lines.some((l) => PAID.test(l) && [...l.matchAll(MONEY)].some((m) => Math.abs(num(m[1]) - sum) < 0.005));
  return paid ? sum : null;
}

function findPlainItems(lines) {
  const from = lines.findIndex((l) => COLUMN_HEADING.test(l));
  if (from < 0) return { items: [], units: null };
  const items = [];
  let units = null;
  for (let i = from + 1; i < lines.length; i++) {
    const line = lines[i];
    if (ITEM_END.test(line)) { units = Number(UNITS.exec(line)?.[1] ?? NaN) || null; break; }
    const q = QTY.exec(line);
    /* Only onto a line it multiplies out to. The phone's third Coles scan lost the Powerade Berry line, and
       its "2 @ $2.30 EACH" landed on the water above: 2 x 2.30 = 5.60 on screen. */
    if (q && items.length && /EACH|@/i.test(line)) {
      const last = items[items.length - 1];
      const qty = Number(q[1]), unit = num(q[2]);
      if (Math.round(qty * unit * 100) === Math.round(last.line * 100)) { last.qty = qty; last.unit = unit; }
      continue;
    }
    /* "2 @ $2 30 EACH", the price with its point lost, as the phone's second Coles scan seems to have read it:
       Powerade came up 1 x 4.60. Taken only when it multiplies out to the line above to the cent, so a
       misread figure is never what decides it. */
    const loose = LOOSE_QTY.exec(line);
    if (loose && items.length && /EACH|@/i.test(line)) {
      const last = items[items.length - 1];
      const qty = Number(loose[1]), unit = Number(`${loose[2]}.${loose[3]}`);
      if (qty > 0 && Math.round(qty * unit * 100) === Math.round(last.line * 100)) { last.qty = qty; last.unit = unit; }
      continue;
    }
    const m = ENDING_AMOUNT.exec(line);
    const words = m ? line.slice(0, m.index) : '';
    if (!m || !/[A-Za-z]{3}/.test(words)) continue;
    const amount = Number(`${m[1]}.${m[2]}`);
    // "+" is how the colour photo of the Yarrabilba docket read one "*".
    const marks = /^\s*(?:[x×](?=%))?[*+%\s]*/i.exec(words)[0];
    /* An invoice's Qty and Unit columns, "Environmental levy 4.2 6.50 27.30": taken only when they multiply
       out to the line total to the cent, so a figure in the description is never mistaken for them. */
    const cols = /\s(\d+(?:\.\d+)?)\s+\$?(\d+\.\d{2})\s*$/.exec(words);
    const qty = cols ? Number(cols[1]) : 0, unit = cols ? Number(cols[2]) : 0;
    const fits = qty > 0 && Math.round(qty * unit * 100) === Math.round(amount * 100);
    items.push({ code: '', coded: false, taxable: marks.includes('%'), qty: fits ? qty : 1, unit: fits ? unit : amount, line: amount,
                 description: describe([words.slice(marks.length, fits ? cols.index : undefined)]) });
  }
  return { items, units };
}

/* A docket that marks its taxable lines ("% = Taxable items" on Coles) says exactly what its GST should be:
   one eleventh of those lines. The Yarrabilba docket's GST is 1.95 on a 27.10 total because the water
   is GST free, which the total alone calls a disagreement; its four % lines come to 21.50, and 21.50 / 11
   is 1.95 to the cent. Only when the lines also add up to the total, so none was missed. The colour photo
   of that docket read one mark as "+", so one lost mark is allowed for (checks.js says how). */
const TAXABLE_LEGEND = /%\s*=\s*Taxable/i;

function taxableGst(lines, items, total, gst) {
  if (!items.length || !lines.some((l) => TAXABLE_LEGEND.test(l))) return false;
  return taxableExplains(items, total, gst) === true;
}

/* ---------------------------------------------------------------- the card
   Which card paid, as a key the phone can learn: the last four digits of a masked card number, or
   POWERPASS for a Bunnings trade account. Coles prints "***** 3206 VISA" and Tesseract read the stars as
   "xxxxx". Bunnings prints the tender as "PowerPass $270.44", read as PouerPass and PoverPass, under a
   "PowerPass Sale" heading and over "Total PowerPass Savings", neither of which is the tender. The key
   stays on the phone: it is never filed. */
const MASKED_CARD = /(?:[x*X#•]\s*){3,}-?\s*(\d{4})\b/;
const POWERPASS_TENDER = /\bPo[wvu]er\s*Pa[s5][s5]\b(?!\s*(?:Sale|Savings))[^\n]*?\$?\s*\d+[.,]\d{2}/i;

function findCard(lines) {
  for (const line of lines) {
    const m = MASKED_CARD.exec(line);
    if (m) return m[1];
  }
  return lines.some((l) => POWERPASS_TENDER.test(l) && !/SAVINGS/i.test(l)) ? 'POWERPASS' : '';
}

/* ---------------------------------------------------------------- the parse */
/* `filed` is [{ supplier, abn }] from receipts already filed (the receipts repo's index, which the phone
   keeps after each filing), so an ABN or a name typed in once is recalled after. */
export function parseReceipt(text, words = [], { filed = [] } = {}) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const suppliers = knownSuppliers(filed);

  const proved = findAbn(String(text ?? ''));
  const recalled = proved ? null : recallAbn(text, suppliers);
  const abn = proved || recalled?.abn || '';
  const date = findDate(lines);
  const time = findTime(lines, date.source);
  const labelledTotal = findTotal(lines);
  const storeLine = findStoreLine(lines);
  const labelled = findReference(lines);
  /* The docket's own number off the barcode, confirmed by the store and register, beats a bare receipt
     number read beside "Receipt:": two scans of one docket then give one reference, and the duplicate
     check works. The phone's first scan read "Receipt: 442", its second "Receipt: 4422". */
  const docketNo = findDocketNumber(lines, storeLine?.number, REGISTER.exec(lines.slice(0, 12).join('\n'))?.[1]);
  const docket = docketNo && (!labelled || /^\d{1,6}$/.test(labelled)) ? docketNo : '';
  const reference = docket || labelled;
  const known = suppliers.find((k) => k.abn === abn)?.supplier;
  const named = abn ? '' : namedSupplier(lines, suppliers);
  const supplier = known ?? (named || findSupplier(lines, words));
  const read = storeLine?.name ?? findStore(lines, SUPPLIERS[abn], supplier);
  const store = recallStore(read, supplier, filed) || read;
  const coded = findItems(lines);
  const plain = coded.length ? { items: [], units: null } : findPlainItems(lines);
  const listed = coded.length ? coded : plain.items;
  const fromItems = totalFromItems(lines, settleItems(listed, labelledTotal.value ?? 0).items, labelledTotal.value);
  const total = fromItems === null ? labelledTotal : { value: fromItems, source: '' };
  const gst = findGst(lines, total.value);
  const { items, why: settledWhy } = settleItems(listed, total.value ?? 0, gst.value ?? 0);
  // "Total for 7 items" counts what was bought, so the quantities have to come to it as well.
  const unitsWhy = plain.units && items.reduce((n, i) => n + (i.qty ?? 0), 0) !== plain.units
    ? `The docket says ${plain.units} items and the lines read come to a different count, so one was misread or missed.` : '';
  const itemsWhy = settledWhy || unitsWhy;

  const confidence = {
    // A passing checksum is proof, not an estimate, so a validated ABN is certain even
    // when the OCR was unsure of the digits. A name taken from it inherits that. A recalled
    // one rests on its tail and is checked by a person.
    abn: proved ? 100 : null,
    date: confidenceOf(date.source, words),
    total: total.value === null ? null : confidenceOf(total.value.toFixed(2), words),
    gst: gst.value === null ? null : confidenceOf(gst.value.toFixed(2), words),
    reference: confidenceOf(reference, words),
    // A name matched whole against one already on file is as good as one taken from the ABN.
    supplier: known || named ? 100 : confidenceOf(supplier.split(/\s+/)[0], words),
  };

  // A GST-inclusive total carries one eleventh in tax. When the two figures agree to the
  // cent they corroborate each other, which is stronger evidence than either word's
  // confidence score, so neither gets flagged.
  const corroborated = total.value !== null && gst.value !== null && gst.value > 0
    && (Math.abs(gst.value - total.value / 11) <= 0.02 || (!coded.length && taxableGst(lines, items, total.value, gst.value)));
  if (corroborated) { confidence.total = 100; confidence.gst = 100; }

  const check = [];
  const why = {};
  const flag = (field, reason) => {
    if (!check.includes(field)) { check.push(field); why[field] = reason; }
  };

  // Always, whenever a date was found. Nothing on a receipt cross-checks its date, and it
  // is the field the engine misread on both test receipts, at a confidence indistinguishable
  // from figures it got right. Confirming it is the only check that works.
  // The one exception: a docket that prints the date twice, in two places the reader saw separately, as
  // Coles does on the sale line and again on the card line. The same misread twice over is not a risk
  // worth a warning on every receipt.
  if (date.iso && !datedTwice(lines, date)) flag('date', 'Nothing on a receipt checks its date, so read this one off the paper.');

  if (recalled) {
    flag('abn', `Only the last ${recalled.digits} digits of the ABN came through. They match the ABN on file for ${known}, so the rest was filled in from that. Check it against the docket.`);
  }
  // A reference taken from the barcode number was confirmed by the store and register, but the receipt
  // number printed beside "Receipt:" is what a person would compare.
  if (docket) {
    flag('reference', 'The reference is the store, register and receipt number, read off the number under the barcode. Check the receipt number against the docket.');
  }
  if (fromItems !== null) {
    flag('total', `The total line did not read cleanly, so the total is the item lines added up, ${fromItems.toFixed(2)}, which is what the docket says was paid. Check it.`);
  }

  // The money pair failing to agree means at least one digit is wrong somewhere.
  /* The reason is the review screen's own GST check, so the screen lists one reason. The Yarrabilba docket
     of 2026-11-28 showed "do not agree, so one was misread" beside "some items look GST free", which
     contradict each other: GST under 1/11 is normal for food. */
  if (total.value !== null && gst.value > 0 && !corroborated) {
    const reason = checkGst(total.value, gst.value, items).message || 'The total and the GST do not agree, so one of them was misread.';
    flag('total', reason);
    flag('gst', reason);
  }

  if (itemsWhy) flag('items', itemsWhy);

  // Which fields read badly, named, so the note says where to look rather than that something somewhere
  // was poor. Every one carries the same sentence, and the page lists it once.
  const LABEL = { supplier: 'supplier', date: 'date', total: 'total', gst: 'GST', reference: 'reference', abn: 'ABN' };
  const blurred = Object.entries(confidence)
    .filter(([field, score]) => score !== null && score < LOW_CONFIDENCE && !check.includes(field)).map(([field]) => field);
  if (blurred.length) {
    const names = blurred.map((f) => LABEL[f] ?? f);
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    const message = `The ${list} did not scan clearly, so check ${names.length === 1 ? 'it' : 'them'} against the paper.`;
    for (const field of blurred) flag(field, message);
  }

  const missing = [];
  if (!supplier) missing.push('supplier');
  if (!date.iso) missing.push('date');
  if (total.value === null) missing.push('total');

  return {
    supplier,
    store,
    abn,
    date: date.iso,
    time,
    total: total.value ?? 0,
    gst: gst.value ?? 0,
    reference,
    items,     // { code, description, qty, unit, line }, a code only when its check digit passed
    confidence,
    corroborated,
    check,     // fields the page should mark for a second look
    why,       // and what to say about each
    missing,   // fields the parser could not find at all
    card: findCard(lines),   // the card that paid, as a key to learn: last four digits or POWERPASS
  };
}

/* How much of a receipt a parse actually recovered, 0 to 10.

   Used to choose between two readings of the same photograph: the touched-up image and
   the original. Flattening the lighting rescues a shadowed docket outright but can cost
   a rotated one, and no single rule decided that correctly on the benchmark, so the
   reader tries the treated image, scores what came back, and falls back to the untouched
   photograph when the score says the treatment did not work. Evidence per receipt rather
   than a threshold tuned on a handful of them.

   Corroboration is weighted highest because it is the only part that is checked rather
   than merely found. */
export function parseQuality(r) {
  if (!r || r.total === 0) return 0;
  let score = 2;                                  // a total at all
  if (r.date) score += 2;
  if (r.supplier) score += 1;
  if (r.reference) score += 1;
  if (r.abn) score += 1;                          // only ever set when the checksum passed
  if (r.corroborated) score += 3;
  return score;
}

// At or above this the reading stands on its own and the second pass is not worth the
// wait: a total, a date, and a GST figure that agrees with the total.
export const QUALITY_ENOUGH = 7;
