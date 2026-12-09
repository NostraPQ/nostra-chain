import test from 'node:test';
import assert from 'node:assert/strict';
import { fromHex } from '../bytes.js';
import { checkSignatures, decodePayment } from '../payment.js';
import { Queue } from '../queue.js';
import { COIN, REWARD, REWARD_WAIT } from '../rules.js';
import { Stats } from '../stats.js';
import { mine, mineMany, network, newChain, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const FEE = 200_000n; // the helpers' fee

// Ana mines a block, then pays Ben 2 coins. Blocks come 60 seconds apart.
function story() {
  const chain = newChain();
  let time = network.startTime + 100;
  const next = options => mine(chain, { time: (time += 60), ...options });
  next({ miner: ana.address });
  for (let i = 0; i < REWARD_WAIT; i++) next({ miner: ben.address });
  next({ miner: ben.address, payments: [pay(ana, ben, { amount: 2n * COIN })] });
  return { chain, next, stats: new Stats(chain) };
}

test('blocks found by each address between two times, for a leaderboard', () => {
  const { chain, next, stats } = story(); // Ana's block at start + 160, then 21 of Ben's, 60 seconds apart
  const start = network.startTime + 100;
  const all = stats.minersBetween(start, start + 100_000);
  assert.deepEqual(all, {
    from: start, to: start + 100_000, blocks: 22, total: 2,
    miners: [
      { address: ben.address, blocks: 21, earned: String(21n * REWARD + FEE), first: start + 120, last: start + 1320 },
      { address: ana.address, blocks: 1, earned: String(REWARD), first: start + 60, last: start + 60 },
    ],
  });
  // `from` counts and `to` doesn't.
  assert.deepEqual(stats.minersBetween(start + 60, start + 120).miners.map(row => [row.address, row.blocks]), [[ana.address, 1]]);
  assert.deepEqual(stats.minersBetween(start + 61, start + 181).miners.map(row => [row.address, row.blocks]), [[ben.address, 2]]);
  assert.deepEqual(stats.minersBetween(start + 5000, start + 9000), { from: start + 5000, to: start + 9000, blocks: 0, total: 0, miners: [] });
  // The same number of blocks: the address that got there first is first. A new block changes the answer.
  const range = [start + 1321, start + 100_000];
  next({ miner: ana.address });
  next({ miner: ben.address });
  assert.deepEqual(stats.minersBetween(...range).miners.map(row => row.address), [ana.address, ben.address]);
  next({ miner: ben.address });
  next({ miner: ana.address });
  assert.deepEqual(stats.minersBetween(...range).miners.map(row => [row.address, row.blocks, row.last]), [[ben.address, 2, start + 1500], [ana.address, 2, start + 1560]]);
  assert.equal(stats.minersBetween(...range).blocks, 4);
  // Many different ranges between two blocks don't pile up in memory.
  for (let i = 0; i < 500; i++) stats.minersBetween(start + i, start + 100_000);
  assert.ok(stats.kept.size <= 100, String(stats.kept.size));
  assert.equal(chain.tip.height, 26);
});

test('the summary counts blocks, payments, miners and speed', () => {
  const { chain, next, stats } = story();
  const summary = stats.summary();
  assert.equal(summary.blockTime, 60);
  assert.deepEqual(summary.day, { blocks: 22, payments: 1, miners: 2, fees: '200000' });
  assert.equal(summary.mined, String(22n * REWARD));
  assert.equal(summary.half, 1);
  assert.deepEqual(summary.miners.map(({ address, blocks }) => [address, blocks]), [[ben.address, 21], [ana.address, 1]]);
  assert.equal(summary.miners[0].earned, String(21n * REWARD + FEE));
  assert.deepEqual([summary.dots.from, summary.dots.payments.length, summary.dots.payments.at(-1)], [1, 22, 1]);
  next();
  assert.equal(stats.summary().day.blocks, chain.tip.height, 'a new block changes the answer');
});

test('every balance adds up to what was mined', () => {
  const { stats, chain } = story();
  const { total, accounts } = stats.accounts(0, 10);
  assert.equal(total, 2);
  assert.equal(accounts.reduce((sum, { balance }) => sum + BigInt(balance), 0n), REWARD * BigInt(chain.tip.height));
  for (const { address, balance } of accounts) {
    assert.equal(balance, String(chain.account(address).balance));
    assert.equal(stats.balances(address).at(-1).balance, balance);
  }
  assert.deepEqual(stats.balances(person('nobody').address), []);
});

test('charts cover every block once', () => {
  const { stats } = story();
  for (const span of ['day', 'week', 'all']) {
    const { points, waits } = stats.charts(span);
    assert.equal(points.length, 48);
    assert.equal(points.reduce((sum, { payments }) => sum + payments, 0), 1);
    assert.equal(waits.reduce((sum, count) => sum + count, 0), 21);
    assert.equal(waits[2], 21, 'all of them took exactly the planned time');
  }
});

test('a new blockchain has empty charts instead of errors', () => {
  const chain = newChain();
  const stats = new Stats(chain);
  for (let i = 0; i < 3; i++) {
    assert.equal(stats.summary().day.blocks, i);
    for (const span of ['day', 'all']) stats.charts(span);
    assert.deepEqual(stats.payments(0, 10), { total: 0, payments: [] });
    mine(chain);
  }
});

test('anyone can get a signed payment and check both signatures, waiting or mined', () => {
  const { chain, next, stats } = story();
  const check = payment => checkSignatures(decodePayment(fromHex(stats.signed(payment)), network), network);
  assert.equal(check(chain.best[22].payments[0]), true);
  const queue = new Queue(chain);
  next();
  assert.equal(check(queue.add(pay(ana, ben, { nonce: 1n, amount: COIN }))), true);
});

test('search finds blocks, payments and accounts', () => {
  const { chain, stats } = story();
  const [{ id }] = chain.best[22].payments;
  assert.deepEqual(stats.search('22'), [{ type: 'block', height: 22 }]);
  assert.deepEqual(stats.search(id.slice(0, 12)), [{ type: 'payment', id }]);
  assert.deepEqual(stats.search(chain.best[5].id), [{ type: 'block', height: 5 }]);
  assert.deepEqual(stats.search(ben.address.slice(0, 14)), [{ type: 'account', address: ben.address }]);
  for (const words of ['', '0', '999', '0x', '0xzz', 'constructor', '<b>', chain.best[0].id]) assert.deepEqual(stats.search(words), [], words);
});

test('the header shows the block before it and the winning number', () => {
  const { chain, stats } = story();
  const { previous, paymentsHash, number } = stats.header(chain.best[22]);
  assert.equal(previous, chain.best[21].id);
  assert.match(paymentsHash, /^[0-9a-f]{64}$/);
  assert.match(number, /^\d+$/);
});
