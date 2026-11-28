// Every font, stylesheet, script and image the page asks for must exist under public/.
// A missing one is silent in a browser: the page renders in a fallback face and nobody
// notices until it is on a phone in front of a builder.
//
//   node check-assets.mjs
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, 'public');

const refs = [];   // { from, ref }

// The scheme test has to run on the raw reference. Resolving first turns a data: URI
// into a path under public/ and then reports it missing, which is what this used to do.
function add(from, ref, base) {
  if (!ref || /^(data:|https?:|#|mailto:|tel:)/i.test(ref)) return;   // nothing on disk to find
  refs.push({ from, ref: path.resolve(base, ref) });
}

// url(...) out of every stylesheet, resolved against that stylesheet's own directory.
for (const name of readdirSync(path.join(PUBLIC, 'css'))) {
  if (!name.endsWith('.css')) continue;
  const file = path.join(PUBLIC, 'css', name);
  const css = readFileSync(file, 'utf8');
  // Quoted first: a data: URI carries its own quotes and brackets, and an unquoted
  // pattern swallows or truncates it.
  for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/g)) {
    add(path.relative(here, file), m[1] ?? m[2] ?? m[3], path.dirname(file));
  }
}

// href and src out of the page, resolved against public/.
const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
for (const [, ref] of html.matchAll(/(?:href|src)\s*=\s*"([^"]+)"/g)) {
  add('public/index.html', ref, PUBLIC);
}

// The page's own module graph: app.js imports checks.js, and a typo there is a blank page.
const app = readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
for (const [, ref] of app.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
  add('public/app.js', ref, PUBLIC);
}

const missing = refs.filter(({ ref }) => !existsSync(ref));
for (const { from, ref } of missing) console.error(`  ${from} asks for ${path.relative(here, ref)}, which is not there`);

if (missing.length) {
  console.error(`check-assets: ${missing.length} of ${refs.length} references do not resolve`);
  process.exit(1);
}

// A stated font family with no @font-face behind it falls back silently, which is the
// same failure wearing a different hat.
const fontsCss = readFileSync(path.join(PUBLIC, 'css', 'fonts.css'), 'utf8');
const declared = new Set([...fontsCss.matchAll(/font-family:\s*'([^']+)'/g)].map((m) => m[1]));
const appCss = readFileSync(path.join(PUBLIC, 'css', 'app.css'), 'utf8');
const used = new Set([...appCss.matchAll(/'([A-Z][A-Za-z ]+)'\s*,/g)].map((m) => m[1]));
const unbacked = [...used].filter((f) => !declared.has(f) && f !== 'Georgia' && f !== 'Arial');

for (const font of unbacked) console.error(`  app.css asks for ${font}, which fonts.css does not load`);
if (unbacked.length) { console.error(`check-assets: ${unbacked.length} font families have no @font-face`); process.exit(1); }

console.log(`assets resolve: ${refs.length} of ${refs.length}, fonts backed: ${used.size} of ${used.size}`);
