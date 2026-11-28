// The queue of receipts waiting to be filed (public/queue.js), over memory storage. The page runs the same
// code over IndexedDB; browser-test.mjs proves that end to end with the network cut.
//
//   node test-queue.mjs
import { makeQueue, drain, memoryStorage } from './public/queue.js';

let n = 0, bad = 0;
function ok(what, condition, detail = '') {
  n++;
  if (condition) console.log(`ok ${n} ${what}`);
  else { bad++; console.log(`NOT OK ${n} ${what}${detail ? ` — ${detail}` : ''}`); }
}

let clock = 1000;
const q = () => makeQueue(memoryStorage(), { now: () => clock++ });
const receipt = (supplier) => ({ receipt: { supplier, total: '1.00' }, image: { dataUrl: 'data:image/jpeg;base64,AA==' } });
const offline = () => Object.assign(new Error('no signal'), { offline: true });

{
  const queue = q();
  await queue.add(receipt('First'));
  await queue.add(receipt('Second'));
  const held = await queue.list();
  ok('a second receipt is held beside the first, not over it', held.length === 2
     && held.map((e) => e.payload.receipt.supplier).join() === 'First,Second', JSON.stringify(held.map((e) => e.payload.receipt.supplier)));
  ok('each has its own id', held[0].id !== held[1].id);
}

{
  const queue = q();
  await queue.add(receipt('A'));
  await queue.add(receipt('B'));
  const sent = [];
  const outcomes = await drain(queue, async (p) => { sent.push(p.receipt.supplier); return { ref: `R-${p.receipt.supplier}` }; });
  ok('a drain files them oldest first', sent.join() === 'A,B', sent.join());
  ok('and leaves nothing waiting once GitHub confirmed each', (await queue.list()).length === 0 && outcomes.every((o) => o.filed));
}

{
  const queue = q();
  await queue.add(receipt('A'));
  await queue.add(receipt('B'));
  let calls = 0;
  const outcomes = await drain(queue, async () => { calls++; throw offline(); });
  const held = await queue.list();
  ok('with no signal nothing leaves the queue', held.length === 2, String(held.length));
  ok('and the run stops at the first, since the rest would fail the same way', calls === 1 && outcomes.length === 1, `${calls} calls`);
  ok('the reason is kept on the receipt', held[0].error === 'no signal' && held[0].tries === 1, JSON.stringify(held[0]));
}

{
  const queue = q();
  await queue.add(receipt('Refused'));
  await queue.add(receipt('Fine'));
  const outcomes = await drain(queue, async (p) => {
    if (p.receipt.supplier === 'Refused') throw new Error('GitHub answered 500');
    return { ref: 'R-1' };
  });
  const held = await queue.list();
  ok('a receipt GitHub refused for its own reasons stays, and the next one still files',
     held.length === 1 && held[0].payload.receipt.supplier === 'Refused' && outcomes[1].filed?.ref === 'R-1', JSON.stringify(held));
}

{
  const queue = q();
  await queue.add(receipt('Twice'));
  await drain(queue, async () => ({ duplicate: 'Twice/R-260911-0717 Twice 1.00' }));
  ok('a receipt GitHub already has leaves the queue', (await queue.list()).length === 0);
}

{
  const queue = q();
  await queue.add(receipt('Kept'));
  let failed = false;
  try { await drain(queue, async () => { throw Object.assign(new Error('bad code'), { badToken: true }); }); } catch { failed = true; }
  ok('a refused receipts code keeps the receipt and does not throw', !failed && (await queue.list()).length === 1);
}

{
  const queue = q();
  const e = await queue.add(receipt('Gone'));
  await queue.remove(e.id);
  ok('a discarded receipt is gone', (await queue.list()).length === 0);
}

console.log(bad ? `test-queue: FAILED ${bad} of ${n}` : `test-queue: ok, ${n} checks`);
process.exit(bad ? 1 : 0);
