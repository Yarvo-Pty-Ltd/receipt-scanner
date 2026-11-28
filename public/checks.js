// Field checks shared by the browser form and the two functions, so a receipt cannot
// pass in one place and fail in the other. Plain ESM: the page imports it with a
// <script type="module">, the functions import it through the bundler.

// As of 2026-09-14: Food and Bulk Landscaping Supplies added, Fuel, Subcontractor and Freight dropped.
export const CATEGORIES = ['Materials', 'Tools', 'Hire', 'Consumables', 'Food',
                           'Bulk Landscaping Supplies', 'Other'];

/* A docket with item lines is categorised item by item, and its own category is what the items come
   to: their one category when they share it, Mixed when they do not, and blank while any item has none.
   The page shows it, the send function files it, and neither can disagree with the items. */
export function docketCategory(items) {
  const picked = (Array.isArray(items) ? items : []).map((i) => String(i?.category ?? '').trim());
  if (!picked.length || picked.includes('')) return '';
  return new Set(picked).size === 1 ? picked[0] : 'Mixed';
}
// The company cards a purchase goes on, as of 2026-09-14. Cash and account were dropped.
export const PAYMENTS = ['PowerPass Card', 'Yarvo Pools Card', 'Yarvo Landscaping Card'];

/* An ABN carries an 11 digit weighted checksum, so a digit the model misread off a
   faded docket is catchable here rather than at the bookkeeper's desk. Subtract 1 from
   the leading digit, weight all 11, and a valid ABN sums to a multiple of 89. */
const ABN_WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];

export function validAbn(abn) {
  const digits = String(abn ?? '').replace(/\s/g, '');
  if (!/^\d{11}$/.test(digits)) return false;
  const sum = [...digits].reduce(
    (acc, d, i) => acc + (Number(d) - (i === 0 ? 1 : 0)) * ABN_WEIGHTS[i], 0);
  return sum % 89 === 0;
}

export function formatAbn(abn) {
  const d = String(abn ?? '').replace(/\s/g, '');
  return /^\d{11}$/.test(d) ? `${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5, 8)} ${d.slice(8)}` : String(abn ?? '');
}

/* An EAN-13 product code, the barcode number Bunnings prints at the start of each item line, carries
   its own check digit: weight the thirteen digits 1, 3, 1, 3 and so on, and the sum is a multiple of
   ten. Any one misread digit breaks that. */
export function validEan(code) {
  const digits = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{13}$/.test(digits)) return false;
  return [...digits].reduce((sum, d, i) => sum + Number(d) * (i % 2 ? 3 : 1), 0) % 10 === 0;
}

/* GST is 1/11 of a GST-inclusive total, but only on the taxable part. A servo docket
   with a pie on it, or a supplier selling GST-free items, legitimately shows LESS than
   total/11 — so a plain "does not equal" test would cry wolf on ordinary receipts and
   teach the crew to click past the warning. More than total/11 is the impossible one.

   A supermarket docket marks its taxable lines ("% = Taxable items" on Coles), and the reader
   keeps that mark on each item as `taxable`. When the lines add up to the total, those marked
   lines say exactly what the GST should be, so a docket that is right is not put up for a second
   look. The Yarrabilba docket of 2026-11-11 is the case: 1.95 GST on 27.10, because the 5.60 of
   water is GST free, and the review screen called that a possible misread while the parser had
   already proved it. One mark lost to the scan is allowed for: the marked lines with one line
   added or taken away. Any wider search would explain almost any figure on a long docket. */
export function checkGst(total, gst, items = []) {
  const t = Number(total), g = Number(gst);
  if (!Number.isFinite(t) || t <= 0) return { level: 'error', message: 'Total must be an amount above zero.' };
  if (!Number.isFinite(g) || g < 0) return { level: 'error', message: 'GST must be zero or an amount above it.' };
  const max = t / 11;
  if (g > max + 0.02) {
    return { level: 'error',
             message: `GST of ${g.toFixed(2)} is above the ${max.toFixed(2)} that a GST-inclusive total of ${t.toFixed(2)} can carry. Check both figures.` };
  }
  if (g < max - 0.02) {
    const marked = taxableLines(items, t);
    if (marked && marked.explains(g)) return { level: 'ok', message: '' };
    if (marked) {
      return { level: 'note',
               message: `The lines marked taxable come to ${marked.taxable.toFixed(2)}, which carries ${(marked.taxable / 11).toFixed(2)} GST, not ${g.toFixed(2)}. Check the GST figure on the docket.` };
    }
    return { level: 'note',
             message: `GST is below 1/11 of the total, so some items look GST free. That is right for food, and wrong if the docket actually shows ${max.toFixed(2)}.` };
  }
  return { level: 'ok', message: '' };
}

/* Whether a docket's marked taxable lines account for its GST: true or false, or null when the docket
   marks none or its lines do not add up to its total. parse.js uses it too, so the reader and the
   review screen cannot disagree about the same docket. */
export function taxableExplains(items, total, gst) {
  const marked = taxableLines(items, Number(total));
  return marked ? marked.explains(Number(gst)) : null;
}

/* The docket's taxable lines, when it marks them and its lines add up to its total, or null. Worked
   in cents, so 0.1 + 0.2 never decides anything. */
function taxableLines(items, total) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length || !list.some((i) => i?.taxable === true)) return null;
  const cents = list.map((i) => Math.round(Number(i?.line) * 100));
  if (cents.some((c) => !Number.isFinite(c) || c < 0)) return null;
  if (cents.reduce((a, b) => a + b, 0) !== Math.round(total * 100)) return null;
  const taxed = list.reduce((s, i, n) => s + (i.taxable === true ? cents[n] : 0), 0);
  // Docket GST is the taxable part over eleven, rounded to the cent: within a cent either way.
  const fits = (c, g) => Math.abs(c / 11 - g * 100) <= 1.0001;
  return {
    taxable: taxed / 100,
    explains: (g) => fits(taxed, g)
      || list.some((i, n) => fits(i.taxable === true ? taxed - cents[n] : taxed + cents[n], g)),
  };
}

/* A receipt cannot be dated in the future, and a date years back is a misread year far
   more often than a genuinely old docket being filed now. */
export function checkDate(iso, today = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso ?? ''))) {
    return { level: 'error', message: 'Date must be a real date.' };
  }
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || iso !== d.toISOString().slice(0, 10)) {
    return { level: 'error', message: `Date ${iso} is not on the calendar.` };
  }
  const days = (Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - d.getTime()) / 86400000;
  if (days < 0) return { level: 'error', message: 'Date is in the future. Check the day and month are not swapped.' };
  if (days > 400) return { level: 'note', message: 'This receipt is over a year old. Check the year read correctly.' };
  return { level: 'ok', message: '' };
}

export function money(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : '';
}

/* DD/MM/YYYY for anything a person reads, matching the invoices Yarvo already sends.
   ISO stays in the payload. */
export function auDate(iso) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(iso ?? ''))
    ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : String(iso ?? '');
}

/* One place that decides whether a submission is fit to send: the Send button runs it on the form, and
   file.js runs it again on the cleaned fields before anything is committed. There is no server, so a
   holder of the receipts code who bypasses the page bypasses this too; the repo history is the remedy. */
export function validateSubmission(r) {
  const errors = [];
  const notes = [];
  const need = (field, label) => {
    if (!String(r?.[field] ?? '').trim()) errors.push(`${label} is required.`);
  };
  need('supplier', 'Supplier');
  need('purchasedBy', 'Purchased by');
  // Sent by is only asked for when the tick says someone other than the purchaser is sending it.
  if (r?.otherSender) need('sentBy', 'Sent by');
  need('payment', 'Payment method');

  // A docket with item lines is categorised item by item, and its own category is what they come to.
  const items = Array.isArray(r?.items) ? r.items : [];
  if (items.length) {
    items.forEach((item, i) => {
      const name = `Item ${i + 1} (${String(item?.description ?? '').slice(0, 40) || 'no description'})`;
      const category = String(item?.category ?? '').trim();
      if (!category) errors.push(`${name} needs a category.`);
      else if (!CATEGORIES.includes(category)) errors.push(`${name} has the category ${category}, which is not one of the listed ones.`);
    });
    const docket = docketCategory(items);
    if (docket && r?.category !== docket) errors.push(`Category ${r?.category || 'blank'} does not match the items, which come to ${docket}.`);
  } else {
    need('category', 'Category');
    if (r?.category && !CATEGORIES.includes(r.category)) errors.push(`Category ${r.category} is not one of the listed ones.`);
  }
  if (r?.payment && !PAYMENTS.includes(r.payment)) errors.push(`Payment method ${r.payment} is not one of the listed ones.`);

  for (const check of [checkDate(r?.date), checkGst(r?.total, r?.gst, r?.items)]) {
    if (check.level === 'error') errors.push(check.message);
    if (check.level === 'note') notes.push(check.message);
  }

  // The time printed on a receipt is optional; one that is given has to be a time of day.
  const time = String(r?.time ?? '').trim();
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) errors.push(`Time ${time} is not a time of day. Use 24 hour HH:MM, or clear it.`);

  // An ABN is not on every receipt and is not required under $82.50, so a missing one
  // passes. A present one that fails its own checksum is a misread, and blocking it here
  // is the whole reason the checksum is worth running.
  const abn = String(r?.abn ?? '').trim();
  if (abn && !validAbn(abn)) errors.push(`ABN ${formatAbn(abn)} fails its check digits, so it was misread. Correct it or clear it.`);

  // The reader lists a product code only once its check digit has passed, so one failing here was
  // changed on the way, and it must not reach accounts as a real product.
  for (const item of Array.isArray(r?.items) ? r.items : []) {
    const code = String(item?.code ?? '').trim();
    if (code && !validEan(code)) errors.push(`Item code ${code} fails its check digit, so it was misread. Scan the receipt again.`);
  }

  return { ok: errors.length === 0, errors, notes };
}
