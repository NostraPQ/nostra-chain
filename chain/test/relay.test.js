import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startNode } from '../node.js';
import { MAX_PER_SENDER } from '../queue.js';
import { REWARD_WAIT } from '../rules.js';
import { mine, mineMany, network, pay, person, until } from './helpers.js';

const ana = person('ana');
const ben = person('ben');

function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  return async (port, peers = []) => {
    const node = await startNode({ network, folder: join(root, String(port)), port, peers, retry: 100 });
    running.add(node);
    return node;
  };
}
const same = (...nodes) => () => new Set(nodes.map(node => node.chain.tip.id)).size === 1;
const payments = (from, first, count) => Array.from({ length: count }, (_, i) => pay(from, ben, { nonce: first + BigInt(i) }));

// Seen in the rehearsal: a sender's next payments reached a node before the block that made room for them. The node
// turned them away (a full line, then wrong counters), nobody sent them again, and its miner mined empty blocks
// while the other nodes held them all.
test('payments that arrive before the block that makes room for them are held, and go in when it arrives', async t => {
  const start = starter(t);
  const a = await start(4360);
  const b = await start(4361, [4360]);
  mine(a.chain, { miner: ana.address });
  mineMany(a.chain, REWARD_WAIT);
  await until(same(a, b));

  const n = BigInt(MAX_PER_SENDER);
  const first = payments(ana, 0n, MAX_PER_SENDER);
  for (const bytes of first) a.submit(bytes);
  await until(() => b.queue.size === MAX_PER_SENDER);

  // `a` mines the ten and at once takes Ana's next ten. They reach `b` before the block does.
  mine(a.chain, { payments: a.queue.pick().map(payment => payment.bytes) });
  for (const bytes of payments(ana, n, MAX_PER_SENDER)) a.submit(bytes);
  assert.equal(a.queue.size, MAX_PER_SENDER);

  await until(same(a, b));
  await until(() => b.queue.size === MAX_PER_SENDER, 5);
  assert.equal(b.queue.nextNonce(ana.address), 2n * n);
  assert.equal(b.queue.heldCount, 0, 'nothing is left held once the gap is filled');
});

test('after a block, a node offers its waiting payments again, so a node that missed one gets it', async t => {
  const start = starter(t);
  const a = await start(4362);
  const b = await start(4363, [4362]);
  mine(a.chain, { miner: ana.address });
  mineMany(a.chain, REWARD_WAIT);
  await until(same(a, b));
  // From 1.2.4 a node passes its queue on once it has caught up: both have, before the payment that `b` "misses".
  await until(() => !a.chain.alone && !b.chain.alone);

  // Into `a`'s queue without passing it on, as if `b` had dropped it (rate limit, or a short outage).
  a.queue.add(pay(ana, ben));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(b.queue.size, 0);
  mine(a.chain); // any block
  await until(same(a, b));
  await until(() => b.queue.size === 1, 5);
});
