import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PER_SENDER, MIN_FEE, Queue } from '../queue.js';
import { COIN, REWARD_WAIT } from '../rules.js';
import { balance, mine, mineMany, newChain, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');

// Ana and Ben can each spend one reward.
function setUp(options) {
  const chain = newChain();
  const queue = new Queue(chain, options);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mine(chain, { miner: ana.address });
  mine(chain, { miner: ben.address });
  mineMany(chain, REWARD_WAIT - 1);
  return { chain, queue };
}
const mineQueue = (chain, queue, options) => mine(chain, { payments: queue.pick().map(payment => payment.bytes), ...options });

test('waiting payments go into the next block, in order', () => {
  const { chain, queue } = setUp();
  queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE }));
  assert.equal(queue.nextNonce(ana.address), 1n);
  queue.add(pay(ana, cat, { nonce: 1n, fee: MIN_FEE * 5n }));
  queue.add(pay(ben, cat, { nonce: 0n, fee: MIN_FEE * 2n }));
  assert.deepEqual(queue.pick().map(payment => payment.fee / MIN_FEE), [2n, 1n, 5n]);
  mineQueue(chain, queue);
  assert.equal(queue.size, 0);
  assert.equal(balance(chain, cat), 300n);
});

test('the queue refuses what a block would refuse', () => {
  const { queue } = setUp();
  const good = pay(ana, cat);
  const forged = good.slice();
  forged[forged.length - 1] ^= 1;
  assert.throws(() => queue.add(forged), error => /signature/.test(error.message) && error.cheat);
  assert.throws(() => queue.add(pay(ana, cat, { nonce: 1n })), /counter/);
  assert.throws(() => queue.add(pay(cat, ana)), /enough coins/);
  assert.throws(() => queue.add(pay(ana, cat, { fee: MIN_FEE - 1n })), /fee/);
  queue.add(good);
  assert.throws(() => queue.add(good), /already/);
  assert.throws(() => queue.add(pay(ana, cat, { amount: 7n })), /counter/);
  // The first payment is counted, even though it isn't in a block yet.
  assert.throws(() => queue.add(pay(ana, cat, { amount: 10n * COIN - MIN_FEE, nonce: 1n })), /enough coins/);
});

test('payments left behind by a losing chain go back in the queue', () => {
  const { chain, queue } = setUp();
  const fork = chain.tip;
  queue.add(pay(ana, cat));
  queue.add(pay(ben, cat));
  mineQueue(chain, queue);
  assert.equal(queue.size, 0);
  const rival = mine(chain, { parent: fork, payments: [pay(ben, cat, { amount: 9n })] });
  mine(chain, { parent: rival });
  // Ana's comes back. Ben's was replaced by the one in the winning chain.
  assert.deepEqual(queue.pick().map(payment => payment.from), [ana.address]);
});

test('the queue has a limit, and a better fee makes room', () => {
  const { queue } = setUp({ maxSize: 2 });
  queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE * 2n }));
  queue.add(pay(ana, cat, { nonce: 1n, fee: MIN_FEE * 3n }));
  assert.throws(() => queue.add(pay(ben, cat, { fee: MIN_FEE * 3n })), /full/);
  queue.add(pay(ben, cat, { fee: MIN_FEE * 4n }));
  assert.equal(queue.size, 2);
  assert.equal(queue.nextNonce(ana.address), 1n, 'only the last one in line can be dropped');
  assert.throws(() => queue.add(pay(ben, cat, { nonce: 1n, fee: MIN_FEE })), /full/);
});

test('one sender can not fill the queue', () => {
  const { queue } = setUp();
  for (let nonce = 0n; nonce < MAX_PER_SENDER; nonce++) queue.add(pay(ana, cat, { nonce }));
  assert.throws(() => queue.add(pay(ana, cat, { nonce: BigInt(MAX_PER_SENDER) })), /too many/);
});
