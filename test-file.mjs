// Filing a receipt into the receipts repo: public/file.js planning it and public/github.js committing it,
// against fake-github.mjs. No network, no token of any real account.
//
//   node test-file.mjs      needs python with openpyxl for the index.json round trip
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clean, folderSafe, vendorFolder, nextRef, duplicateOf, existing, planFiling, fileReceipt } from './public/file.js';
import { githubIO } from './public/github.js';
import { fakeGitHub } from './fake-github.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let n = 0, bad = 0;
function ok(what, condition, detail = '') {
  n++;
  if (condition) console.log(`ok ${n} ${what}`);
  else { bad++; console.log(`NOT OK ${n} ${what}${detail ? ` — ${detail}` : ''}`); }
}

const jpeg = (label) => `data:image/jpeg;base64,${Buffer.from(`fake jpeg ${label}`).toString('base64')}`;
const bunnings = {
  supplier: 'Bunnings Warehouse', store: 'Example Store', abn: '26008672179', date: '2026-09-11', time: '07:17',
  reference: '8103/01494662', total: '270.44', gst: '24.58', purchasedBy: 'Sam Crew', payment: 'PowerPass Card',
  category: 'Mixed', job: '12 Example Street', note: '',
  items: [{ code: '4892210181954', description: 'OUTDOOR SURFACE CLEANER', qty: 1, unit: 199, line: 199, category: 'Tools' },
          { code: '9312261107567', description: 'FENCE POST STEEL 180CM', qty: 4, unit: 17.86, line: 71.44, category: 'Materials' }],
};
const food = { supplier: "Hungry Jack's", store: '', abn: '25008747073', date: '2026-09-11', time: '13:58', reference: '20260911_2',
               total: '47.85', gst: '4.35', purchasedBy: 'Sam Crew', payment: 'Yarvo Pools Card', category: 'Food', job: '', note: '', items: [] };
const payload = (receipt, label = receipt.supplier) => ({
  receipt, image: { dataUrl: jpeg(`bw ${label}`), mediaType: 'image/jpeg' }, photos: { colour: jpeg(`colour ${label}`), bw: jpeg(`bw ${label}`) },
});
const NOW = () => new Date('2026-09-14T05:16:07.567Z');

/* ---------------------------------------------------------------- pure parts */
const c = clean({ ...bunnings, supplier: 'Bunnings\nWarehouse\t', note: 'x'.repeat(900) });
ok('clean strips newlines and tabs out of a field', c.supplier === 'Bunnings Warehouse', JSON.stringify(c.supplier));
ok('clean caps a note at 400 characters', c.note.length === 400);
ok('clean files a docket with items as what its items come to', clean({ ...bunnings, category: 'Food' }).category === 'Mixed');
ok('folderSafe takes out what Windows refuses in a folder name', folderSafe('A/B:C*D?"E<F>G|H. ') === 'A B C D E F G H');
ok('vendorFolder reuses a vendor across case and punctuation', vendorFolder(["Hungry Jack's"], 'HUNGRY JACKS') === "Hungry Jack's");
ok('vendorFolder starts a new vendor as the receipt names it', vendorFolder(["Hungry Jack's"], 'Reece Plumbing') === 'Reece Plumbing');
ok('vendorFolder gives a blank supplier a folder of its own', vendorFolder([], '  ') === 'Unknown supplier');
ok('nextRef is the printed date and time', nextRef('2026-09-11', '07:17', new Set()) === 'R-260911-0717');
ok('nextRef gives a second receipt at the same minute -2', nextRef('2026-09-11', '07:17', new Set(['R-260911-0717'])) === 'R-260911-0717-2');
ok('nextRef takes 0000 when no time is printed', nextRef('2026-09-10', '', new Set()) === 'R-260910-0000');

const idx = [{ folder: 'Bunnings Warehouse/R-260911-0717 Bunnings Warehouse 270.44', ref: 'R-260911-0717', supplier: 'Bunnings Warehouse', abn: '26008672179', reference: '8103/01494662' },
             { folder: 'Reece Plumbing/R-260912-0717 Reece Plumbing 110.00', ref: 'R-260912-0717', supplier: 'Reece Plumbing', abn: '', reference: 'INV-1' }];
ok('duplicateOf matches the same reference from the same ABN', duplicateOf(idx, bunnings)?.ref === 'R-260911-0717');
ok('duplicateOf matches a respaced reference', duplicateOf(idx, { ...bunnings, reference: ' 8103 / 01494662 ' })?.ref === 'R-260911-0717');
ok('duplicateOf does not match the same reference from another ABN', duplicateOf(idx, { ...bunnings, abn: '25008747073' }) === null);
ok('duplicateOf matches on supplier name when an ABN is missing', duplicateOf(idx, { supplier: 'reece plumbing', abn: '', reference: 'INV-1' })?.ref === 'R-260912-0717');
ok('duplicateOf never matches a receipt with no reference', duplicateOf(idx, { ...bunnings, reference: '' }) === null);

const have = existing(['captures/Bunnings Warehouse/R-260911-0717 Bunnings Warehouse 270.44/details.json',
                       'captures/R-260901-0900 Old Flat 1.00/details.json', 'index.json'], idx);
ok('existing drops an index entry whose folder was deleted', have.index.length === 1 && have.index[0].ref === 'R-260911-0717');
ok('existing takes references from folder names too, flat ones included', have.refs.has('R-260901-0900') && have.refs.has('R-260911-0717'));
ok('existing lists vendors only from folders filed by vendor', JSON.stringify(have.vendors) === JSON.stringify(['Bunnings Warehouse']));

let refused = '';
try { planFiling({ paths: [], index: [] }, payload({ ...bunnings, purchasedBy: '' })); } catch (e) { refused = e.message; }
ok('planFiling blocks an unsigned receipt', /Purchased by is required/.test(refused), refused);
refused = '';
try { planFiling({ paths: [], index: [] }, payload({ ...bunnings, items: [{ ...bunnings.items[0], code: '4892210181955' }, bunnings.items[1]] })); } catch (e) { refused = e.message; }
ok('planFiling refuses an item code that fails its check digit', /fails its check digit/.test(refused), refused);
refused = '';
try { planFiling({ paths: [], index: [] }, { receipt: food }); } catch (e) { refused = e.message; }
ok('planFiling refuses a receipt with no photo', /no photo or PDF/.test(refused), refused);

/* ---------------------------------------------------------------- through the fake GitHub */
const gh = fakeGitHub();
const io = () => githubIO({ repo: gh.repo, token: gh.token, fetch: gh.fetch });

const first = await fileReceipt(io(), payload(bunnings), { now: NOW });
const files = gh.files();
const dir = 'captures/Bunnings Warehouse/R-260911-0717 Bunnings Warehouse 270.44';
ok('a receipt files under its vendor, in a folder named by reference, supplier and total',
   first.folder === 'Bunnings Warehouse/R-260911-0717 Bunnings Warehouse 270.44' && ['colour.jpg', 'bw.jpg', 'details.json'].every((f) => files.has(`${dir}/${f}`)),
   JSON.stringify([...files.keys()]));
ok('and in one commit', gh.commitCount() === 1, String(gh.commitCount()));
const details = JSON.parse(files.get(`${dir}/details.json`));
ok('details.json carries the reference, the fields and the UTC sent time',
   details.ref === 'R-260911-0717' && details.total === 270.44 && details.category === 'Mixed' && details.items.length === 2
   && details.sentAt === '2026-09-14T05:16:07.567Z' && details.sentBy === 'Sam Crew');
ok('the photos are the colour original and the touch-up, byte for byte',
   files.get(`${dir}/colour.jpg`).toString() === 'fake jpeg colour Bunnings Warehouse' && files.get(`${dir}/bw.jpg`).toString() === 'fake jpeg bw Bunnings Warehouse');
const index1 = JSON.parse(files.get('index.json'));
ok('index.json lists it', index1.length === 1 && index1[0].folder === first.folder && index1[0].abn === '26008672179');
ok('fileReceipt hands back the known suppliers, for the reader to recall ABNs from',
   JSON.stringify(first.known) === JSON.stringify([{ supplier: 'Bunnings Warehouse', abn: '26008672179', store: bunnings.store ?? '' }]), JSON.stringify(first.known));
ok('the commit message names the reference, supplier and total', gh.messages()[0].startsWith('R-260911-0717 Bunnings Warehouse 270.44'), gh.messages()[0]);

const shouted = await fileReceipt(io(), payload({ ...bunnings, supplier: 'BUNNINGS WAREHOUSE', reference: 'T-2', time: '09:00' }), { now: NOW });
ok('a second spelling of the vendor files in the first one\'s folder', shouted.vendor === 'Bunnings Warehouse', shouted.folder);

const beforeDup = gh.commitCount();
const dup = await fileReceipt(io(), payload({ ...bunnings, payment: 'Yarvo Pools Card' }), { now: NOW });
ok('the same docket sent again is refused, naming where it is filed', dup.duplicate === first.folder, JSON.stringify(dup));
ok('and nothing is committed for it', gh.commitCount() === beforeDup);

gh.remove(`${dir}/`, 'delete the Bunnings docket to send it again');
const again = await fileReceipt(io(), payload(bunnings), { now: NOW });
ok('deleted on GitHub and sent again, it gets its reference back', again.ref === 'R-260911-0717' && again.folder === first.folder, JSON.stringify(again));

const pdf = await fileReceipt(io(), { receipt: { ...food, reference: 'PDF-1' }, image: { dataUrl: `data:application/pdf;base64,${Buffer.from('%PDF-1.4').toString('base64')}`, mediaType: 'application/pdf' } }, { now: NOW });
ok('a PDF is filed as receipt.pdf', gh.files().get(`captures/${pdf.folder}/receipt.pdf`)?.toString() === '%PDF-1.4', pdf.folder);

/* What the reader read, filed beside what was sent: the phone read the store and the total wrong and a
   person fixed them. The card the docket was paid with is never filed. */
{
  const read = { supplier: 'Hungry Jack\'s', store: 'MT UR', abn: '25008747073', date: '2026-09-11', time: '13:58',
                 reference: 'RD-1', total: 4.35, gst: 4.35, items: 0, card: '1234' };
  const r = await fileReceipt(io(), { ...payload({ ...food, reference: 'RD-1', store: 'Mt Gravatt' }), read }, { now: NOW });
  const d = JSON.parse(gh.files().get(`captures/${r.folder}/details.json`));
  ok('read: details.json keeps what was read and names the corrected fields',
     d.read?.store === 'MT UR' && d.read?.total === 4.35 && JSON.stringify(d.corrected) === JSON.stringify(['store', 'total']),
     JSON.stringify({ read: d.read, corrected: d.corrected }));
  ok('read: the card is not filed', !JSON.stringify(d).includes('1234'));
  const plain = await fileReceipt(io(), payload({ ...food, reference: 'RD-2' }), { now: NOW });
  const p = JSON.parse(gh.files().get(`captures/${plain.folder}/details.json`));
  ok('read: a receipt with nothing read, a PDF or typed in, carries no read and no corrected', !('read' in p) && !('corrected' in p));
  // From 2026-11-28 the page also sends what it filled in by itself, and a blank reading when it read nothing.
  const filled = { ...read, store: '', reference: 'RD-3', total: 47.85, payment: 'PowerPass Card', purchasedBy: 'Sam Crew' };
  const f = await fileReceipt(io(), { ...payload({ ...food, reference: 'RD-3' }), read: filled }, { now: NOW });
  const fd = JSON.parse(gh.files().get(`captures/${f.folder}/details.json`));
  ok('read: a learned card changed by hand is named, a remembered name kept is not',
     JSON.stringify(fd.corrected) === JSON.stringify(['payment']) && fd.read.payment === 'PowerPass Card', JSON.stringify(fd.corrected));
  const blank = { supplier: '', store: '', abn: '', date: '', time: '', reference: '', total: 0, gst: 0, items: 0, payment: '', purchasedBy: 'Sam Crew' };
  const t = await fileReceipt(io(), { ...payload({ ...food, reference: 'RD-4' }), read: blank }, { now: NOW });
  const td = JSON.parse(gh.files().get(`captures/${t.folder}/details.json`));
  ok('read: a receipt typed in with nothing read names every field typed',
     JSON.stringify(td.corrected) === JSON.stringify(['supplier', 'abn', 'date', 'time', 'reference', 'total', 'gst', 'payment']), JSON.stringify(td.corrected));
}

/* Several pages for one purchase: a two page invoice, or an invoice and its card slip. Each page after the
   first files beside it with its number on, and details.json lists them. */
{
  const two = { ...payload(food, 'page 1'), more: [{ image: { dataUrl: jpeg('bw page 2'), mediaType: 'image/jpeg' },
                                                     photos: { colour: jpeg('colour page 2'), bw: jpeg('bw page 2'), frame: jpeg('frame page 2') },
                                                     scan: { auto: true, ms: 900 } },
                                                   { image: { dataUrl: 'data:application/pdf;base64,JVBERi0=', mediaType: 'application/pdf' } }] };
  const plan = planFiling({ paths: [], index: [] }, two, NOW());
  const at = (f) => plan.files.find((x) => x.path.endsWith(`/${f}`));
  ok('pages: the second page files as colour-2.jpg, bw-2.jpg and frame-2.jpg beside the first',
     ['colour.jpg', 'bw.jpg', 'colour-2.jpg', 'bw-2.jpg', 'frame-2.jpg'].every(at)
     && Buffer.from(at('colour-2.jpg').base64, 'base64').toString() === 'fake jpeg colour page 2', plan.files.map((f) => f.path).join(', '));
  ok('pages: a PDF page files as receipt-3.pdf', !!at('receipt-3.pdf') && !at('colour-3.jpg'));
  const d = JSON.parse(at('details.json').text);
  ok('pages: details.json lists each page after the first with its own scan',
     d.pages?.length === 2 && d.pages[0].photos.colour === 'colour-2.jpg' && d.pages[0].scan?.auto === true
     && d.pages[1].photos.pdf === 'receipt-3.pdf' && d.photos.colour === 'colour.jpg', JSON.stringify(d.pages));
  let said = '';
  try { planFiling({ paths: [], index: [] }, { ...payload(food), more: [{ photos: {} }] }); } catch (e) { said = e.invalid && e.message; }
  let over = '';
  try { planFiling({ paths: [], index: [] }, { ...payload(food), more: Array(10).fill(two.more[0]) }); } catch (e) { over = e.invalid && e.message; }
  ok('pages: a page with nothing attached is refused by number, and 11 pages are over the limit',
     /Page 2 of the receipt has no photo/.test(said) && /11 pages is over the 10 page limit/.test(over), `${said} | ${over}`);
  ok('pages: a one page receipt lists no pages', !('pages' in JSON.parse(planFiling({ paths: [], index: [] }, payload(food), NOW())
     .files.find((x) => x.path.endsWith('details.json')).text)));
}

/* How the camera scan went. A scan whose corner a person moved files its frame, to replay against the next
   finder; one the finder got right files no frame. */
{
  const found = [{ x: 0.2, y: 0.1 }, { x: 0.8, y: 0.1 }, { x: 0.8, y: 0.9 }, { x: 0.2, y: 0.9 }];
  const fixed = [{ x: 0.25, y: 0.12 }, ...found.slice(1)];
  const helped = await fileReceipt(io(), { ...payload({ ...food, reference: 'SC-1' }),
    photos: { colour: jpeg('colour SC-1'), bw: jpeg('bw SC-1'), frame: jpeg('frame SC-1') },
    scan: { auto: true, ms: 1840, found, corners: fixed, moved: 0.051, why: null, frame: [3024, 4032], extra: 'dropped' } }, { now: NOW });
  const d = JSON.parse(gh.files().get(`captures/${helped.folder}/details.json`));
  ok('scan: a corrected scan files frame.jpg, the finder\'s corners and the moved ones',
     gh.files().get(`captures/${helped.folder}/frame.jpg`)?.toString() === 'fake jpeg frame SC-1' && d.photos.frame === 'frame.jpg'
     && d.scan.auto === true && d.scan.moved === 0.051 && d.scan.corners[0].x === 0.25 && d.scan.found[0].x === 0.2 && !('extra' in d.scan),
     JSON.stringify(d.scan));
  const clean = await fileReceipt(io(), { ...payload({ ...food, reference: 'SC-2' }),
    scan: { auto: true, ms: 900, found, corners: found, moved: 0, why: null, frame: [3024, 4032] } }, { now: NOW });
  ok('scan: a scan the finder got right files no frame', !gh.files().has(`captures/${clean.folder}/frame.jpg`));
  const wild = await fileReceipt(io(), { ...payload({ ...food, reference: 'SC-3' }),
    scan: { auto: 'yes', ms: -5, found: [{ x: 7, y: -2 }], corners: 'x', moved: 9, why: { why: 'off<script>', sides: ['top', 'bottom', 1, 2, 3] } } }, { now: NOW });
  const w = JSON.parse(gh.files().get(`captures/${wild.folder}/details.json`)).scan;
  ok('scan: what the phone sent is held to fields and ranges', w.auto === false && w.ms === 0 && w.found === null && w.corners === null
     && w.moved === 1 && w.why.why.length <= 12 && w.why.sides.length === 4, JSON.stringify(w));
}

/* Two phones at once. The second phone reads the repo, then the first files before it commits: GitHub refuses
   the second's ref update as not a fast forward, and it plans again on the newer copy. */
const race = fakeGitHub();
const raceIo = () => githubIO({ repo: race.repo, token: race.token, fetch: race.fetch });
const slow = raceIo();
const slowCommit = slow.commit;
let jumped = false;
slow.commit = async (args) => {
  if (!jumped) { jumped = true; await fileReceipt(raceIo(), payload(food), { now: NOW }); }
  return slowCommit(args);
};
const blobPosts = () => race.log.filter((l) => l.endsWith('/git/blobs') && l.startsWith('POST')).length;
const second = await fileReceipt(slow, payload({ ...food, supplier: 'Reece Plumbing', abn: '', reference: 'INV-1', category: 'Consumables' }), { now: NOW, retryDelay: 0 });
const raced = JSON.parse(race.files().get('index.json'));
const bothFiled = raced.length === 2 && race.commitCount() === 2 && race.refused === 1 && second.retried === 1;
ok(bothFiled ? 'race: both receipts filed, 2 commits, second retried' : 'race: both receipts filed',
   bothFiled, JSON.stringify({ index: raced.map((e) => e.folder), commits: race.commitCount(), refused: race.refused, second }));
// The first phone filed 4 blobs (2 photos, details, index); the second 4 the first time, and on its retry
// only details and index: the race moved it to R-260911-1358-2, and its photos were already up.
ok('the retry did not upload the photos again', blobPosts() === 10 && JSON.parse(race.files().get('index.json')).some((e) => e.ref === 'R-260911-1358-2'),
   `${blobPosts()} blob uploads`);

let why = {};
try { await fileReceipt(githubIO({ repo: gh.repo, token: 'wrong', fetch: gh.fetch }), payload(food)); } catch (e) { why = e; }
ok('a wrong receipts code is named as one', why.badToken === true && /refused the receipts code/.test(why.message), why.message);
why = {};
try { githubIO({ repo: gh.repo, token: '', fetch: gh.fetch }); } catch (e) { why = e; }
ok('no receipts code at all says where to paste one', why.noToken === true && /Receipts code/.test(why.message), why.message);
why = {};
try { await fileReceipt(githubIO({ repo: gh.repo, token: gh.token, fetch: () => Promise.reject(new TypeError('Failed to fetch')) }), payload(food)); } catch (e) { why = e; }
ok('no signal is reported as no connection', why.offline === true, why.message);

/* record.py writes index.json the way the phone does, so the Action's rebuild changes nothing it should not. */
const DUMP = path.join(tmpdir(), 'yarvo-test-file-dump');
rmSync(DUMP, { recursive: true, force: true });
for (const [p, buf] of gh.files()) { mkdirSync(path.dirname(path.join(DUMP, p)), { recursive: true }); writeFileSync(path.join(DUMP, p), buf); }
const phoneIndex = readFileSync(path.join(DUMP, 'index.json'));
const rec = spawnSync('python', [path.join(here, 'record.py'), DUMP], { encoding: 'utf8' });
const rebuilt = readFileSync(path.join(DUMP, 'index.json'));
ok('record.py rebuilds index.json byte for byte as the phone wrote it', rec.status === 0 && rebuilt.equals(phoneIndex),
   `${rec.stdout}${rec.stderr} ${rebuilt.length} vs ${phoneIndex.length} bytes`);
rmSync(path.join(DUMP, 'captures', 'Bunnings Warehouse'), { recursive: true, force: true });
spawnSync('python', [path.join(here, 'record.py'), DUMP], { encoding: 'utf8' });
const afterDelete = JSON.parse(readFileSync(path.join(DUMP, 'index.json'), 'utf8'));
// Left: every receipt filed above that was not Bunnings, counted off the repo rather than by hand.
const notBunnings = [...gh.files().keys()].filter((k) => /^captures\/(?!Bunnings)[^/]+\/[^/]+\/details\.json$/.test(k)).length;
ok('and drops the receipts whose folder was deleted', afterDelete.length === notBunnings && notBunnings > 0
   && afterDelete.every((e) => !e.folder.startsWith('Bunnings')),
   JSON.stringify(afterDelete.map((e) => e.folder)));

console.log(bad ? `test-file: FAILED ${bad} of ${n}` : `test-file: ok, ${n} checks`);
process.exit(bad ? 1 : 0);
