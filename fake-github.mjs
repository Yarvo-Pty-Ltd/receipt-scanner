// An in-memory stand-in for the slice of GitHub's Git Data API that public/github.js uses: refs, commits,
// recursive trees and blobs. It refuses a ref update that is not a fast forward with the same 422 GitHub
// sends, which is what the two-phones race in test-file.mjs turns on, and it refuses a wrong token with
// 401. test-file.mjs and test-save.mjs call it through fetch(); browser-test.mjs answers the page's
// requests to api.github.com from it.
import { createHash } from 'node:crypto';

const sha1 = (s) => createHash('sha1').update(s).digest('hex');

export function fakeGitHub({ repo = 'Yarvo-Pty-Ltd/receipts-data', token = 'test-token', branch = 'main' } = {}) {
  const blobs = new Map();      // sha -> Buffer
  const trees = new Map();      // sha -> Map(path -> blob sha)
  const commits = new Map();    // sha -> { tree, parents, message }
  const refs = new Map();       // branch -> commit sha
  const log = [];               // every request, as "METHOD path"
  let patches = 0, refused = 0;

  const putBlob = (buf) => { const s = sha1(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])); blobs.set(s, buf); return s; };
  const putTree = (flat) => { const s = sha1(JSON.stringify([...flat].sort())); trees.set(s, new Map(flat)); return s; };
  const putCommit = (tree, parents, message) => { const s = sha1(JSON.stringify([tree, parents, message, commits.size])); commits.set(s, { tree, parents, message }); return s; };

  refs.set(branch, putCommit(putTree(new Map()), [], 'start'));

  const headFiles = (b = branch) => trees.get(commits.get(refs.get(b)).tree);

  // A commit made straight on the repo, the way a person deleting a folder on github.com makes one.
  function change(edit, message) {
    const flat = new Map(headFiles());
    edit(flat);
    refs.set(branch, putCommit(putTree(flat), [refs.get(branch)], message));
  }

  function handle(method, url, headers, body) {
    const u = new URL(url);
    const prefix = `/repos/${repo}`;
    log.push(`${method} ${u.pathname}`);
    if (String(headers?.authorization ?? '') !== `Bearer ${token}`) return [401, { message: 'Bad credentials' }];
    if (!u.pathname.startsWith(prefix)) return [404, { message: 'Not Found' }];
    const p = u.pathname.slice(prefix.length);
    let m;
    if (method === 'GET' && (m = /^\/git\/ref\/heads\/(.+)$/.exec(p))) {
      return refs.has(m[1]) ? [200, { object: { sha: refs.get(m[1]) } }] : [404, { message: 'Not Found' }];
    }
    if (method === 'GET' && (m = /^\/git\/commits\/(\w+)$/.exec(p))) {
      const c = commits.get(m[1]);
      return c ? [200, { sha: m[1], tree: { sha: c.tree }, message: c.message }] : [404, { message: 'Not Found' }];
    }
    if (method === 'GET' && (m = /^\/git\/trees\/(\w+)$/.exec(p))) {
      const flat = trees.get(m[1]);
      if (!flat) return [404, { message: 'Not Found' }];
      const dirs = new Set();
      for (const path of flat.keys()) {
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
      }
      const tree = [...[...dirs].map((path) => ({ path, type: 'tree', mode: '040000' })),
                    ...[...flat].map(([path, sha]) => ({ path, type: 'blob', mode: '100644', sha }))];
      return [200, { sha: m[1], tree, truncated: false }];
    }
    if (method === 'GET' && (m = /^\/git\/blobs\/(\w+)$/.exec(p))) {
      const b = blobs.get(m[1]);
      return b ? [200, { sha: m[1], encoding: 'base64', content: b.toString('base64') }] : [404, { message: 'Not Found' }];
    }
    if (method === 'POST' && p === '/git/blobs') {
      if (body?.encoding !== 'base64') return [422, { message: 'encoding must be base64 here' }];
      return [201, { sha: putBlob(Buffer.from(body.content, 'base64')) }];
    }
    if (method === 'POST' && p === '/git/trees') {
      const base = body?.base_tree ? trees.get(body.base_tree) : new Map();
      if (!base) return [422, { message: 'base_tree not found' }];
      const flat = new Map(base);
      for (const e of body.tree ?? []) {
        if (!blobs.has(e.sha)) return [422, { message: `blob ${e.sha} not found` }];
        flat.set(e.path, e.sha);
      }
      return [201, { sha: putTree(flat) }];
    }
    if (method === 'POST' && p === '/git/commits') {
      if (!trees.has(body?.tree)) return [422, { message: 'tree not found' }];
      return [201, { sha: putCommit(body.tree, body.parents ?? [], body.message ?? '') }];
    }
    if (method === 'PATCH' && (m = /^\/git\/refs\/heads\/(.+)$/.exec(p))) {
      patches++;
      const c = commits.get(body?.sha);
      if (!c || !refs.has(m[1])) return [422, { message: 'Reference does not exist' }];
      if (!body.force && !c.parents.includes(refs.get(m[1]))) { refused++; return [422, { message: 'Update is not a fast forward' }]; }
      refs.set(m[1], body.sha);
      return [200, { object: { sha: body.sha } }];
    }
    return [404, { message: `fake-github has no ${method} ${p}` }];
  }

  async function fetch(url, init = {}) {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const [status, json] = handle(init.method ?? 'GET', String(url), headers, init.body ? JSON.parse(init.body) : undefined);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  }

  return {
    fetch, handle, change, log, token, repo,
    get patches() { return patches; },
    get refused() { return refused; },
    commitCount: () => { let n = 0; for (let s = refs.get(branch); s; s = commits.get(s).parents[0]) n++; return n - 1; },
    messages: () => { const out = []; for (let s = refs.get(branch); s; s = commits.get(s).parents[0]) out.push(commits.get(s).message); return out.slice(0, -1).reverse(); },
    // The repo at its head, path -> Buffer.
    files: () => new Map([...headFiles()].map(([path, sha]) => [path, blobs.get(sha)])),
    seed(files, message = 'seed') { change((flat) => { for (const [path, buf] of files) flat.set(path, putBlob(Buffer.from(buf))); }, message); },
    remove(prefix, message = `delete ${prefix}`) { change((flat) => { for (const path of [...flat.keys()]) if (path.startsWith(prefix)) flat.delete(path); }, message); },
  };
}
