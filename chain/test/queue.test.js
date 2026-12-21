import test from 'node:test';
import assert from 'node:assert/strict';
import { HELD_FOR, HELD_PER_SENDER, MAX_PER_SENDER, MIN_FEE, OFFER_AGAIN, Queue } from '../queue.js';
import { COIN, REWARD_WAIT } from '../rules.js';
import { balance, changeKeys, mine, mineMany, newChain, pay, payShort, person } from './helpers.js';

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
  assert.throws(() => queue.add(pay(ana, cat, { nonce: 30n })), /counter/); // too far ahead to be held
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

// Held payments (seen in the rehearsal): a payment that comes before the ones ahead of it waits outside the queue.
test('a payment that arrives before the one ahead of it is held, and goes in when the gap fills', () => {
  const { queue } = setUp();
  const second = pay(ana, cat, { nonce: 1n });
  assert.throws(() => queue.add(second), error => /counter/.test(error.message) && /held/.test(error.message) && error.held && !error.cheat);
  assert.equal(queue.size, 0);
  assert.equal(queue.heldCount, 1);
  assert.throws(() => queue.add(second), error => error.held && /held/.test(error.message)); // the same one again: still held (1.2.5)
  assert.throws(() => queue.add(pay(ana, ben, { nonce: 1n })), error => !error.held); // another one for its place is not
  assert.equal(queue.heldCount, 1);
  queue.add(pay(ana, cat, { nonce: 0n }));
  assert.equal(queue.size, 2, 'the held one followed');
  assert.equal(queue.heldCount, 0);
  assert.deepEqual(queue.takeFresh().map(payment => payment.nonce), [1n], 'given to pass on');
  assert.deepEqual(queue.takeFresh(), []);
  assert.deepEqual(queue.pick().map(payment => payment.nonce), [0n, 1n]);
});

test('payments behind a full line are held, and go in after the block that makes room', () => {
  const { chain, queue } = setUp();
  for (let nonce = 0n; nonce < MAX_PER_SENDER; nonce++) queue.add(pay(ana, cat, { nonce }));
  const n = BigInt(MAX_PER_SENDER);
  for (let nonce = n; nonce < 2n * n; nonce++) assert.throws(() => queue.add(pay(ana, cat, { nonce })), /held/);
  assert.equal(queue.heldCount, MAX_PER_SENDER);
  // A block with the first ten, as another node mined it.
  const shared = [];
  chain.onChange = ({ returned }) => shared.push(...queue.refresh(returned));
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.equal(queue.size, MAX_PER_SENDER);
  assert.equal(queue.nextNonce(ana.address), 2n * n);
  assert.deepEqual(shared.map(payment => payment.nonce), Array.from({ length: MAX_PER_SENDER }, (_, i) => n + BigInt(i)));
  assert.equal(queue.heldCount, 0);
});

test('held payments have limits: per sender, how far ahead, all together, and only with coins and good signatures', () => {
  const { queue } = setUp({ maxHeld: HELD_PER_SENDER + 2 });
  for (let nonce = 1n; nonce <= BigInt(HELD_PER_SENDER); nonce++) assert.throws(() => queue.add(pay(ana, cat, { nonce })), /held/);
  assert.throws(() => queue.add(pay(ana, cat, { nonce: BigInt(HELD_PER_SENDER) + 1n })), error => /counter/.test(error.message) && !error.held, 'per sender');
  assert.throws(() => queue.add(pay(ben, cat, { nonce: 25n })), error => !error.held, 'too far ahead');
  const forged = pay(ben, cat, { nonce: 5n });
  forged[forged.length - 1] ^= 1;
  assert.throws(() => queue.add(forged), error => /signature/.test(error.message) && !error.held, 'checked before it is held');
  assert.equal(queue.heldCount, HELD_PER_SENDER);
  assert.throws(() => queue.add(pay(ben, cat, { nonce: 1n })), /held/);
  assert.throws(() => queue.add(pay(ben, cat, { nonce: 2n })), /held/);
  assert.throws(() => queue.add(pay(ben, cat, { nonce: 3n })), error => !error.held, 'all together');
  assert.equal(queue.heldCount, HELD_PER_SENDER + 2);
  assert.throws(() => queue.add(pay(cat, ana, { nonce: 1n })), error => !error.held, 'cat has no coins');
  // The same counter twice: the first one is kept.
  assert.throws(() => queue.add(pay(ben, cat, { nonce: 1n, amount: 5n })), error => !error.held);
});

test('a key change is never held', () => {
  const { queue } = setUp();
  const next = person('ana-2');
  assert.throws(() => queue.add(changeKeys(ana, next, { nonce: 1n, short: false })), error => !error.held);
  assert.equal(queue.heldCount, 0);
});

test('held payments expire, and ones whose counter a block used are dropped', () => {
  const { chain, queue } = setUp();
  assert.throws(() => queue.add(pay(ana, cat, { nonce: 1n })), /held/);
  assert.throws(() => queue.add(pay(ben, cat, { nonce: 2n })), /held/);
  queue.held.get(ana.address).get(1n).at -= HELD_FOR + 1;
  // Another node's block uses Ben's counters 0 and 1 and 2, with other payments.
  mine(chain, { payments: [pay(ben, cat, { nonce: 0n, amount: 1n }), pay(ben, cat, { nonce: 1n, amount: 1n }), pay(ben, cat, { nonce: 2n, amount: 1n })] });
  assert.equal(queue.heldCount, 0);
  queue.add(pay(ana, cat, { nonce: 0n }));
  assert.equal(queue.size, 1, 'the expired one did not follow');
});

test('spam can not grow what is held', () => {
  const { queue } = setUp();
  // Signing is slow, so a few payments, each sent many times: counters 1 to 15, only 10 can be held.
  const spam = Array.from({ length: 15 }, (_, i) => pay(ana, cat, { nonce: 1n + BigInt(i) }));
  for (let round = 0; round < 30; round++) for (const bytes of spam) try { queue.add(bytes); } catch {}
  assert.ok(queue.heldCount <= HELD_PER_SENDER, String(queue.heldCount));
  assert.equal(queue.size, 0);
});

test('after a block, the first waiting payment of each sender is offered again, a few at most', () => {
  const { queue } = setUp();
  queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE }));
  queue.add(pay(ana, cat, { nonce: 1n, fee: MIN_FEE * 9n }));
  queue.add(pay(ben, cat, { nonce: 0n, fee: MIN_FEE * 2n }));
  assert.deepEqual(queue.firstInLines().map(payment => [payment.from, payment.nonce]), [[ben.address, 0n], [ana.address, 0n]]);
  assert.equal(queue.firstInLines(1).length, 1);
  assert.ok(OFFER_AGAIN <= 10);
});

test('after a block, waiting payments are not checked again, unless their keys changed', () => {
  const { chain, queue } = setUp();
  mine(chain, { payments: [pay(ana, cat)] }); // now the chain keeps Ana's keys
  for (const nonce of [1n, 2n, 3n]) queue.add(payShort(ana, cat, { nonce }));
  assert.equal(queue.checks, 3);
  mine(chain); // a block without them: they wait, already checked
  mine(chain);
  assert.equal(queue.size, 3);
  assert.equal(queue.checks, 3, 'not checked again after a block');
  // A key change takes counter 1. Counter 2 was signed with the old keys: checked again and refused, so counter 3
  // is out of order and goes without a check.
  mine(chain, { payments: [changeKeys(ana, person('ana-2'), { nonce: 1n })] });
  assert.equal(queue.checks, 4);
  assert.equal(queue.size, 0);
});
