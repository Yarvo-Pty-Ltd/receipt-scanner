// Filing a checked receipt in the receipts repo: which vendor folder it goes in, its internal reference,
// whether it is already filed, and the commit that puts it there. The planning is pure and the commit
// loop takes its storage as `io`, so the phone (github.js) and the tests (fake-github.mjs) run this
// same code.
//
// The repo is laid out as the laptop's receipts folder was, one level deeper:
//
//   captures/<vendor>/<R-YYMMDD-HHMM supplier total>/colour.jpg, bw.jpg, details.json
//                                                     colour-2.jpg, bw-2.jpg, ... for a second page on
//   index.json          one entry per receipt, what the duplicate check and the next reference need
//   transactions.xlsx   rebuilt from the folders by record.py, in the repo's GitHub Action
import { docketCategory, validateSubmission } from './checks.js';

const MAX_TEXT = 400;    // per free-text field: a note, not an essay
const MAX_ITEMS = 50;    // a trade docket runs to a few dozen lines; past that it is not one receipt
// GitHub takes far larger blobs. This is the size past which a file is not one photo of one docket.
const MAX_FILE = 10 * 1024 * 1024;
// One purchase can come on several pages: a docket too long for one photo, a two page invoice, an invoice
// and its card slip. Past ten it is a stack of receipts, not one.
export const MAX_PAGES = 10;

/* An amount on an item line, or null. Blank stays blank: an item whose price was not read must not
   be filed as $0.00. */
function figure(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e7 ? Math.round(n * 100) / 100 : null;
}

/* Trim and cap every field before it is validated or filed: what arrives here came off a form and a
   photo, and the free-text ones end up in folder names and the workbook. */
export function clean(raw) {
  const text = (v, cap = MAX_TEXT) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, cap);
  const items = (Array.isArray(raw?.items) ? raw.items : []).slice(0, MAX_ITEMS).map((i) => ({
    code: text(i?.code, 20).replace(/\s/g, ''),
    description: text(i?.description, 120),
    qty: figure(i?.qty), unit: figure(i?.unit), line: figure(i?.line),
    category: text(i?.category, 40),
  }));
  return {
    supplier: text(raw?.supplier, 120),
    store: text(raw?.store, 80),
    items,
    date: text(raw?.date, 10),
    time: text(raw?.time, 5),
    reference: text(raw?.reference, 60),
    total: text(raw?.total, 20),
    gst: text(raw?.gst, 20),
    abn: text(raw?.abn, 20).replace(/\s/g, ''),
    // A phone holding a receipt from before Purchased by existed sends submittedBy.
    purchasedBy: text(raw?.purchasedBy ?? raw?.submittedBy, 80),
    otherSender: raw?.otherSender === true,
    sentBy: text(raw?.sentBy, 80),
    payment: text(raw?.payment, 20),
    // A docket with items is filed as what its items come to, whatever the page sent.
    category: items.length ? docketCategory(items) : text(raw?.category, 30),
    job: text(raw?.job, 120),
    note: String(raw?.note ?? '').trim().slice(0, MAX_TEXT),
  };
}

// Windows refuses these in a folder name, and the repo is cloned onto Windows. A supplier name is
// typed or read off a photo.
export const folderSafe = (s) => String(s ?? '').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ')
  .trim().replace(/[. ]+$/, '');

// The duplicate rule compares references and ABNs with the spacing taken out, as it always has.
const squash = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, '');
// Vendors match on letters and digits only, so "HUNGRY JACKS" files beside "Hungry Jack's".
const vendorKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/* The folder a supplier's receipts go in: an existing one that names the same vendor, so the first
   spelling filed is kept, or a new one named as this receipt names it. */
export function vendorFolder(vendors, supplier) {
  const key = vendorKey(supplier);
  const found = key && vendors.find((v) => vendorKey(v) === key);
  return found || folderSafe(supplier).slice(0, 60) || 'Unknown supplier';
}

/* The internal reference, R-YYMMDD-HHMM from the date and time printed on the receipt. References sort in
   the order the receipts were made whatever order they are sent in, and none ever changes, which a count
   ordered by time could not promise. No printed time is 0000; a second receipt at the same minute takes -2. */
export function nextRef(date, time, taken) {
  const base = `R-${String(date).slice(2).replaceAll('-', '')}-${(time || '00:00').replace(':', '')}`;
  let ref = base;
  for (let n = 2; taken.has(ref); n++) ref = `${base}-${n}`;
  return ref;
}

/* A receipt sent twice would be counted twice, so one whose reference is already filed from the same
   issuer is refused: the ABN when both carry one, the supplier name when either does not. A receipt with
   no reference is never matched, since two coffees at one price on one day are two receipts. */
export function duplicateOf(index, r) {
  if (!squash(r?.reference)) return null;
  return index.find((d) => squash(d.reference) === squash(r.reference)
    && (squash(d.abn) && squash(r.abn) ? squash(d.abn) === squash(r.abn) : squash(d.supplier) === squash(r.supplier))) ?? null;
}

/* A receipt that can never be filed as it stands, whatever the signal: the phone stops holding it and says
   why, rather than retrying it for ever. Every other failure is worth another try. */
const invalid = (message) => Object.assign(new Error(message), { invalid: true });

/* What the reader made of the docket, beside what was sent, so each receipt shows which fields a person
   had to correct. The card is left out: it stays on the phone. Items are compared by count. */
const READ_FIELDS = ['supplier', 'store', 'abn', 'date', 'time', 'reference', 'total', 'gst'];
/* What the phone filled in by itself besides the docket: the card it learned and the name it remembered.
   Compared only when the page sent them, so a receipt queued before 2026-11-28 does not show them changed. */
const FILLED_FIELDS = ['payment', 'purchasedBy'];

function readBack(read) {
  if (!read || typeof read !== 'object') return null;
  const out = {};
  for (const f of READ_FIELDS) out[f] = ['total', 'gst'].includes(f) ? Number(read[f]) || 0 : String(read[f] ?? '').trim().slice(0, 120);
  out.items = Number.isInteger(read.items) && read.items >= 0 ? read.items : 0;
  for (const f of FILLED_FIELDS) if (f in read) out[f] = String(read[f] ?? '').trim().slice(0, 120);
  return out;
}

function corrections(read, filed) {
  if (!read) return null;
  const same = (f) => (['total', 'gst'].includes(f)
    ? Math.abs(Number(read[f]) - Number(filed[f])) < 0.005
    : String(read[f]).replace(/\s/g, '').toLowerCase() === String(filed[f] ?? '').replace(/\s/g, '').toLowerCase());
  const changed = [...READ_FIELDS, ...FILLED_FIELDS.filter((f) => f in read)].filter((f) => !same(f));
  if (read.items !== (filed.items?.length ?? 0)) changed.push('items');
  return changed;
}

/* How the camera scan went, as the page reports it, kept to the fields the finder's tuning needs and to
   numbers in range: this came off a phone. Corners are fractions of the frame. */
function scanBack(scan) {
  if (!scan || typeof scan !== 'object') return null;
  const frac = (v) => (Number.isFinite(Number(v)) ? Math.min(1, Math.max(0, Math.round(Number(v) * 1e4) / 1e4)) : 0);
  const quad = (q) => (Array.isArray(q) && q.length === 4 ? q.map((p) => ({ x: frac(p?.x), y: frac(p?.y) })) : null);
  const why = scan.why && typeof scan.why === 'object' ? { why: String(scan.why.why ?? '').slice(0, 12),
    ...(Array.isArray(scan.why.sides) ? { sides: scan.why.sides.map((x) => String(x).slice(0, 6)).slice(0, 4) } : {}) } : null;
  return { auto: scan.auto === true, ms: Math.max(0, Math.min(6e5, Math.round(Number(scan.ms) || 0))), found: quad(scan.found),
           corners: quad(scan.corners), moved: scan.moved === null || scan.moved === undefined ? null : frac(scan.moved), why,
           frame: Array.isArray(scan.frame) ? scan.frame.slice(0, 2).map((v) => Math.max(0, Math.round(Number(v) || 0))) : null };
}

const dataUrlBase64 = (dataUrl, types) => {
  const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl ?? '');
  if (!m || !types.includes(m[1].toLowerCase())) return null;
  const data = m[2].replace(/\s/g, '');
  if (data.length * 3 / 4 > MAX_FILE) throw invalid(`A photo of ${(data.length * 3 / 4 / 1048576).toFixed(1)} MB is over the 10 MB limit.`);
  return data;
};

/* What the repo holds now, reduced to what filing needs. `paths` is every file in the repo. An index entry
   whose folder is gone was deleted on purpose, to send that receipt again, so it no longer counts. */
export function existing(paths, index) {
  const folders = new Set(), vendors = new Set(), refs = new Set();
  for (const p of paths) {
    const m = /^captures\/(.+)\/details\.json$/.exec(p);
    if (!m) continue;
    folders.add(m[1]);
    const parts = m[1].split('/');
    if (parts.length === 2) vendors.add(parts[0]);
    const ref = /^(R-\d{6}-\d{4}(?:-\d+)?) /.exec(parts.at(-1));
    if (ref) refs.add(ref[1]);
  }
  const live = (Array.isArray(index) ? index : []).filter((e) => e && folders.has(e.folder));
  for (const e of live) if (e.ref) refs.add(e.ref);
  return { folders, vendors: [...vendors].sort(), refs, index: live };
}

/* Everything one filing writes, or the folder that already holds this receipt. */
export function planFiling({ paths, index }, payload, now = new Date()) {
  const r = clean(payload?.receipt);
  const { ok, errors } = validateSubmission(r);
  if (!ok) throw invalid(errors.join(' '));

  const have = existing(paths, index);
  const dup = duplicateOf(have.index, r);
  if (dup) return { duplicate: dup.folder };

  const ref = nextRef(r.date, r.time, have.refs);
  const vendor = vendorFolder(have.vendors, r.supplier);
  const base = folderSafe(`${ref} ${r.supplier} ${Number(r.total).toFixed(2)}`).slice(0, 100) || ref;
  let name = base;
  for (let n = 2; have.folders.has(`${vendor}/${name}`); n++) name = `${base} (${n})`;
  const folder = `${vendor}/${name}`;
  const dir = `captures/${folder}`;

  const images = ['image/jpeg', 'image/png', 'image/webp'];
  const colour = dataUrlBase64(payload?.photos?.colour, images);
  const bw = dataUrlBase64(payload?.photos?.bw, images) ?? dataUrlBase64(payload?.image?.dataUrl, images);
  const pdf = dataUrlBase64(payload?.image?.dataUrl, ['application/pdf']);
  // The camera frame the finder needed help with, kept to replay against the next version of the finder.
  const frame = dataUrlBase64(payload?.photos?.frame, ['image/jpeg']);
  if (!colour && !bw && !pdf) throw invalid('The receipt has no photo or PDF attached, so there is nothing to file.');

  // Every page after the first, as the page sends it: the same shape as the first, under payload.more.
  const more = Array.isArray(payload?.more) ? payload.more : [];
  if (more.length + 1 > MAX_PAGES) throw invalid(`A receipt of ${more.length + 1} pages is over the ${MAX_PAGES} page limit. Send it as separate receipts.`);
  const pages = more.map((p, i) => {
    const n = i + 2;
    const page = {
      n,
      colour: dataUrlBase64(p?.photos?.colour, images),
      bw: dataUrlBase64(p?.photos?.bw, images) ?? dataUrlBase64(p?.image?.dataUrl, images),
      pdf: dataUrlBase64(p?.image?.dataUrl, ['application/pdf']),
      frame: dataUrlBase64(p?.photos?.frame, ['image/jpeg']),
      scan: scanBack(p?.scan),
    };
    if (!page.colour && !page.bw && !page.pdf) throw invalid(`Page ${n} of the receipt has no photo or PDF attached. Remove it and add it again.`);
    return page;
  });

  const details = {
    ref, supplier: r.supplier, store: r.store, abn: r.abn, date: r.date, time: r.time, reference: r.reference,
    total: Number(r.total), gst: Number(r.gst), category: r.category, payment: r.payment, job: r.job,
    purchasedBy: r.purchasedBy, sentBy: r.otherSender && r.sentBy ? r.sentBy : r.purchasedBy,
    note: r.note, items: r.items, sentAt: now.toISOString(),
    photos: { colour: colour ? 'colour.jpg' : null, bw: bw ? 'bw.jpg' : null, ...(pdf ? { pdf: 'receipt.pdf' } : {}),
              ...(frame ? { frame: 'frame.jpg' } : {}) },
  };
  const scan = scanBack(payload?.scan);
  if (scan) details.scan = scan;
  if (pages.length) {
    details.pages = pages.map((p) => ({
      photos: { colour: p.colour ? `colour-${p.n}.jpg` : null, bw: p.bw ? `bw-${p.n}.jpg` : null,
                ...(p.pdf ? { pdf: `receipt-${p.n}.pdf` } : {}), ...(p.frame ? { frame: `frame-${p.n}.jpg` } : {}) },
      ...(p.scan ? { scan: p.scan } : {}),
    }));
  }
  const read = readBack(payload?.read);
  if (read) { details.read = read; details.corrected = corrections(read, details); }
  const entry = { folder, ref, supplier: r.supplier, abn: r.abn, reference: r.reference, store: r.store ?? '' };
  // The same shape and order record.py writes, so its rebuild in the Action is a no-op when nothing was deleted.
  const index_ = [...have.index, entry].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : a.folder < b.folder ? -1 : 1));

  const files = [
    colour && { path: `${dir}/colour.jpg`, base64: colour },
    frame && { path: `${dir}/frame.jpg`, base64: frame },
    bw && { path: `${dir}/bw.jpg`, base64: bw },
    pdf && { path: `${dir}/receipt.pdf`, base64: pdf },
    ...pages.flatMap((p) => [
      p.colour && { path: `${dir}/colour-${p.n}.jpg`, base64: p.colour },
      p.frame && { path: `${dir}/frame-${p.n}.jpg`, base64: p.frame },
      p.bw && { path: `${dir}/bw-${p.n}.jpg`, base64: p.bw },
      p.pdf && { path: `${dir}/receipt-${p.n}.pdf`, base64: p.pdf },
    ]),
    { path: `${dir}/details.json`, text: `${JSON.stringify(details, null, 2)}\n` },
    { path: 'index.json', text: `${JSON.stringify(index_, null, 2)}\n` },
  ].filter(Boolean);

  const message = `${ref} ${r.supplier} ${money2(r.total)}\n\n${r.category}, ${r.payment}${r.job ? `, ${r.job}` : ''}, purchased by ${r.purchasedBy}`;
  // Every supplier on file with its ABN and every store filed under it, for the reader to name the next
  // docket from and to put a misread store name back the way it was filed. One entry per combination.
  const seen = new Set();
  const known = index_.filter((e) => e.abn || e.store)
    .map(({ supplier, abn, store }) => ({ supplier, abn: abn ?? '', store: store ?? '' }))
    .filter((k) => { const key = JSON.stringify(k); return !seen.has(key) && seen.add(key); });
  return { ref, vendor, folder, files, message, known };
}

const money2 = (v) => Number(v).toFixed(2);

/* Reads the repo, plans the filing and commits it. The commit names the version it read; if another phone
   filed in between, GitHub refuses it as not a fast forward and the plan is made again on the newer copy,
   so both receipts land and neither takes the other's reference. `io.snapshot()` resolves
   { head, tree, paths, index }; `io.commit({ head, tree, files, message })` resolves the new commit or
   rejects with { conflict: true }. */
export async function fileReceipt(io, payload, { tries = 5, now = () => new Date(), retryDelay } = {}) {
  for (let t = 1; ; t++) {
    const snap = await io.snapshot();
    const plan = planFiling(snap, payload, now());
    if (plan.duplicate) return { duplicate: plan.duplicate };
    try {
      await io.commit({ head: snap.head, tree: snap.tree, files: plan.files, message: plan.message });
      return { ref: plan.ref, vendor: plan.vendor, folder: plan.folder, known: plan.known, retried: t - 1 };
    } catch (e) {
      if (!e?.conflict || t >= tries) throw e;
      await new Promise((r) => setTimeout(r, retryDelay ?? 400 * t));
    }
  }
}
