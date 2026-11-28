// The theme is copied from the website, not designed here, so it can drift the moment
// someone retunes a colour on either side. This reads both token blocks and compares
// them value by value.
//
//   node compare-tokens.mjs
//
// Needs the Yarvo folder tree above this project. A standalone clone has nothing to
// compare against and says so rather than passing quietly.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(here, '..', '..', 'Website', 'yarvo-website', 'css', 'styles.css');
const MINE = path.join(here, 'public', 'css', 'app.css');

/* Comments are stripped first: the website annotates several tokens with a trailing
   comment, and one of them runs across three lines.

   Matched per line, anchored on the declaration itself. Splitting on ';' and taking the
   first colon looked equivalent and was not: the opening chunk carries the marker text
   and `:root{`, so the colon in `:root` won and the token on that line — --teal, the
   brand accent — was dropped from both sides and silently never compared. */
function tokens(css, startMark, endMark) {
  const from = css.indexOf(startMark);
  const to = css.indexOf(endMark, from + 1);
  if (from === -1 || to === -1) return null;
  const block = css.slice(from, to).replace(/\/\*[\s\S]*?\*\//g, '');
  const found = new Map();
  for (const [, name, value] of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    found.set(name, value.trim());
  }
  return found;
}

if (!existsSync(SITE)) {
  console.log(`skipped: the website is not at ${SITE}, so there is nothing to compare against`);
  process.exit(0);
}

const site = tokens(readFileSync(SITE, 'utf8'), '>>> BEGIN GENERATED TOKENS', '>>> END GENERATED TOKENS');
const mine = tokens(readFileSync(MINE, 'utf8'), '>>> BEGIN TOKENS', '>>> END TOKENS');

if (!site) { console.error(`compare-tokens: no generated token block in ${SITE}`); process.exit(1); }
if (!mine) { console.error(`compare-tokens: no token block in ${MINE}`); process.exit(1); }

// A parser bug once dropped a token quietly and still reported a clean match, so a
// suspiciously small parse fails rather than passing. Raise the floor if tokens are added.
const FLOOR = 15;
if (mine.size < FLOOR) {
  console.error(`compare-tokens: only ${mine.size} tokens parsed out of app.css, expected at least ${FLOOR}. The parser is broken, not the theme.`);
  process.exit(1);
}

const problems = [];
for (const [name, value] of mine) {
  if (!site.has(name)) { problems.push(`${name} is not a website token`); continue; }
  if (site.get(name) !== value) {
    problems.push(`${name} is ${value} here and ${site.get(name)} on the website`);
  }
}

for (const problem of problems) console.error(`  ${problem}`);
if (problems.length) {
  console.error(`compare-tokens: ${problems.length} of ${mine.size} tokens have drifted from the website`);
  process.exit(1);
}
console.log(`tokens match the website: ${mine.size} of ${mine.size}`);
