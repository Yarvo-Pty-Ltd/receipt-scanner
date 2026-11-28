// Project checks that are awkward as a shell one-liner, in a form that runs the same
// from cmd, PowerShell or bash. One subcommand per check, one line of output.
//
//   node verify.mjs            every check
//   node verify.mjs parse      just that one
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(path.join(here, ...p), 'utf8');

const SCRIPTS = ['public/app.js', 'public/checks.js', 'public/parse.js', 'public/ocr.js', 'public/enhance.js',
                 'public/file.js', 'public/github.js', 'public/config.js', 'public/queue.js', 'public/sw.js', 'test-queue.mjs',
                 'dev-mirror.mjs', 'verify.mjs', 'serve.mjs', 'test.mjs', 'fake-github.mjs', 'test-file.mjs',
                 'test-save.mjs', 'live-test.mjs', 'test-parse.mjs', 'test-enhance.mjs', 'browser-test.mjs',
                 'compare-tokens.mjs', 'check-assets.mjs', 'bench.mjs', 'bench/generate.mjs',
                 'public/scan.js', 'test-scan.mjs', 'bench/photograph.mjs', 'bench/scan.mjs',
                 'bench/sweep.mjs'];

// The OCR engine is vendored so the page loads it from this origin. A missing file here
// means the reader silently falls back to nothing.
// All three core builds, because the library picks one at runtime from what the device
// supports: relaxed SIMD on a current phone, plain SIMD next, and the unaccelerated build
// on anything older. Vendoring only one left a browser fetching a file that was not there.
// Each device downloads exactly one of them.
const OCR_FILES = ['tesseract.esm.min.js', 'worker.min.js', 'eng.traineddata.gz',
                   'tesseract-core-lstm.js', 'tesseract-core-lstm.wasm', 'tesseract-core-lstm.wasm.js',
                   'tesseract-core-simd-lstm.js', 'tesseract-core-simd-lstm.wasm', 'tesseract-core-simd-lstm.wasm.js',
                   'tesseract-core-relaxedsimd-lstm.js', 'tesseract-core-relaxedsimd-lstm.wasm',
                   'tesseract-core-relaxedsimd-lstm.wasm.js'];

// Named so a reader can tell what the theme is claiming: these are the website's values,
// and compare-tokens.mjs is what proves they still are.
const BRAND = ['#008A8A', '#0A6E6E', '#ECE0D0', '#E1D2BF', '#FBF9F5', '#463C32',
               '#6B655C', '#DAD2C4', 'GFS Didot', 'Poppins', 'Inter Tight'];

// A pass that only proves the happy path works is not worth a gate. These are the cases
// the filing suite has to keep covering.
const COVERAGE = ['blocks an unsigned receipt', 'refuses an item code that fails its check digit',
                  'strips newlines', 'takes out what Windows refuses in a folder name',
                  'reuses a vendor across case and punctuation', 'refused, naming where it is filed',
                  'gets its reference back', 'race: both receipts filed', 'did not upload the photos again',
                  'wrong receipts code', 'byte for byte as the phone wrote it', 'drops an index entry whose folder was deleted'];

// The parser's tests must keep covering the traps real OCR output produced. A suite that
// only proves the happy path is not worth a gate.
const PARSER_CASES = [
  'read whole, not from its tail',
  'a subtotal line naming GST is not the GST amount',
  'welded to a document label keeps the name',
  'lost its decimal point is recovered',
  'above a eleventh of the total',
  'not the SUBTOTAL line above it',
  'not the 8.24 on the TOTAL GST line',
  'not the 100.00 handed over in cash',
  'not the 3.60 given back in change',
  'rejected by its own checksum',
  'the date is always flagged for confirmation',
  'stops corroborating its GST',
  'a quantity like 48.22L is not read as the total',
  'TAX INVOICE 12345 is not a GST amount',
  'a badly mangled word still puts its field on the check list',
  'named by the ABN, not by the store under its logo',
  'own ABN is never taken as the supplier',
  'an ABN with other digits beside it on its line is still found',
  'misread one is not rescued by sliding along',
  'letter O read inside a number in the supplier name goes back to a zero',
  'a TOTAL label read with a 1 for its L is still the total',
  'the time printed beside the date is read',
  'no misread product code survives its check digit',
  'the discount figure is not taken as the line total',
  'the store printed above the ABN is read',
  'the customer address is never the store',
];

const README = ['receipts-data', 'Add to Home Screen', 'captures/<vendor>', 'gh auth refresh',
                'Still to decide', 'no runtime dependencies', 'tailscale serve',
                'getUserMedia', 'bench/scan.mjs', '--against-flat', 'drag',
                'EAN-13', 'Items tab', 'Bulk Landscaping Supplies', 'External reference'];

// Credential shapes, not a general secret sweep: GitHub tokens are what the receipts code is, and an
// Anthropic key and a Resend key are what this project handled before.
const SECRETS = [/github_pat_[A-Za-z0-9_]{20}/, /gh[opsu]_[A-Za-z0-9]{30}/, /sk-ant-[A-Za-z0-9_-]{8}/, /re_[A-Za-z0-9]{16}/];
const SCANNED = ['.js', '.mjs', '.json', '.html', '.css', '.toml', '.md'];
const SKIP = new Set(['node_modules', '.git', 'assets', 'receipts']);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (SCANNED.includes(path.extname(entry))) out.push(full);
  }
  return out;
}

const checks = {
  parse() {
    const bad = SCRIPTS.filter((f) => {
      try { execFileSync(process.execPath, ['--check', path.join(here, f)], { stdio: 'pipe' }); return false; }
      catch { return true; }
    });
    return bad.length ? `PARSE-FAIL ${bad.join(' ')}` : `PARSE-OK ${SCRIPTS.length} files`;
  },

  brand() {
    const css = read('public', 'css', 'app.css');
    const missing = BRAND.filter((t) => !css.includes(t));
    return missing.length ? `BRAND-FAIL missing ${missing.join(' ')}` : `BRAND-OK ${BRAND.length} of ${BRAND.length}`;
  },

  secrets() {
    const hits = [];
    for (const file of walk(here)) {
      const text = readFileSync(file, 'utf8');
      // verify.mjs holds the patterns themselves, so scanning it would always hit.
      if (path.basename(file) === 'verify.mjs') continue;
      if (SECRETS.some((re) => re.test(text))) hits.push(path.relative(here, file));
    }
    return hits.length ? `SECRETS-FAIL ${hits.join(' ')}` : 'NO-SECRETS';
  },

  coverage() {
    const suite = read('test-file.mjs');
    const missing = COVERAGE.filter((c) => !suite.includes(c));
    return missing.length
      ? `COVERAGE-FAIL missing ${missing.map((c) => JSON.stringify(c)).join(' ')}`
      : `COVERAGE-OK ${COVERAGE.length} of ${COVERAGE.length}`;
  },

  ocr() {
    const dir = path.join(here, 'public', 'assets', 'ocr');
    const missing = OCR_FILES.filter((f) => {
      try { return statSync(path.join(dir, f)).size < 1000; } catch { return true; }
    });
    if (missing.length) return `OCR-FAIL missing or truncated ${missing.join(' ')}`;
    // A CDN reference would defeat the point: tight CSP, and working on a bad signal.
    const src = read('public', 'ocr.js');
    if (/https?:\/\//.test(src.replace(/\/\/.*$/gm, ''))) return 'OCR-FAIL ocr.js reaches out to a URL';
    const mb = OCR_FILES.reduce((n, f) => n + statSync(path.join(dir, f)).size, 0) / 1048576;
    return `OCR-OK ${OCR_FILES.length} files, ${mb.toFixed(1)} MB vendored`;
  },

  nocloud() {
    // The reader must cost nothing and need no key. If anything reaches for a model API
    // again, this is what says so.
    const hits = [];
    for (const file of walk(here)) {
      // This file holds the patterns, and the docs explain why the cloud reader went.
      if (/README\.md$|GATES\.md$|verify\.mjs$/.test(file)) continue;
      const text = readFileSync(file, 'utf8');
      if (/api\.anthropic\.com|@anthropic-ai\/sdk|claude-opus|ANTHROPIC_API_KEY/.test(text)) {
        hits.push(path.relative(here, file));
      }
    }
    return hits.length ? `CLOUD-READER-FOUND ${hits.join(' ')}` : 'NO-CLOUD-READER';
  },

  parser() {
    const suite = read('test-parse.mjs');
    const missing = PARSER_CASES.filter((c) => !suite.includes(c));
    return missing.length
      ? `PARSER-FAIL missing ${missing.map((c) => JSON.stringify(c)).join(' ')}`
      : `PARSER-OK ${PARSER_CASES.length} of ${PARSER_CASES.length} traps covered`;
  },

  bench() {
    // Every benchmark receipt must carry a declared truth and a rendered image. A truth
    // inferred from the reader's own output would make the score meaningless.
    const dir = path.join(here, 'bench');
    const truth = JSON.parse(readFileSync(path.join(dir, 'truth.json'), 'utf8'));
    const ids = Object.keys(truth);
    const problems = [];
    for (const id of ids) {
      try {
        if (statSync(path.join(dir, `${id}.png`)).size < 2000) problems.push(`${id}.png is too small`);
      } catch { problems.push(`${id}.png is missing`); }
      for (const f of ['supplier', 'abn', 'date', 'total', 'gst', 'reference']) {
        if (truth[id][f] === undefined) problems.push(`${id} declares no ${f}`);
      }
    }
    // The truth lives in the markup that renders the receipt, which is the only place it
    // can be written down before the reader ever sees the image.
    const markup = read('bench', 'receipts.html');
    for (const id of ids) if (!markup.includes(`id="${id}"`)) problems.push(`${id} has no source in receipts.html`);
    if (!existsSync(path.join(dir, 'baseline.json'))) problems.push('no baseline.json recorded');

    return problems.length ? `BENCH-FAIL ${problems.join('; ')}` : `BENCH-OK ${ids.length} receipts`;
  },

  lookbehind() {
    // Safari before 16.4 cannot parse a lookbehind, and a SyntaxError in one module takes the whole page down
    // on that phone instead of one feature. parse.js says so; this is what holds every page script to it.
    const files = readdirSync(path.join(here, 'public')).filter((f) => f.endsWith('.js')).map((f) => path.join('public', f));
    const hits = files.filter((f) => /\(\?<[!=]/.test(read(f).replace(/^\s*(\/\/|\*).*$/gm, '')));
    return hits.length ? `LOOKBEHIND-FAIL ${hits.join(' ')}` : `NO-LOOKBEHIND ${files.length} files`;
  },

  readme() {
    const doc = read('README.md');
    const missing = README.filter((s) => !doc.includes(s));
    return missing.length ? `README-FAIL missing ${missing.join(' ')}` : `README-OK ${README.length} of ${README.length}`;
  },
};

const wanted = process.argv[2];
if (wanted && !checks[wanted]) {
  console.error(`verify: no check named ${wanted}. One of: ${Object.keys(checks).join(', ')}`);
  process.exit(1);
}

let failed = 0;
for (const [name, run] of Object.entries(checks)) {
  if (wanted && name !== wanted) continue;
  const line = run();
  if (line.includes('-FAIL')) failed++;
  console.log(line);
}
process.exit(failed ? 1 : 0);
