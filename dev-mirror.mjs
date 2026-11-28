// Mirror this project to local disk, install into it, and run a command there.
//
// Why this exists: the project lives under G:\My Drive, and Google Drive's file provider
// cannot host node_modules. `npm install` there reports thousands of
// "TAR_ENTRY_ERROR UNKNOWN: unknown error, write" and lands every package.json at 0
// bytes, so the import fails with ERR_INVALID_PACKAGE_CONFIG. `mklink /D` into the Drive
// folder fails too ("The system cannot find the path specified"), so a symlinked
// node_modules is not a way around it. GitHub Pages serves public/ as it is, with no
// install, so this only affects running anything locally.
//
//   node dev-mirror.mjs                 mirror, install, run the whole suite
//   node dev-mirror.mjs test.mjs        mirror, install, run one script
//   node dev-mirror.mjs --browser       the page in a real browser, filing to a fake GitHub
//   node dev-mirror.mjs --live          the live site filing to the real receipts repo, on a scratch branch
//   node dev-mirror.mjs --where         print the mirror path and stop
//
// ponytail: a copy, not a watcher. Edit here, re-run, and it re-copies. Drop this if the
// project ever moves off Drive, which is the real fix.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mirror = path.join(tmpdir(), 'yarvo-receipt-scanner');
// Only what needs node_modules comes here. test.mjs, compare-tokens.mjs and
// check-assets.mjs have no dependencies and run in place, and the last two read the
// website across the Drive tree, which the mirror cannot see.
const SOURCES = ['public', 'package.json', 'test.mjs', 'test-file.mjs', 'fake-github.mjs', 'serve.mjs', 'browser-test.mjs',
                 'live-test.mjs', 'test-queue.mjs', 'test-parse.mjs', 'ocr-fixtures.json', 'bench.mjs', 'bench', 'test-scan.mjs', 'record.py'];
const SUITE = ['test-file.mjs'];

if (process.argv[2] === '--where') {
  console.log(mirror);
  process.exit(0);
}
// The browser tests need puppeteer-core, which is deliberately not a project dependency:
// package.json has none. --no-save keeps it in the mirror only.
const wantsBrowser = process.argv[2] === '--browser';
const wantsLive = process.argv[2] === '--live';

mkdirSync(mirror, { recursive: true });
for (const name of SOURCES) {
  const from = path.join(here, name);
  if (!existsSync(from)) {
    console.error(`dev-mirror: ${name} is missing from ${here}`);
    process.exit(1);
  }
  cpSync(from, path.join(mirror, name), { recursive: true, force: true });
}

// Reinstall only when the dependency list actually changed, so a rerun costs a copy
// rather than a network round trip.
const stamp = path.join(mirror, '.installed-for');
const want = JSON.stringify(JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8')).dependencies ?? {});
const have = existsSync(stamp) ? readFileSync(stamp, 'utf8') : '';
if (want !== have || !existsSync(path.join(mirror, 'node_modules'))) {
  console.log(`dev-mirror: installing into ${mirror}`);
  rmSync(stamp, { force: true });
  const install = spawnSync('npm', ['install', '--no-audit', '--no-fund'],
                            { cwd: mirror, stdio: 'inherit', shell: true });
  if (install.status !== 0) process.exit(install.status ?? 1);
  writeFileSync(stamp, want);
}

// Neither is a project dependency: package.json has none. They live in the mirror only.
const extras = wantsBrowser || wantsLive ? ['puppeteer-core']
             : process.argv.some((a) => a === 'bench.mjs' || a.startsWith('bench/')) || process.argv.includes('--bench')
               ? ['tesseract.js', 'pngjs']
             : [];
if (extras.length) {
  spawnSync('npm', ['install', '--no-save', '--no-audit', '--no-fund', ...extras],
            { cwd: mirror, stdio: 'ignore', shell: true });
}

// The script named first takes every argument after it, in the order given; a bare run does the
// whole suite. Sorting the arguments into names and flags, as this once did, parted a flag from
// its value: `serve.mjs --save "G:/.../receipts"` arrived as `serve.mjs G:/.../receipts --save`,
// and the server filed nothing while answering every send with 200.
const args = process.argv.slice(2).filter((a) => a !== '--browser' && a !== '--live');
const script = args[0] && !args[0].startsWith('--') ? args[0] : null;

const runs = wantsBrowser ? [['browser-test.mjs']]
           : wantsLive ? [['live-test.mjs']]
           : script ? [[script, ...args.slice(1)]]
           : SUITE.map((s) => [s]);

let failed = 0;
for (const argv of runs) {
  const run = spawnSync(process.execPath, argv, { cwd: mirror, stdio: 'inherit' });
  if (run.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
