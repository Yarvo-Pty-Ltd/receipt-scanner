// The receipts repo over GitHub's API, as the `io` file.js commits through. One filing is one commit
// holding every file of the receipt and the updated index, built with the Git Data API so it lands
// whole or not at all. The token is a fine-grained one that can only read and write the receipts repo.
const b64utf8 = (text) => {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
};
const utf8b64 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));

function fail(message, kind) {
  const e = new Error(message);
  if (kind) e[kind] = true;
  return e;
}

export function githubIO({ repo, token, branch = 'main', api = 'https://api.github.com', fetch = globalThis.fetch.bind(globalThis), timeout = 60000 }) {
  if (!token) throw fail('This phone has no receipts code yet. Paste it under Receipts code at the foot of the page.', 'noToken');

  async function call(method, path, body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    let res;
    try {
      res = await fetch(`${api}/repos/${repo}${path}`, {
        method, cache: 'no-store', signal: ctl.signal,
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
                   ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw fail('There is no connection to GitHub just now.', 'offline');
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401) throw fail('GitHub refused the receipts code on this phone. It may have expired: paste a new one under Receipts code.', 'badToken');
    // A ref update that is not a fast forward means another phone filed first.
    if (res.status === 422 && method === 'PATCH') throw fail('another phone filed first', 'conflict');
    if (res.status === 404) throw fail(`The receipts code cannot see ${repo} (branch ${branch}). It needs Contents read and write on that repo.`, 'notFound');
    if (res.status === 403) throw fail('GitHub refused the receipt (403). The receipts code may be read only, or over its hourly limit.');
    if (!res.ok) throw fail(`GitHub answered ${res.status} for ${repo}${path}. Try again in a minute.`);
    return res.json();
  }

  // A blob already uploaded on an earlier try is not uploaded again: a retried filing costs only the
  // small requests, not another few hundred KB of photo over a site's signal.
  const uploaded = new Map();
  async function blob(file) {
    const content = file.base64 ?? b64utf8(file.text);
    if (!uploaded.has(content)) uploaded.set(content, (await call('POST', '/git/blobs', { content, encoding: 'base64' })).sha);
    return uploaded.get(content);
  }

  return {
    async snapshot() {
      const head = (await call('GET', `/git/ref/heads/${branch}`)).object.sha;
      const tree = (await call('GET', `/git/commits/${head}`)).tree.sha;
      const listing = await call('GET', `/git/trees/${tree}?recursive=1`);
      if (listing.truncated) throw fail(`${repo} has grown past what GitHub lists in one tree. The receipts need splitting into a second repo.`);
      const paths = listing.tree.filter((t) => t.type === 'blob').map((t) => t.path);
      const at = listing.tree.find((t) => t.path === 'index.json');
      let index = [];
      if (at) {
        try { index = JSON.parse(utf8b64((await call('GET', `/git/blobs/${at.sha}`)).content)); }
        catch (e) { if (e.offline || e.badToken) throw e; index = []; }   // unreadable: the folders still give every reference
      }
      return { head, tree, paths, index };
    },

    async commit({ head, tree, files, message }) {
      const entries = [];
      for (const f of files) entries.push({ path: f.path, mode: '100644', type: 'blob', sha: await blob(f) });
      const next = await call('POST', '/git/trees', { base_tree: tree, tree: entries });
      const made = await call('POST', '/git/commits', { message, tree: next.sha, parents: [head] });
      await call('PATCH', `/git/refs/heads/${branch}`, { sha: made.sha, force: false });
      return made.sha;
    },
  };
}
