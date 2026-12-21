import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBlock, HEADER_SIZE } from '../block.js';
import { decodePayment, PAYMENT_SIZE, SIGNED_SIZE } from '../payment.js';
import { burned, burnedAt, CLOCK_AHEAD, COIN, genesisFor, MAINNET_REWARD, MAX_AHEAD, MAX_BLOCK_SIZE, mined, minFee, NETWORKS, REWARD, REWARD_WAIT, rewardAt, scheduledAt, supplyLimit } from '../rules.js';
import { balance, makeBlock, memoryStore, mine, mineMany, network, newChain, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');
const FEE = 100_000n;

// A chain where Ana mined one reward and can spend it.
function anaHasCoins(options) {
  const chain = newChain(options);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT - 1);
  return chain;
}

// All coins in accounts, plus the rewards that can't be spent yet, must equal what mining made.
function checkTotal(chain) {
  let total = 0n;
  for (const address of new Set([...chain.accounts.keys(), ...chain.best.slice(1).map(entry => entry.miner)])) {
    total += chain.account(address).balance;
  }
  assert.equal(total, REWARD * BigInt(chain.tip.height), 'coins appeared or vanished');
}

test('no coins exist before mining starts', () => {
  const chain = newChain();
  assert.equal(chain.tip.height, 0);
  assert.equal(chain.accounts.size, 0);
});

test('a new wallet mines coins and pays another wallet', () => {
  const chain = anaHasCoins();
  mine(chain, { payments: [pay(ana, ben, { amount: 3n * COIN, fee: FEE })] });
  assert.equal(balance(chain, ana), 7n * COIN - FEE);
  assert.equal(balance(chain, ben), 3n * COIN);
  assert.equal(chain.account(ana.address).nonce, 1n);
  checkTotal(chain);
});

test('the miner gets the fee with the reward', () => {
  const chain = anaHasCoins();
  mine(chain, { miner: cat.address, payments: [pay(ana, ben, { fee: FEE })] });
  assert.equal(balance(chain, cat), REWARD + FEE);
  assert.equal(chain.account(cat.address).spendable, 0n);
  mineMany(chain, REWARD_WAIT - 1);
  assert.equal(chain.account(cat.address).spendable, REWARD + FEE);
});

test('a mining reward can be spent in the 20th block after it, and not before', () => {
  const chain = newChain();
  mine(chain, { miner: ana.address }); // block 1
  mineMany(chain, REWARD_WAIT - 2); // up to block 19
  const payment = pay(ana, ben);
  assert.throws(() => mine(chain, { payments: [payment] }), /enough coins/); // block 20
  mine(chain);
  mine(chain, { payments: [payment] }); // block 21
  assert.equal(balance(chain, ben), 100n);
});

test('nobody can spend coins they do not have', () => {
  const chain = anaHasCoins();
  assert.throws(() => mine(chain, { payments: [pay(ben, cat)] }), /enough coins/);
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { amount: REWARD, fee: 1n })] }), /enough coins/);
  // So big that a careless sum would wrap around to a small number.
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { amount: 2n ** 64n - 1n, fee: 2n })] }), /enough coins/);
  assert.equal(chain.tip.height, REWARD_WAIT);
  checkTotal(chain);
});

test('a payment works once, and in order', () => {
  const chain = anaHasCoins();
  const first = pay(ana, ben);
  assert.throws(() => mine(chain, { payments: [first, first] }), /counter/);
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { nonce: 1n })] }), /counter/);
  mine(chain, { payments: [first] });
  assert.throws(() => mine(chain, { payments: [first] }), /counter/);
  // Two payments that only fit one at a time.
  const all = { amount: 9n * COIN, fee: 0n };
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { ...all, nonce: 1n }), pay(ana, cat, { ...all, nonce: 2n })] }), /enough coins/);
  checkTotal(chain);
});

test('paying yourself does not make coins', () => {
  const chain = anaHasCoins();
  mine(chain, { payments: [pay(ana, ana, { amount: 5n * COIN, fee: 0n })] });
  assert.equal(balance(chain, ana), REWARD);
  checkTotal(chain);
});

test('a block with one bad signature is refused', () => {
  const chain = anaHasCoins();
  for (const at of [SIGNED_SIZE + 5, SIGNED_SIZE + 3309 + 5]) {
    const payment = pay(ana, ben).slice();
    payment[at] ^= 1;
    assert.throws(() => mine(chain, { payments: [payment] }), /signature/);
  }
});

test('a block from another network is refused', () => {
  const elsewhere = { ...NETWORKS.instant, name: 'somewhere-else' };
  const other = newChain({ network: { ...elsewhere, genesis: genesisFor(elsewhere) } });
  assert.throws(() => newChain().add(makeBlock(other)), /parent/);
});

test('a block must carry enough work', () => {
  const hard = { ...network, easiest: 2n ** 256n / 1000n };
  const chain = newChain({ network: hard });
  const easy = newChain({ network });
  assert.throws(() => chain.add(makeBlock(easy, { parent: easy.tip })), /work/);
});

test('a block with wrong fields, size or payments is refused', () => {
  const chain = newChain();
  const good = makeBlock(chain);
  assert.throws(() => chain.add(good.subarray(0, HEADER_SIZE - 1)), /size/);
  assert.throws(() => chain.add(new Uint8Array([...good, 1])), /size/);
  assert.throws(() => chain.add(new Uint8Array(MAX_BLOCK_SIZE + 1)), /size/);
  assert.throws(() => mine(chain, { body: new Uint8Array(76 * PAYMENT_SIZE) }), /size/); // one payment too many
  assert.throws(() => chain.add(new Uint8Array([9, ...good.slice(1)])), /version/);
  assert.throws(() => mine(chain, { change: { height: 5 } }), /height/);
  assert.throws(() => mine(chain, { change: { payments: '00'.repeat(32) } }), /payments/);
  chain.add(good);
});

test('someone who damages the payments on the way can not get the real block refused', () => {
  const chain = anaHasCoins();
  const block = makeBlock(chain, { payments: [pay(ana, ben)] });
  const damaged = block.slice();
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => chain.add(damaged), /payments/);
  chain.add(block);
  assert.equal(balance(chain, ben), 100n);
});

test('a block can not be too old or too far ahead', () => {
  let now = Math.floor(Date.now() / 1000);
  const chain = newChain({ now: () => now });
  mineMany(chain, 12);
  assert.throws(() => mine(chain, { time: chain.earliestTime(chain.tip) - 1 }), /time/);
  // From 1.1.0 a block may be at most 3 minutes ahead of this node's clock (CLOCK_AHEAD). One further ahead waits: it is
  // tried again later, never marked broken, so nodes with the old 10 minutes and the new 3 can't split for good.
  assert.equal(CLOCK_AHEAD, 180);
  const early = makeBlock(chain, { time: now + 181 });
  assert.throws(() => chain.add(early), error => error.later === true && error.cheat === false);
  now += 1;
  chain.add(early);
  // MAX_AHEAD stays 10 minutes: it is the mainnet's maxBehind, part of its genesis id.
  assert.equal(MAX_AHEAD, 600);
});

test('a full block holds 75 payments', () => {
  assert.equal(Math.floor((MAX_BLOCK_SIZE - HEADER_SIZE) / PAYMENT_SIZE), 75);
});

test('the chain with more work wins, and its payments replace the old ones', () => {
  const changes = [];
  const chain = anaHasCoins({ onChange: change => changes.push(change) });
  const fork = chain.tip;
  const left = pay(ana, ben, { amount: 1n * COIN });
  mine(chain, { payments: [left] });
  const first = chain.tip;
  // Same work: the first one seen stays.
  const rival = mine(chain, { parent: fork, miner: cat.address, payments: [pay(ana, cat, { amount: 2n * COIN })] });
  assert.equal(chain.tip, first);
  mine(chain, { parent: rival, miner: cat.address });
  assert.equal(chain.tip.height, fork.height + 2);
  assert.equal(balance(chain, ben), 0n);
  assert.equal(chain.payment(decodePayment(left, network).id), undefined);
  assert.deepEqual(changes.at(-1).returned.map(payment => payment.to), [ben.address]);
  checkTotal(chain);
  // And back again, to the exact state it had.
  const back = mine(chain, { parent: first });
  mine(chain, { parent: back });
  assert.equal(balance(chain, ben), 1n * COIN);
  assert.deepEqual(chain.history.get(ana.address).map(payment => payment.to), [ben.address]);
  assert.equal(chain.history.has(cat.address), false);
  checkTotal(chain);
});

test('more blocks do not win against more work', () => {
  const chain = newChain({ network: { ...network, easiest: 2n ** 256n / 10n - 1n, maxReorg: 100 } });
  const start = mine(chain, { time: network.startTime + 1 });
  let slow = start;
  while (slow.height < 22) slow = mine(chain, { parent: slow, time: slow.time + 3600 }); // easy blocks
  let fast = start;
  while (fast.height < 21) fast = mine(chain, { parent: fast, time: chain.earliestTime(fast) }); // hard blocks
  assert.ok(fast.work > slow.work);
  assert.equal(chain.tip, fast);
});

test('a longer chain that breaks a rule is dropped, and the old one comes back', () => {
  const chain = anaHasCoins();
  const fork = chain.tip;
  mine(chain, { payments: [pay(ana, ben)] });
  const good = chain.tip;
  const rival = mine(chain, { parent: fork, payments: [pay(ben, cat)] }); // Ben has nothing here
  assert.throws(() => mine(chain, { parent: rival }), /enough coins/);
  assert.equal(chain.tip, good);
  assert.equal(balance(chain, ben), 100n);
  assert.throws(() => mine(chain, { parent: rival }), /broken/);
  checkTotal(chain);
  mine(chain);
});

test('starting again from saved blocks gives the same state', () => {
  const store = memoryStore();
  const chain = anaHasCoins({ store });
  const fork = chain.tip;
  mine(chain, { payments: [pay(ana, ben)] });
  const rival = mine(chain, { parent: fork, payments: [pay(ana, cat, { amount: 7n })] });
  mine(chain, { parent: rival });
  assert.throws(() => mine(chain, { payments: [pay(ben, cat)] }));
  const again = newChain({ store: memoryStore(store.saved) });
  assert.equal(again.tip.id, chain.tip.id);
  assert.deepEqual(again.accounts, chain.accounts);
  assert.equal(decodeBlock(store.saved[0], network).payments.length, 0);
});

test('rewards halve on schedule, then a tail reward pays every block forever', () => {
  const schedule = { first: 8n * COIN, halving: 5, tail: 2n * COIN };
  const halving = { ...network, reward: schedule };
  assert.deepEqual([1, 5, 6, 10, 11, 15, 16, 1000].map(height => rewardAt(halving, height) / COIN), [8n, 8n, 4n, 4n, 2n, 2n, 2n, 2n]);
  assert.equal(mined(halving, 17), (5n * 8n + 5n * 4n + 7n * 2n) * COIN);
  // Through the chain itself: the miner is paid each block's own reward.
  const chain = newChain({ network: halving });
  mineMany(chain, 12 + REWARD_WAIT, { miner: ana.address });
  assert.equal(chain.account(ana.address).balance, mined(halving, chain.tip.height));
  assert.equal(chain.account(ana.address).spendable, mined(halving, chain.tip.height - REWARD_WAIT + 1));
  // A schedule with a tail has no end, so it has no limit. Nothing is burned unless the rules say so.
  assert.equal(supplyLimit(halving), null);
  assert.equal(burned(halving, 1000), 0n);
  // The testnet keeps a flat 10 coins, burns nothing and has no limit.
  assert.equal(rewardAt(NETWORKS.testnet, 9_999_999), REWARD);
  assert.equal(burnedAt(NETWORKS.testnet, 9_999_999), 0n);
  assert.equal(burned(NETWORKS.testnet, 5000), 0n);
  assert.equal(mined(NETWORKS.testnet, 5000), 5000n * REWARD);
  assert.equal(supplyLimit(NETWORKS.testnet), null);
});

test('mainnet burns a quarter of each block reward, halves every 2,102,400 blocks and has no tail', () => {
  const mainnet = { reward: MAINNET_REWARD, reserve: 500_000_000n * COIN };
  const era = MAINNET_REWARD.halving;
  assert.deepEqual(MAINNET_REWARD, { first: 11_891_171_993n, halving: 2_102_400, tail: 0n, burn: 25 });
  // Block 1: the schedule gives 118.91171993 coins. The miner is paid 89.18378994 and 29.72792999 is burned.
  assert.deepEqual([scheduledAt(mainnet, 1), rewardAt(mainnet, 1), burnedAt(mainnet, 1)], [11_891_171_993n, 8_918_378_994n, 2_972_792_999n]);
  assert.deepEqual([scheduledAt(mainnet, era), rewardAt(mainnet, era)], [11_891_171_993n, 8_918_378_994n]);
  assert.deepEqual([scheduledAt(mainnet, era + 1), rewardAt(mainnet, era + 1), burnedAt(mainnet, era + 1)], [5_945_585_996n, 4_459_189_497n, 1_486_396_499n]);
  assert.equal(rewardAt(mainnet, 0), 0n);
  // The miner's part is rounded down, so the two parts always add up to the scheduled amount, to the unit.
  for (let n = 0; n < 40; n++) {
    const height = n * era + 1;
    assert.equal(rewardAt(mainnet, height) + burnedAt(mainnet, height), scheduledAt(mainnet, height));
    assert.ok(rewardAt(mainnet, height) * 100n <= scheduledAt(mainnet, height) * 75n);
  }
  // No tail: the schedule runs down to a single unit and then stops for good.
  assert.deepEqual([scheduledAt(mainnet, 32 * era + 1), rewardAt(mainnet, 32 * era + 1), burnedAt(mainnet, 32 * era + 1)], [2n, 1n, 1n]);
  assert.deepEqual([scheduledAt(mainnet, 34 * era), rewardAt(mainnet, 34 * era), burnedAt(mainnet, 34 * era)], [1n, 0n, 1n]);
  assert.deepEqual([scheduledAt(mainnet, 34 * era + 1), rewardAt(mainnet, 34 * era + 1), burnedAt(mainnet, 34 * era + 1)], [0n, 0n, 0n]);
  assert.equal(rewardAt(mainnet, 1e9), 0n);
  // All of it, for all time: about 375 million coins to miners and 125 million burned, out of a 500 million schedule.
  const end = 64 * era;
  assert.equal(mined(mainnet, end), 37_499_999_945_616_000n); // 374,999,999.45616
  assert.equal(burned(mainnet, end), 12_500_000_019_014_400n); // 125,000,000.190144
  assert.equal(mined(mainnet, 1e9), mined(mainnet, end));
  assert.equal(burned(mainnet, 1e9), burned(mainnet, end));
  // The limit is the schedule plus the reserve: just under 1 billion coins, and the burn keeps the real supply under it.
  assert.equal(supplyLimit(mainnet), mined(mainnet, end) + burned(mainnet, end) + 500_000_000n * COIN);
  assert.equal(supplyLimit(mainnet), 99_999_999_964_630_400n); // 999,999,999.646304
  assert.ok(supplyLimit(mainnet) <= 1_000_000_000n * COIN);
  assert.ok(mined(mainnet, end) + 500_000_000n * COIN < 875_000_000n * COIN);
  // Part way: the sums are the per-block amounts added up.
  assert.equal(mined(mainnet, era + 10), BigInt(era) * 8_918_378_994n + 10n * 4_459_189_497n);
  assert.equal(burned(mainnet, era + 10), BigInt(era) * 2_972_792_999n + 10n * 1_486_396_499n);
});

test('a block on mainnet rules pays the miner three quarters of the reward and every fee', () => {
  const burning = { ...network, reward: { first: 8n * COIN, halving: 5, tail: 0n, burn: 25 } };
  assert.deepEqual([1, 5, 6, 11, 16].map(height => rewardAt(burning, height) / (COIN / 2n)), [12n, 12n, 6n, 3n, 1n]); // 6, 6, 3, 1.5 and 0.75 coins
  const chain = newChain({ network: burning });
  mineMany(chain, REWARD_WAIT + 1, { miner: ana.address });
  const fee = 345_678n;
  mine(chain, { miner: cat.address, payments: [pay(ana, ben, { amount: COIN, fee, on: burning })] });
  // The miner gets its three quarters and the whole fee: no part of a fee is burned.
  assert.equal(chain.tip.height, REWARD_WAIT + 2);
  assert.equal(chain.account(cat.address).balance, rewardAt(burning, chain.tip.height) + fee);
  assert.equal(chain.account(ben.address).balance, COIN);
  // Every coin held is a coin paid to a miner: the burned part is in no account.
  const held = [ana, ben, cat].reduce((sum, who) => sum + chain.account(who.address).balance, 0n);
  assert.equal(held, mined(burning, chain.tip.height));
  assert.equal(mined(burning, chain.tip.height) + burned(burning, chain.tip.height), [...Array(chain.tip.height).keys()].reduce((sum, n) => sum + scheduledAt(burning, n + 1), 0n));
  assert.ok(burned(burning, 1000) * 3n >= mined(burning, 1000)); // the rounding goes to the burn, never to the miner
});

test('the lowest fee is priced by size', () => {
  assert.equal(minFee(1000), 10_000n);
  assert.equal(minFee(1001), 10_010n);
  assert.equal(minFee(1), 10n);
  assert.equal(minFee(PAYMENT_SIZE), 132_100n);
  assert.equal(minFee(11_258), 112_580n);
});
