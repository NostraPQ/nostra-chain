// 1.2.8: with the queue full, a payment that pays one unit more than the cheapest one checks its
// signatures and pushes that one out. Two funded accounts could take turns without end: every turn cost the node an ML-DSA and
// an SLH-DSA check, and the senders nothing (the pushed-out payments never go into a block). From a node at our own tip there is
// no shared budget for these checks (peers.js). Fix: to push one out, pay at least the network's lowest fee more than it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { minFee } from '../rules.js';
import { MIN_FEE, Queue } from '../queue.js';
import { Refused } from '../refused.js';
import { REWARD_WAIT } from '../rules.js';
import { mine, mineMany, network, newChain, pay, person } from './helpers.js';

const ana = person('ana'), ben = person('ben'), cat = person('cat');

function setUp() {
  const chain = newChain();
  const queue = new Queue(chain, { maxSize: 2 });
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mine(chain, { miner: ana.address });
  mine(chain, { miner: ben.address });
  mineMany(chain, REWARD_WAIT - 1);
  return { chain, queue };
}
const tryAdd = (queue, bytes) => { try { queue.add(bytes); return true; } catch (error) { if (!(error instanceof Refused)) throw error; return false; } };

test('two accounts can no longer push each other out of a full queue for one unit more each time', () => {
  const { queue } = setUp();
  let fee = MIN_FEE * 2n;
  queue.add(pay(ana, cat, { nonce: 0n, fee }));
  queue.add(pay(ben, cat, { nonce: 0n, fee: ++fee }));
  assert.equal(queue.size, 2);
  const checks = queue.checks;
  let pushedOut = 0;
  for (let turn = 0; turn < 4; turn++) {
    // ana's next one, then ben's first one again, each one unit more than what it would push out
    const bytes = turn % 2 === 0 ? pay(ana, cat, { nonce: 1n, fee: ++fee }) : pay(ben, cat, { nonce: 0n, fee: ++fee });
    if (tryAdd(queue, bytes)) pushedOut++;
  }
  assert.equal(pushedOut, 0, '1.2.7h: 4 of 4 went in, each after a signature check');
  assert.equal(queue.checks, checks, 'refused before any check');
});

test('a payment that pays the lowest fee more than the cheapest one still makes room', () => {
  const { queue } = setUp();
  const first = pay(ana, cat, { nonce: 0n, fee: MIN_FEE * 2n });
  queue.add(first);
  queue.add(pay(ana, cat, { nonce: 1n, fee: MIN_FEE * 2n }));
  const step = minFee(first.length, network);
  assert.equal(tryAdd(queue, pay(ben, cat, { nonce: 0n, fee: MIN_FEE * 2n + step - 1n })), false, 'one unit short');
  assert.equal(tryAdd(queue, pay(ben, cat, { nonce: 0n, fee: MIN_FEE * 2n + step })), true);
  assert.equal(queue.size, 2);
  assert.equal(queue.nextNonce(ana.address), 1n, 'ana\'s last one went');
});
