// Turn the text an OCR engine produces into the seven fields a receipt needs.
//
// A pure function: text and per-word confidence in, fields out. Nothing here touches the
// DOM, the network or a clock, so test-parse.mjs runs it against real Tesseract output
// captured from real receipt images.
//
// Every rule below came from looking at what Tesseract actually returns, not from
// imagining it. The comments name the receipt that forced each one.
import { validAbn, validEan } from './checks.js';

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
};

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
const NOT_A_TOTAL = /SUB\s*-?\s*TOTA[L1I]|GST|TAX|CHANGE|TENDER|CASH|ROUNDING|SAVINGS|POINTS/i;
// The L can come back as a 1 or an I: ppu-paddle-ocr read a Bunnings docket's "Total $270.44"
// as "Tota1 $270.44" and found no total at all. The T and O go too: Tesseract read a Hungry
// Jack's card slip's "TOTAL $ 47.85" as "10TAL" on one photo and "TaTAL" on another.
const TOTAL_LABEL = /\b[T1][O0A]TA[L1I]S?\b|\bAMOUNT\s+(?:DUE|PAYABLE)\b|\bBALANCE\s+DUE\b/i;

/* Every total line, and when they disagree the amount printed most often on the docket. A
   docket prints its total on the total line, the card line and the card slip; a total line that
   borrowed a neighbour's amount holds a figure printed once. PaddleOCR v6 small moved each amount
   on a Hungry Jack's docket up a row, "GST Tax" / "Take Away Total 4.35" / "47.85", and 4.35 went
   to accounts as the total while 47.85 was printed three times below it. A tie keeps the first. */
function findTotal(lines) {
  const found = [];
  for (const line of lines) {
    if (!TOTAL_LABEL.test(line) || NOT_A_TOTAL.test(line)) continue;
    const value = lastMoneyOn(line);
    if (value !== null && value > 0) found.push({ value, source: line });
  }
  if (found.length < 2) return found[0] ?? { value: null, source: '' };
  const printed = (v) => lines.reduce((n, l) => n + [...l.matchAll(MONEY)].filter((m) => Math.abs(num(m[1]) - v) < 0.005).length, 0);
  return found.reduce((best, f) => (printed(f.value) > printed(best.value) ? f : best));
}

/* ---------------------------------------------------------------- GST
   "TAX INVOICE R-99812" carries digits and must not be read as a tax amount. */
const GST_LABEL = /\bGST\b|\bTAX\b/i;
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

function findSupplier(lines) {
  for (const line of lines.slice(0, 6)) {
    const trimmed = EDGE_NOISE.reduce((s, re) => s.replace(re, ''),
      line.replace(DOCUMENT_LABEL, ' ').replace(/\s{2,}/g, ' ').trim()).trim();
    // A line that was only a label is not a name, and neither is one naming the customer.
    if (trimmed.length < 3 || /:/.test(trimmed) || NOT_A_NAME.test(trimmed) || TO_THE_CUSTOMER.test(trimmed)) continue;
    if (!/[A-Za-z]{3}/.test(trimmed)) continue;
    /* "MITRE 1O SLACKS CREEK": RapidOCR and PaddleOCR read the benchmark's Mitre 10 docket
       with a letter O where the zero of a number belongs. Only an O straight after a digit and
       ending that number goes back to a zero, so a word such as OFFICEWORKS is left alone. */
    return trimmed.replace(/(\d)[Oo](?![A-Za-z])/g, (m, digit) => `${digit}0`).slice(0, 80);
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
const ITEM_END = /\bSU[BD]\s*-?\s*[TL][O0]?[TL]A|\b[T1][O0A]TA[L1I]/i;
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
   up to 2 cents and puts the list up for checking. Shared with combine.js. */
export function settleItems(items, total) {
  if (!items?.length) return { items: [], why: '' };
  const priced = (i) => (i.qty !== null && i.unit !== null ? Math.round(i.qty * i.unit * 100) / 100 : null);
  const sum = (list, value) => list.reduce((s, i) => s + (value(i) ?? NaN), 0);
  const same = (a, b) => Math.abs(a - b) < 0.005;
  const settled = total > 0 && !same(sum(items, (i) => i.line), total) && same(sum(items, priced), total)
    ? items.map((i) => ({ ...i, line: priced(i) }))
    : items;

  let why = '';
  if (settled.some((i) => !i.code)) {
    why = 'A product code failed its check digit, so it was left blank. Read it off the docket.';
  } else if (!(total > 0) || !same(sum(settled, (i) => i.line), total)) {
    why = 'The item lines do not add up to the total, so one of them was misread or missed.';
  } else if (settled.some((i) => priced(i) === null || !same(priced(i), i.line))) {
    why = "An item's quantity times its price does not match its line total, so one of them was misread.";
  }
  return { items: settled, why };
}

/* ---------------------------------------------------------------- the parse */
export function parseReceipt(text, words = []) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const abn = findAbn(String(text ?? ''));
  const date = findDate(lines);
  const time = findTime(lines, date.source);
  const total = findTotal(lines);
  const gst = findGst(lines, total.value);
  const reference = findReference(lines);
  const known = SUPPLIERS[abn];
  const supplier = known ?? findSupplier(lines);
  const store = findStore(lines, known, supplier);
  const { items, why: itemsWhy } = settleItems(findItems(lines), total.value ?? 0);

  const confidence = {
    // A passing checksum is proof, not an estimate, so a validated ABN is certain even
    // when the OCR was unsure of the digits. A name taken from it inherits that.
    abn: abn ? 100 : null,
    date: confidenceOf(date.source, words),
    total: total.value === null ? null : confidenceOf(total.value.toFixed(2), words),
    gst: gst.value === null ? null : confidenceOf(gst.value.toFixed(2), words),
    reference: confidenceOf(reference, words),
    supplier: known ? 100 : confidenceOf(supplier.split(/\s+/)[0], words),
  };

  // A GST-inclusive total carries one eleventh in tax. When the two figures agree to the
  // cent they corroborate each other, which is stronger evidence than either word's
  // confidence score, so neither gets flagged.
  const corroborated = total.value !== null && gst.value !== null && gst.value > 0
    && Math.abs(gst.value - total.value / 11) <= 0.02;
  if (corroborated) { confidence.total = 100; confidence.gst = 100; }

  const check = [];
  const why = {};
  const flag = (field, reason) => {
    if (!check.includes(field)) { check.push(field); why[field] = reason; }
  };

  // Always, whenever a date was found. Nothing on a receipt cross-checks its date, and it
  // is the field the engine misread on both test receipts, at a confidence indistinguishable
  // from figures it got right. Confirming it is the only check that works.
  if (date.iso) flag('date', 'Nothing on a receipt checks its date, so read this one off the paper.');

  // The money pair failing to agree means at least one digit is wrong somewhere.
  if (total.value !== null && gst.value > 0 && !corroborated) {
    flag('total', 'The total and the GST do not agree, so one of them was misread.');
    flag('gst', 'The total and the GST do not agree, so one of them was misread.');
  }

  if (itemsWhy) flag('items', itemsWhy);

  for (const [field, score] of Object.entries(confidence)) {
    if (score !== null && score < LOW_CONFIDENCE) {
      flag(field, 'The scan of this one was poor.');
    }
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
