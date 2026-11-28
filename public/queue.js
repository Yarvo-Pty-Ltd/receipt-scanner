// Receipts waiting to be filed. A receipt goes in here before anything is sent and leaves only once
// GitHub has confirmed the commit, or has said it is already filed. Until then it survives a lost
// signal, a closed app and a flat battery.
//
// Kept in IndexedDB, which holds hundreds of receipts, not localStorage: one receipt is two photos of
// up to a megabyte or two each, and localStorage stops at about 5 MB, so a second receipt there could
// fail to be held at all. The page held exactly one unsent receipt in one localStorage slot before
// 2026-11-28, and a second receipt sent with no signal overwrote the first.

const DB = 'yarvo-receipts';
const STORE = 'queue';

/* One receipt per entry: { id, payload, addedAt, tries, error }. Storage is any object with
   all(), put(entry) and remove(id), all async, so the queue runs the same over IndexedDB on a phone
   and over memory in test-queue.mjs. */
export function makeQueue(storage, { now = () => Date.now() } = {}) {
  const sorted = async () => (await storage.all()).sort((a, b) => a.addedAt - b.addedAt || (a.id < b.id ? -1 : 1));
  return {
    kind: storage.kind,
    async add(payload) {
      const at = now();
      const entry = { id: `${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`, payload, addedAt: at, tries: 0, error: '' };
      await storage.put(entry);
      return entry;
    },
    list: sorted,
    async remove(id) { await storage.remove(id); },
    async failed(id, error) {
      const entry = (await storage.all()).find((e) => e.id === id);
      if (entry) await storage.put({ ...entry, tries: entry.tries + 1, error: String(error ?? '').slice(0, 300) });
    },
  };
}

/* Sends every waiting receipt, oldest first, one at a time. `send(payload)` resolves what fileReceipt
   resolves, or throws. A filed or already filed receipt leaves the queue; any other outcome keeps it,
   with the reason. No signal, or a receipts code GitHub refused, stops the run, since every receipt
   after would fail the same way; a receipt GitHub refused for its own reasons does not stop the rest.
   Returns what happened to each, in order. */
export async function drain(queue, send) {
  const outcomes = [];
  for (const entry of await queue.list()) {
    try {
      const filed = await send(entry.payload);
      await queue.remove(entry.id);
      outcomes.push({ id: entry.id, payload: entry.payload, filed });
    } catch (err) {
      await queue.failed(entry.id, err?.message ?? err);
      outcomes.push({ id: entry.id, payload: entry.payload, error: err });
      if (err?.offline || err?.badToken || err?.noToken || err?.notFound) break;
    }
  }
  return outcomes;
}

export function memoryStorage() {
  const map = new Map();
  return {
    kind: 'memory',
    async all() { return [...map.values()].map((e) => structuredClone(e)); },
    async put(entry) { map.set(entry.id, structuredClone(entry)); },
    async remove(id) { map.delete(id); },
  };
}

function idbStorage() {
  const open = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('the receipts store is open in another tab'));
  });
  const run = (mode, act) => open.then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const out = act(tx.objectStore(STORE));
    // Resolved on the transaction completing, not the request succeeding, so a put is on disk when it returns.
    tx.oncomplete = () => resolve(out?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('the receipts store refused the write'));
  }));
  return {
    kind: 'indexeddb',
    ready: open,
    all: () => run('readonly', (s) => s.getAll()),
    put: (entry) => run('readwrite', (s) => s.put(entry)),
    remove: (id) => run('readwrite', (s) => s.delete(id)),
  };
}

/* The best storage this browser gives: IndexedDB, or memory when it is refused (a private window on some
   browsers). kind says which, so the page can warn that a receipt will not outlive the page. */
export async function openQueue() {
  try {
    const storage = idbStorage();
    await storage.ready;
    // Asks the browser not to clear the store under storage pressure. A home screen app on an iPhone is
    // already kept; Safari in a tab may clear an unused site's storage after seven days without it.
    navigator.storage?.persist?.().catch(() => {});
    return makeQueue(storage);
  } catch {
    return makeQueue(memoryStorage());
  }
}
