// The receipts record, end to end: receipts filed the way the phone files them, through public/file.js
// and public/github.js into fake-github.mjs, written out as a clone of the repo would be, and record.py
// keeping transactions.xlsx and index.json in step with the folders. Against a scratch folder under
// %TEMP%, never the real receipts.
//
//   node test-save.mjs     needs python with openpyxl and Pillow; Excel or LibreOffice for the recalc line
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, rmSync, mkdirSync, chmodSync, copyFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileReceipt } from './public/file.js';
import { githubIO } from './public/github.js';
import { fakeGitHub } from './fake-github.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(tmpdir(), 'yarvo-receipts-test');
const SRC = path.join(tmpdir(), 'yarvo-receipts-test-src');
const RECALC = path.join(process.env.USERPROFILE ?? '', '.claude', 'skills', 'xlsx', 'scripts', 'recalc.py');

let bad = 0;
const report = (line, pass) => { console.log(line); if (!pass) bad++; };
const py = (args) => spawnSync('python', args, { encoding: 'utf8' });
const CAPTURES = path.join(DIR, 'captures');
const dirs = (d) => (existsSync(d) ? readdirSync(d) : []).filter((n) => statSync(path.join(d, n)).isDirectory()).sort();
// Every receipt folder, as <vendor>/<receipt>.
const folders = () => dirs(CAPTURES).flatMap((v) => dirs(path.join(CAPTURES, v)).map((r) => `${v}/${r}`));

rmSync(DIR, { recursive: true, force: true });
rmSync(SRC, { recursive: true, force: true });
mkdirSync(DIR, { recursive: true });
mkdirSync(SRC, { recursive: true });

// Two photographs to send: colour bands, and a flat grey like the touch-up produces.
const made = py(['-c', [
  'import sys',
  'from PIL import Image',
  'c = Image.new("RGB", (400, 600))',
  'for y in range(0, 600, 100): c.paste((200, 40, 40) if (y // 100) % 2 == 0 else (40, 60, 200), (0, y, 400, y + 100))',
  'c.save(sys.argv[1], quality=90)',
  'Image.new("RGB", (400, 600), (128, 128, 128)).save(sys.argv[2], quality=90)',
].join('\n'), path.join(SRC, 'colour.jpg'), path.join(SRC, 'bw.jpg')]);
if (made.status !== 0) { console.log(`test-save: could not make test photos: ${made.stderr}`); process.exit(1); }

const dataUrl = (f) => `data:image/jpeg;base64,${readFileSync(f).toString('base64')}`;
const colour = dataUrl(path.join(SRC, 'colour.jpg'));
const bw = dataUrl(path.join(SRC, 'bw.jpg'));

const gh = fakeGitHub();
const post = async (receipt) => {
  try {
    const filed = await fileReceipt(githubIO({ repo: gh.repo, token: gh.token, fetch: gh.fetch }),
                                    { receipt, image: { dataUrl: bw, mediaType: 'image/jpeg' }, photos: { colour, bw } }, { retryDelay: 0 });
    return filed.duplicate ? { status: 409, error: `This receipt is already filed as "${filed.duplicate}".` } : { status: 200, ...filed };
  } catch (e) {
    return { status: 400, error: e.message };
  }
};
// The repo's files written out over DIR. The workbook is not in the fake repo, so it survives between runs as it
// does in the Action's checkout, and a folder deleted in the repo is gone here too.
const pull = () => {
  rmSync(CAPTURES, { recursive: true, force: true });
  for (const [p, buf] of gh.files()) { mkdirSync(path.dirname(path.join(DIR, p)), { recursive: true }); writeFileSync(path.join(DIR, p), buf); }
};
const record = () => { pull(); return py([path.join(here, 'record.py'), DIR]); };

{
  const first = {
    supplier: 'Bunnings Warehouse', store: 'MT GRAVATT', abn: '26008672179', date: '2026-09-11', reference: '8103/01494662',
    total: '270.44', gst: '24.58', time: '07:17', purchasedBy: 'Sam Crew', payment: 'PowerPass Card', category: 'Materials',
    job: '12 Example Street', note: '',
    // Tools and Materials, so the docket files as Mixed and By category has to split it by line.
    items: [{ code: '4892210181954', description: 'OUTDOOR SURFACE CLEANER RYOBI 18V SKIN OSC1800', qty: 1, unit: 199, line: 199, category: 'Tools' },
            { code: '9312261107567', description: 'FENCE POST STEEL ULTRAPOST 180CM PREMIUM BLACK 10756', qty: 4, unit: 17.86, line: 71.44, category: 'Materials' }],
  };
  const second = { ...first, supplier: 'Reece Plumbing', store: '', items: [], date: '2026-09-12', reference: 'INV-220841',
                   total: '110.00', gst: '10.00', category: 'Consumables', job: '8 Sample Court',
                   payment: 'Yarvo Pools Card', otherSender: true, sentBy: 'Alex Crew' };

  const s1 = await post(first);
  const s2 = await post(second);
  pull();
  const names = folders();
  const BUNNINGS = 'Bunnings Warehouse/R-260911-0717 Bunnings Warehouse 270.44';
  const one = path.join(CAPTURES, BUNNINGS);
  const files = ['colour.jpg', 'bw.jpg', 'details.json'];
  const held = existsSync(one) ? files.filter((f) => existsSync(path.join(one, f))) : [];
  report(held.length === 3 && names.length === 2 && s1.status === 200 && s2.status === 200
    ? `save: folder ok, ${names.length} folders: ${names.join(' | ')}`
    : `save: FAIL sends ${s1.status}/${s2.status}, folders ${JSON.stringify(names)}, files ${JSON.stringify(held)}`,
    held.length === 3 && names.length === 2);

  // A resend of the Bunnings docket with its payment and job changed: refused, and nothing committed.
  const commitsBefore = gh.commitCount();
  const d1 = await post({ ...first, payment: 'Yarvo Pools Card', job: '8 Sample Court' });
  const d2 = await post({ ...first, reference: ' 8103 / 01494662 ' });
  pull();
  const still = folders().length;
  const named = String(d1.error ?? '').includes(BUNNINGS);
  const dupOk = d1.status === 409 && d2.status === 409 && gh.commitCount() === commitsBefore && still === 2 && named;
  report(dupOk
    ? `duplicate: refused ${d1.status}, no commit, still ${still} folders, respaced reference refused too, message names ${BUNNINGS}`
    : `duplicate: FAIL sends ${d1.status}/${d2.status}, commits ${commitsBefore} to ${gh.commitCount()}, folders ${still}, said ${JSON.stringify(d1.error)}`,
    dupOk);

  const details = existsSync(path.join(one, 'details.json')) ? JSON.parse(readFileSync(path.join(one, 'details.json'), 'utf8')) : {};
  report(details.total === 270.44 && details.gst === 24.58 && details.supplier === 'Bunnings Warehouse' && /Z$/.test(details.sentAt ?? '')
    ? 'details: fields and UTC sent time recorded'
    : `details: FAIL ${JSON.stringify(details)}`, details.total === 270.44);

  // The internal reference, asked for on 2026-09-14: the printed date and time, in details.json, the
  // folder name and the answer the Sent screen shows.
  const refOk = details.ref === 'R-260911-0717' && names.includes(BUNNINGS) && s1.ref === 'R-260911-0717';
  report(refOk
    ? `ref: details.json ${details.ref}, folder ${BUNNINGS}, answered ${s1.ref}`
    : `ref: FAIL details ${details.ref}, folders ${JSON.stringify(names)}, answered ${JSON.stringify(s1)}`, refOk);

  // Mean spread between the colour channels: a colour photo has plenty, a grey one close to none.
  const spread = py(['-c', [
    'import sys',
    'from PIL import Image, ImageStat, ImageChops',
    'def spread(p):',
    '    r, g, b = Image.open(p).convert("RGB").split()',
    '    return ImageStat.Stat(ImageChops.difference(r, g)).mean[0] + ImageStat.Stat(ImageChops.difference(g, b)).mean[0]',
    'print(round(spread(sys.argv[1]), 2), round(spread(sys.argv[2]), 2))',
  ].join('\n'), path.join(one, 'colour.jpg'), path.join(one, 'bw.jpg')]);
  const [cSpread, bSpread] = spread.stdout.trim().split(/\s+/).map(Number);
  report(cSpread > 20 && bSpread < 2
    ? `photos: colour yes, bw grey yes (channel spread ${cSpread} and ${bSpread})`
    : `photos: FAIL channel spread colour ${cSpread}, bw ${bSpread} ${spread.stderr}`, cSpread > 20 && bSpread < 2);

  record();
  const again = record();
  const counted = py(['-c', [
    'import sys',
    'from openpyxl import load_workbook',
    'ws = load_workbook(sys.argv[1])["Transactions Log"]',
    'link = ws.cell(row=2, column=14).hyperlink',
    'print(sum(1 for r in range(2, ws.max_row + 1) if ws.cell(row=r, column=14).value), link.target if link else "")',
  ].join('\n'), path.join(DIR, 'transactions.xlsx')]);
  const [rowText, link = ''] = counted.stdout.trim().split(/\s(.+)/);
  const rows = Number(rowText);
  const linked = link === `captures/${BUNNINGS}`;
  report(rows === 2 && again.status === 0 && linked
    ? `rows: 2 folders, ${rows} rows after recording twice, first linked to ${link}`
    : `rows: FAIL ${rows} rows, link ${JSON.stringify(link)}, record said ${again.stdout}${again.stderr}`, rows === 2 && linked);

  // The store and the item lines, asked for on 2026-09-14: in details.json, in column Q of the log,
  // and a row per item on the Items tab. Only the Bunnings docket carries items.
  const itemsSeen = py(['-c', [
    'import sys, json',
    'from openpyxl import load_workbook',
    'wb = load_workbook(sys.argv[1]); l = wb["Transactions Log"]; t = wb["Items"]',
    'rows = [[t.cell(row=r, column=c).value for c in (3, 4, 7, 9, 10, 11)] for r in range(2, t.max_row + 1) if t.cell(row=r, column=12).value]',
    'cats = [[t.cell(row=r, column=c).value for c in (13, 14, 15)] for r in range(2, t.max_row + 1) if t.cell(row=r, column=12).value]',
    'print(json.dumps({"q": l["Q1"].value, "stores": {l.cell(row=r, column=3).value: l.cell(row=r, column=17).value for r in range(2, l.max_row + 1)}, "rows": rows, "cats": cats, "heads": [l["E1"].value, t["E1"].value]}))',
  ].join('\n'), path.join(DIR, 'transactions.xlsx')]);
  let items = {};
  try { items = JSON.parse(itemsSeen.stdout.trim()); } catch { items = { error: itemsSeen.stderr }; }
  const itemRows = JSON.stringify(items.rows) === JSON.stringify([
    ['Bunnings Warehouse', 'MT GRAVATT', '4892210181954', 1, 199, 199],
    ['Bunnings Warehouse', 'MT GRAVATT', '9312261107567', 4, 17.86, 71.44]]);
  const itemsFiled = details.store === 'MT GRAVATT' && details.items?.length === 2 && details.items[1].line === 71.44
    && details.items[1].code === '9312261107567';
  const storeLogged = items.q === 'Store' && items.stores?.['Bunnings Warehouse'] === 'MT GRAVATT';
  report(itemRows && itemsFiled && storeLogged
    ? `items: details.json carries the store and ${details.items.length} items, Items tab has ${items.rows.length} rows, Store in column Q`
    : `items: FAIL filed ${JSON.stringify({ store: details.store, items: details.items })}, workbook ${JSON.stringify(items)}`,
    itemRows && itemsFiled && storeLogged);

  // Internal reference on the end of both tabs, column R of the log and P of Items, so Store keeps Q.
  const internal = py(['-c', [
    'import sys, json',
    'from openpyxl import load_workbook',
    'wb = load_workbook(sys.argv[1]); l = wb["Transactions Log"]; t = wb["Items"]',
    'print(json.dumps({"heads": [l["R1"].value, t["P1"].value, l["Q1"].value], "log": {l.cell(row=r, column=3).value: l.cell(row=r, column=18).value for r in range(2, l.max_row + 1)}, "items": [t.cell(row=r, column=16).value for r in range(2, t.max_row + 1)]}))',
  ].join('\n'), path.join(DIR, 'transactions.xlsx')]);
  let inWorkbook = {};
  try { inWorkbook = JSON.parse(internal.stdout.trim()); } catch { inWorkbook = { error: internal.stderr }; }
  const internalOk = JSON.stringify(inWorkbook.heads) === JSON.stringify(['Internal reference', 'Internal reference', 'Store'])
    && inWorkbook.log?.['Bunnings Warehouse'] === 'R-260911-0717' && inWorkbook.log?.['Reece Plumbing'] === 'R-260912-0717'
    && JSON.stringify(inWorkbook.items) === JSON.stringify(['R-260911-0717', 'R-260911-0717']);
  report(internalOk
    ? 'internal: log R and Items P head Internal reference, Bunnings R-260911-0717 on the log and both item rows, Store still Q'
    : `internal: FAIL ${JSON.stringify(inWorkbook)}`, internalOk);

  // A category per item, asked for the same day: Tools and Materials make the docket Mixed, and its GST
  // is split across the two lines by line total. Both tabs head the reference External reference.
  const catsOk = details.category === 'Mixed'
    && JSON.stringify(items.cats) === JSON.stringify([['Tools', 18.09, 'Mixed'], ['Materials', 6.49, 'Mixed']])
    && JSON.stringify(items.heads) === JSON.stringify(['External reference', 'External reference']);
  report(catsOk
    ? 'categories: details.json files the docket as Mixed, Items tab Category Tools and Materials with GST share 18.09 and 6.49, both tabs head the reference External reference'
    : `categories: FAIL docket ${details.category}, workbook ${JSON.stringify({ cats: items.cats, heads: items.heads })}`, catsOk);

  // Purchased by in column I, Sent by and Receipt time on the end in O and P, and the Dashboard's
  // By payment naming the three cards.
  const people = py(['-c', [
    'import sys, json',
    'from openpyxl import load_workbook',
    'wb = load_workbook(sys.argv[1]); l = wb["Transactions Log"]; d = wb["Dashboard"]',
    'rows = {l.cell(row=r, column=3).value: [l.cell(row=r, column=c).value for c in (9, 15, 16)] for r in range(2, l.max_row + 1)}',
    'print(json.dumps({"rows": rows, "cards": [d.cell(row=r, column=1).value for r in (21, 22, 23)]}))',
  ].join('\n'), path.join(DIR, 'transactions.xlsx')]);
  const reeceFile = path.join(CAPTURES, 'Reece Plumbing', 'R-260912-0717 Reece Plumbing 110.00', 'details.json');
  const reece = existsSync(reeceFile) ? JSON.parse(readFileSync(reeceFile, 'utf8')) : {};
  let seen = {};
  try { seen = JSON.parse(people.stdout.trim()); } catch { seen = { error: people.stderr }; }
  const cards = JSON.stringify(seen.cards) === JSON.stringify(['PowerPass Card', 'Yarvo Pools Card', 'Yarvo Landscaping Card']);
  const logged = JSON.stringify(seen.rows?.['Reece Plumbing']) === JSON.stringify(['Sam Crew', 'Alex Crew', '07:17'])
              && JSON.stringify(seen.rows?.['Bunnings Warehouse']) === JSON.stringify(['Sam Crew', 'Sam Crew', '07:17']);
  const filed = reece.purchasedBy === 'Sam Crew' && reece.sentBy === 'Alex Crew' && reece.time === '07:17';
  report(cards && logged && filed
    ? 'people: purchased by and sent by filed and logged, By payment lists the three cards, receipt time logged'
    : `people: FAIL cards ${JSON.stringify(seen.cards)}, rows ${JSON.stringify(seen.rows)}, filed ${JSON.stringify(reece)}`,
    cards && logged && filed);

  // The formulas are only proved by calculating them, and a clean calculation is only proved
  // right by values: the two receipts total 380.44, 270.44 of it Materials. Excel does the
  // calculating where it is installed, since that is what opens the workbook; LibreOffice's
  // recalc.py is the fallback, and on Windows it cannot start (it needs AF_UNIX sockets).
  const copy = path.join(SRC, 'recalc.xlsx');
  copyFileSync(path.join(DIR, 'transactions.xlsx'), copy);
  const excel = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', [
    '$x = New-Object -ComObject Excel.Application -ErrorAction Stop',
    '$x.DisplayAlerts = $false',
    'try {',
    '  $wb = $x.Workbooks.Open($env:RECALC_COPY); $x.CalculateFull(); $f = 0; $e = 0',
    '  foreach ($ws in $wb.Worksheets) { foreach ($c in $ws.UsedRange.Cells) { if ($c.HasFormula) { $f++; if ($c.Text -match "^#") { $e++ } } } }',
    '  $d = $wb.Worksheets.Item("Dashboard")',
    '  @{ formulas = $f; errors = $e; receipts = $d.Range("B5").Value2; spend = $d.Range("B6").Value2; materials = $d.Range("C11").Value2; tools = $d.Range("C12").Value2; toolsGst = $d.Range("D12").Value2; consumables = $d.Range("C14").Value2; mixed = $d.Range("B18").Value2; powerpass = $d.Range("C21").Value2; version = $x.Version } | ConvertTo-Json -Compress',
    '  $wb.Close($false)',
    '} finally { $x.Quit() }',
  ].join('\n')], { encoding: 'utf8', env: { ...process.env, RECALC_COPY: copy } });
  let calc = null;
  try { calc = JSON.parse(excel.stdout.trim().split(/\r?\n/).pop()); } catch { calc = null; }
  if (calc) {
    // The Bunnings docket is Mixed: By category takes its Tools and Materials lines from the Items tab,
    // with the docket's GST split by line total. Reece has no items and counts whole, as Consumables.
    const near = (a, b) => Math.abs(a - b) < 0.005;
    const right = calc.errors === 0 && calc.receipts === 2 && near(calc.spend, 380.44) && near(calc.tools, 199)
      && near(calc.toolsGst, 18.09) && near(calc.materials, 71.44) && near(calc.consumables, 110) && calc.mixed === 1
      && near(calc.powerpass, 270.44);
    report(`recalc: ${right ? 'success' : 'WRONG'}, ${calc.errors} errors, ${calc.formulas} formulas, dashboard says ${calc.receipts} receipts totalling ${calc.spend}, Tools ${calc.tools} GST ${calc.toolsGst}, Materials ${calc.materials}, Mixed ${calc.mixed}, Consumables ${calc.consumables}, PowerPass Card ${calc.powerpass} (Excel ${calc.version})`, right);
  } else {
    const recalc = existsSync(RECALC) ? py([RECALC, copy, '90']) : { stdout: '{"error":"recalc.py not found"}' };
    let result = {};
    try { result = JSON.parse(recalc.stdout.trim().split(/\r?\n/).pop()); } catch { result = { error: recalc.stdout || recalc.stderr }; }
    report(`recalc: unavailable, no Excel (${excel.stderr.trim().split(/\r?\n/)[0]}) and LibreOffice said ${JSON.stringify(result.error ?? result.status)}`, false);
  }

  // Excel holding the workbook open looks like this to the script: it cannot write the file, says so with the
  // command to run, and leaves the folders alone. The receipt is in the repo whatever happens here.
  const workbook = path.join(DIR, 'transactions.xlsx');
  // Its own reference, or the duplicate check would refuse it as the first docket.
  const s3 = await post({ ...first, date: '2026-09-13', total: '55.00', gst: '5.00', reference: 'T-5500' });
  pull();
  chmodSync(workbook, 0o444);
  const locked = py([path.join(here, 'record.py'), DIR]);
  chmodSync(workbook, 0o666);
  const lockedOk = s3.status === 200 && folders().length === 3 && locked.status === 2 && /could not be written/.test(locked.stdout);
  report(lockedOk
    ? 'locked: receipt filed, workbook skipped with exit 2 and a message naming the command to run'
    : `locked: FAIL send ${s3.status}, folders ${folders().length}, record exit ${locked.status} said ${JSON.stringify(locked.stdout + locked.stderr)}`,
    lockedOk);

  // Only the same reference from the same issuer is a duplicate. Reece, with no ABN, printing the
  // Bunnings docket number is another receipt, and so is each of two with no reference.
  const o1 = await post({ ...second, abn: '', reference: first.reference, date: '2026-09-08' });
  const u1 = await post({ ...second, reference: '', date: '2026-09-09' });
  const u2 = await post({ ...second, reference: '', date: '2026-09-09' });
  pull();
  const kept = folders();
  const distinct = o1.status === 200 && u1.status === 200 && u2.status === 200 && kept.length === 6
    && kept.includes('Reece Plumbing/R-260909-0717-2 Reece Plumbing 110.00');
  report(distinct
    ? `distinct: other issuer filed, both unreferenced filed, ${kept.length} folders`
    : `distinct: FAIL sends ${o1.status}/${u1.status}/${u2.status}, folders ${JSON.stringify(kept)}`, distinct);

  // No printed time is 0000. Then the Bunnings docket deleted on GitHub and sent again, the way a test rescan goes.
  const nt = await post({ ...second, reference: 'NT-1', date: '2026-09-10', time: '' });
  gh.remove(`captures/${BUNNINGS}/`);
  const re = await post(first);
  pull();
  const back = existsSync(path.join(one, 'details.json')) ? JSON.parse(readFileSync(path.join(one, 'details.json'), 'utf8')).ref : null;
  const resendOk = re.status === 200 && re.ref === 'R-260911-0717' && back === 'R-260911-0717';
  report(resendOk
    ? `resend: deleted and sent again, ${re.ref} again`
    : `resend: FAIL send ${re.status}, answered ${JSON.stringify(re)}, filed ${back}`, resendOk);

  // Sent dated 09-11, 09-12, 09-13, 09-08, 09-09, 09-09, 09-10 and the 09-11 again: sorted by reference
  // they come out in date and time order, which is not the order they were sent.
  const filedAll = folders().map((n) => JSON.parse(readFileSync(path.join(CAPTURES, n, 'details.json'), 'utf8')));
  const byRef = [...filedAll].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const refs = byRef.map((d) => d.ref);
  const when = byRef.map((d) => `${d.date} ${d.time || '00:00'}`);
  const inOrder = when.every((w, i) => i === 0 || when[i - 1] <= w);
  // Filed within one millisecond of each other, sentAt can tie, so the order they were sent is the commit order.
  const sentOrder = gh.messages().map((m) => m.split(' ')[0]).filter((r, i, all) => all.lastIndexOf(r) === i);
  const orderOk = filedAll.length === 7 && inOrder && JSON.stringify(sentOrder) !== JSON.stringify(refs)
    && refs.includes('R-260909-0717-2') && nt.ref === 'R-260910-0000';
  report(orderOk
    ? `order: ${refs.length} references in date and time order, sent out of order, R-260909-0717-2 for the same minute, R-260910-0000 for no time`
    : `order: FAIL ${JSON.stringify(refs)} for ${JSON.stringify(when)}, sent ${JSON.stringify(sentOrder)}, no time answered ${JSON.stringify(nt)}`, orderOk);

  // record.py over all 7: both tabs list them in reference order, not sent order.
  record();
  const rowOrder = py(['-c', [
    'import sys, json',
    'from openpyxl import load_workbook',
    'wb = load_workbook(sys.argv[1]); l = wb["Transactions Log"]; t = wb["Items"]',
    'print(json.dumps({"log": [l.cell(row=r, column=18).value for r in range(2, l.max_row + 1)], "items": [t.cell(row=r, column=16).value for r in range(2, t.max_row + 1)]}))',
  ].join('\n'), path.join(DIR, 'transactions.xlsx')]);
  let listed = {};
  try { listed = JSON.parse(rowOrder.stdout.trim()); } catch { listed = { error: rowOrder.stderr }; }
  const sortedRefs = [...(listed.log ?? [])].sort();
  const itemRefs = listed.items ?? [];
  const sortedOk = JSON.stringify(listed.log) === JSON.stringify(refs) && JSON.stringify(listed.log) === JSON.stringify(sortedRefs)
    && listed.log.length === 7 && itemRefs.length > 0 && JSON.stringify(itemRefs) === JSON.stringify([...itemRefs].sort())
    && JSON.stringify(listed.log) !== JSON.stringify(sentOrder);
  report(sortedOk
    ? `sorted: ${listed.log.length} log rows and ${itemRefs.length} Items rows in reference order, ${listed.log[0]} first, sent order differs`
    : `sorted: FAIL log ${JSON.stringify(listed.log)}, items ${JSON.stringify(itemRefs)}, sent order ${JSON.stringify(sentOrder)} ${listed.error ?? ''}`, sortedOk);

  // Filed by vendor, asked for on 2026-11-28: every receipt folder sits under a vendor folder, the Folder column
  // reads <vendor>/<receipt> and links there, and a receipt folder left straight under captures/ from before is
  // still read. The old flat folder is the Bunnings one copied up a level, under a reference of its own.
  const vendors = dirs(CAPTURES);
  const flat = path.join(CAPTURES, 'R-260901-0600 Old Flat Supplier 9.90');
  mkdirSync(flat, { recursive: true });
  writeFileSync(path.join(flat, 'details.json'), JSON.stringify({ ...details, ref: 'R-260901-0600', supplier: 'Old Flat Supplier', reference: 'OLD-1', items: [] }));
  const flatRun = py([path.join(here, 'record.py'), DIR]);
  const vendorSeen = py(['-c', [
    'import sys, json',
    'from openpyxl import load_workbook',
    'l = load_workbook(sys.argv[1])["Transactions Log"]',
    'print(json.dumps([[l.cell(row=r, column=14).value, l.cell(row=r, column=14).hyperlink.target] for r in range(2, l.max_row + 1)]))',
  ].join('\n'), path.join(DIR, 'transactions.xlsx')]);
  let byVendor = [];
  try { byVendor = JSON.parse(vendorSeen.stdout.trim()); } catch { byVendor = [vendorSeen.stderr]; }
  const index = JSON.parse(readFileSync(path.join(DIR, 'index.json'), 'utf8'));
  const vendorOk = JSON.stringify(vendors) === JSON.stringify(['Bunnings Warehouse', 'Reece Plumbing']) && flatRun.status === 0
    && byVendor.length === 8 && byVendor[0][0] === 'R-260901-0600 Old Flat Supplier 9.90'
    && byVendor.slice(1).every(([name, target]) => /^(Bunnings Warehouse|Reece Plumbing)\/R-/.test(name) && target === `captures/${name}`)
    && index.length === 8 && index.some((e) => e.folder === 'R-260901-0600 Old Flat Supplier 9.90');
  report(vendorOk
    ? `vendor: ok, vendors ${vendors.join(' and ')}, ${byVendor.length - 1} rows read and linked as <vendor>/<receipt>, the old flat folder read too, index.json ${index.length} entries`
    : `vendor: FAIL vendors ${JSON.stringify(vendors)}, rows ${JSON.stringify(byVendor)}, index ${index.length}, record ${flatRun.stdout}${flatRun.stderr}`, vendorOk);

  // What the phone read beside what was sent, from 2026-11-28: column S lists the fields a person corrected,
  // "none" when they changed nothing, and stays blank on receipts filed before anything was read.
  const fixedUp = { ...second, supplier: 'Corrected Supply', reference: 'COR-1', date: '2026-09-14', total: '22.00', gst: '2.00' };
  await fileReceipt(githubIO({ repo: gh.repo, token: gh.token, fetch: gh.fetch }),
    { receipt: fixedUp, image: { dataUrl: bw, mediaType: 'image/jpeg' }, photos: { colour, bw },
      read: { ...fixedUp, total: 2.2, gst: 2, store: 'SOMEWHERE', items: 0 } }, { retryDelay: 0 });
  await fileReceipt(githubIO({ repo: gh.repo, token: gh.token, fetch: gh.fetch }),
    { receipt: { ...fixedUp, reference: 'COR-2', supplier: 'Untouched Supply' }, image: { dataUrl: bw, mediaType: 'image/jpeg' }, photos: { colour, bw },
      read: { ...fixedUp, reference: 'COR-2', supplier: 'Untouched Supply', total: 22, gst: 2, items: 0 } }, { retryDelay: 0 });
  pull();
  mkdirSync(flat, { recursive: true });
  writeFileSync(path.join(flat, 'details.json'), JSON.stringify({ ...details, ref: 'R-260901-0600', supplier: 'Old Flat Supplier', reference: 'OLD-1', items: [] }));
  const corrRun = py([path.join(here, 'record.py'), DIR]);
  const corrSeen = py(['-c', [
    'import sys, json',
    'from openpyxl import load_workbook',
    'l = load_workbook(sys.argv[1])["Transactions Log"]',
    'print(json.dumps({"head": l["S1"].value, "rows": {l.cell(row=r, column=3).value: l.cell(row=r, column=19).value for r in range(2, l.max_row + 1)}}))',
  ].join('\n'), path.join(DIR, 'transactions.xlsx')]);
  let corr = {};
  try { corr = JSON.parse(corrSeen.stdout.trim()); } catch { corr = { error: corrSeen.stderr || corrRun.stdout }; }
  const corrOk = corr.head === 'Corrected' && corr.rows?.['Corrected Supply'] === 'store, total'
    && corr.rows?.['Untouched Supply'] === 'none' && corr.rows?.['Old Flat Supplier'] === null;
  report(corrOk
    ? 'corrected: ok, column S lists "store, total" where a person fixed them, "none" where they changed nothing, blank before reading was recorded'
    : `corrected: FAIL ${JSON.stringify(corr)}`, corrOk);

  // How the camera scan went, column T, from 2026-11-28: the shutter firing by itself with a corner moved
  // 5%, and the button pressed on a frame where nothing was found because it was too dark.
  const quad4 = [{ x: 0.2, y: 0.1 }, { x: 0.8, y: 0.1 }, { x: 0.8, y: 0.9 }, { x: 0.2, y: 0.9 }];
  const scanned = async (supplier, reference, scan) => fileReceipt(githubIO({ repo: gh.repo, token: gh.token, fetch: gh.fetch }),
    { receipt: { ...fixedUp, supplier, reference }, image: { dataUrl: bw, mediaType: 'image/jpeg' }, photos: { colour, bw }, scan }, { retryDelay: 0 });
  await scanned('Auto Scan Supply', 'SCN-1', { auto: true, ms: 1500, found: quad4, corners: quad4, moved: 0.051, frame: [3024, 4032] });
  await scanned('Dark Scan Supply', 'SCN-2', { auto: false, ms: 9000, found: null, corners: quad4, moved: null, why: { why: 'dark' }, frame: [3024, 4032] });
  pull();
  mkdirSync(flat, { recursive: true });
  writeFileSync(path.join(flat, 'details.json'), JSON.stringify({ ...details, ref: 'R-260901-0600', supplier: 'Old Flat Supplier', reference: 'OLD-1', items: [] }));
  py([path.join(here, 'record.py'), DIR]);
  const scanSeen = py(['-c', [
    'import sys, json',
    'from openpyxl import load_workbook',
    'l = load_workbook(sys.argv[1])["Transactions Log"]',
    'print(json.dumps({"head": l["T1"].value, "rows": {l.cell(row=r, column=3).value: l.cell(row=r, column=20).value for r in range(2, l.max_row + 1)}}))',
  ].join('\n'), path.join(DIR, 'transactions.xlsx')]);
  let sc = {};
  try { sc = JSON.parse(scanSeen.stdout.trim()); } catch { sc = { error: scanSeen.stderr }; }
  const scanOk = sc.head === 'Scan' && sc.rows?.['Auto Scan Supply'] === 'auto, corners moved 5%'
    && sc.rows?.['Dark Scan Supply'] === 'shutter button, nothing found (dark)' && sc.rows?.['Corrected Supply'] === null;
  report(scanOk
    ? 'scan: ok, column T reads "auto, corners moved 5%" and "shutter button, nothing found (dark)", blank for a picked photo'
    : `scan: FAIL ${JSON.stringify(sc)}`, scanOk);
}

console.log(bad ? `test-save: FAILED ${bad}` : 'test-save: ok');
process.exit(bad ? 1 : 0);
