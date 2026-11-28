// The deployed site filing through GitHub's real API, from the github.io origin a phone uses. It proves
// what the fake cannot: that GitHub answers that origin's requests (CORS) and takes the Git Data calls as
// github.js makes them. It files one made-up receipt onto a scratch branch of the receipts repo, reads it
// back, and deletes the branch, so main, the Action and the workbook never see it.
//
//   node dev-mirror.mjs --live      needs the gh CLI logged in with access to the receipts repo
import puppeteer from 'puppeteer-core';
import { execFileSync } from 'node:child_process';

const EDGE = process.env.BROWSER_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const SITE = process.env.LIVE_SITE ?? 'https://yarvo-pty-ltd.github.io/receipt-scanner/';
const REPO = 'Yarvo-Pty-Ltd/receipts-data';
const BRANCH = 'smoke-test';
const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();

const gh = async (method, path, body) => {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok && res.status !== 422) throw new Error(`live: GitHub answered ${res.status} to ${method} ${path}: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
};

// A branch left by a run that died part way would make the start fail, so it goes first.
await fetch(`https://api.github.com/repos/${REPO}/git/refs/heads/${BRANCH}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
const main = (await gh('GET', '/git/ref/heads/main')).object.sha;
await gh('POST', '/git/refs', { ref: `refs/heads/${BRANCH}`, sha: main });

const browser = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--disable-gpu', '--no-sandbox'] });
let filed, files, failure;
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(SITE, { waitUntil: 'networkidle0' });
  // The page's own modules, loaded from the live site, filing as the Send button does but onto the branch.
  filed = await page.evaluate(async (token, repo, branch) => {
    const { fileReceipt } = await import('./file.js');
    const { githubIO } = await import('./github.js');
    const c = document.createElement('canvas');
    c.width = 40; c.height = 60;
    c.getContext('2d').fillRect(0, 0, 20, 30);
    const photo = c.toDataURL('image/jpeg', 0.8);
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString();
    try {
      return await fileReceipt(githubIO({ repo, token, branch }), {
        receipt: { supplier: 'Smoke Test Supplier', store: '', abn: '', date: local.slice(0, 10), time: local.slice(11, 16),
                   reference: `SMOKE-${now.getTime()}`, total: '1.10', gst: '0.10', purchasedBy: 'Live test', payment: 'Yarvo Pools Card',
                   category: 'Other', job: '', note: 'live-test.mjs, deleted with its branch', items: [] },
        image: { dataUrl: photo, mediaType: 'image/jpeg' }, photos: { colour: photo, bw: photo },
      });
    } catch (e) {
      return { error: e.message };
    }
  }, token, REPO, BRANCH);
  if (errors.length) failure = `page errors: ${errors.join(' | ')}`;
  if (filed?.error) failure = `filing failed in the page: ${filed.error}`;
  const head = (await gh('GET', `/git/ref/heads/${BRANCH}`)).object.sha;
  const tree = (await gh('GET', `/git/commits/${head}`)).tree.sha;
  files = (await gh('GET', `/git/trees/${tree}?recursive=1`)).tree.map((t) => t.path);
} finally {
  await browser.close();
  await fetch(`https://api.github.com/repos/${REPO}/git/refs/heads/${BRANCH}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
}

const gone = (await fetch(`https://api.github.com/repos/${REPO}/git/ref/heads/${BRANCH}`, { headers: { authorization: `Bearer ${token}` } })).status === 404;
const dir = filed?.folder && `captures/${filed.folder}`;
const landed = dir && ['colour.jpg', 'bw.jpg', 'details.json'].every((f) => files.includes(`${dir}/${f}`));
if (failure || !landed || !gone) {
  console.log(`live: FAIL ${failure ?? ''} filed ${JSON.stringify(filed)}, landed ${landed}, branch gone ${gone}`);
  process.exit(1);
}
console.log(`live: filed ${dir} on ${BRANCH}, branch deleted`);
