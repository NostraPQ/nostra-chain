// Mainnet's rules: its network entry, 4 MB blocks, its difficulty numbers, the reserve and its seeds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { decodeBlock, encodeHeader, HEADER_SIZE, paymentsHash } from '../block.js';
import { concat } from '../bytes.js';
import { earliestTime, easing, nextTarget, workOf } from '../difficulty.js';
import { MAINNET_CHECKPOINTS, MAINNET_MIN_WORK } from '../rules.js';
import { startNode } from '../node.js';
import { PAYMENT_SIZE } from '../payment.js';
import { Queue } from '../queue.js';
import { burned, COIN, genesisFor, MAINNET_RESERVE, MAINNET_REWARD, MAINNET_SEEDS, mainnetLike, mined, NETWORKS, reserveOf, REWARD_WAIT, rewardAt, scheduledAt, settledAt, supplyLimit } from '../rules.js';
import { freePort, mine, mineMany, newChain, pay, person, until } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const rehearsal = NETWORKS.rehearsal;
// Mainnet's rules with no mining work, so the tests can make blocks.
const easy = mainnetLike('Mainnet rules, for the tests', 'nostra-mainnet-test', NETWORKS.instant.startTime, { startWork: 1n });

test('the testnet and the two local networks keep the first block they always had', () => {
  assert.equal(NETWORKS.testnet.genesis, '881fecc45740a67df2500d23f90f1b94585047bb95a993954d31859586539826');
  assert.equal(NETWORKS.local.genesis, 'ee08267e8e2ef29ee71f6d68151425989080a19cba4d1ee6b241c5c271e30897');
  assert.equal(NETWORKS.instant.genesis, '4fa3727820a2d9d33460d1aa539b49c0851e08ec191514cbe627cbcb63c2734c');
  assert.deepEqual(NETWORKS.testnet.seeds, ['nostra.sh:4300']);
  for (const name of ['testnet', 'local', 'instant']) {
    const { maxBlockSize, difficultyBlocks, longestWait, reserve, easeFromNewest, maxBehind } = NETWORKS[name];
    assert.deepEqual({ maxBlockSize, difficultyBlocks, longestWait, reserve, easeFromNewest, maxBehind }, { maxBlockSize: 1_000_000, difficultyBlocks: 90, longestWait: 6, reserve: 0n, easeFromNewest: false, maxBehind: null });
  }
});

test('a payment counts as settled after 100 blocks on mainnet\'s rules, and that number is not part of the first block', () => {
  assert.deepEqual(settledAt(rehearsal), { usual: 100, large: 100 });
  assert.deepEqual(settledAt(NETWORKS.testnet), { usual: 7, large: 30 }); // the testnet keeps its own
  assert.deepEqual(settledAt(NETWORKS.local), { usual: 7, large: 30 });
  // It is advice for apps, so changing it later must not make a new network.
  assert.equal(mainnetLike('x', 'nostra-rehearsal-1', rehearsal.startTime, { port: 4250, api: 4260, settled: 30 }).genesis, rehearsal.genesis);
  assert.deepEqual(settledAt(mainnetLike('x', 'x-1', rehearsal.startTime, { settled: 30 })), { usual: 30, large: 30 });
});

test('mainnet has the decided rules and its own first block, and the rehearsal had the same rules', () => {
  const { mainnet } = NETWORKS;
  assert.deepEqual([mainnet.name, mainnet.port, mainnet.api, mainnet.test, mainnet.coin], ['nostra-mainnet-1', 4200, 4210, false, 'N']);
  assert.equal(mainnet.genesis, 'cb1732f5204bf3b933d01f6a96f822279ccd11bceceb9ca20cd7baae2af72967');
  assert.equal(mainnet.genesis, genesisFor(mainnet));
  assert.deepEqual(mainnet.reward, { first: 11_891_171_993n, halving: 2_102_400, tail: 0n, burn: 25 });
  assert.equal(reserveOf(mainnet), 500_000_000n * COIN);
  assert.equal(supplyLimit(mainnet), 99_999_999_964_630_400n); // 999,999,999.646304 coins
  assert.deepEqual(mainnet.seeds, MAINNET_SEEDS);
  // The rehearsal ran the same rules under another name, start and ports.
  const rulesOf = ({ blockSeconds, easiest, reward, maxBlockSize, difficultyBlocks, longestWait, reserve, easeFromNewest, maxBehind, maxReorg }) => ({ blockSeconds, easiest, reward, maxBlockSize, difficultyBlocks, longestWait, reserve, easeFromNewest, maxBehind, maxReorg });
  assert.deepEqual(rulesOf(mainnet), rulesOf(rehearsal));
  const { name, blockSeconds, maxBlockSize, difficultyBlocks, longestWait, reserve, reward, pauseAlone, port, api, maxReorg, seeds } = rehearsal;
  assert.deepEqual({ name, blockSeconds, maxBlockSize, difficultyBlocks, longestWait, reserve, pauseAlone, port, api, maxReorg, seeds }, {
    name: 'nostra-rehearsal-1', blockSeconds: 60, maxBlockSize: 4_000_000, difficultyBlocks: 60, longestWait: 20, reserve: 500_000_000n * COIN,
    pauseAlone: true, port: 4250, api: 4260, maxReorg: 30, seeds: ['seed1.nostra.sh:4250', 'seed2.nostra.sh:4250', 'seed3.nostra.sh:4250'],
  });
  assert.equal(reward, MAINNET_REWARD);
  assert.equal(scheduledAt(rehearsal, 1), 11_891_171_993n); // 118.91171993 coins by the schedule
  assert.equal(rewardAt(rehearsal, 1), 8_918_378_994n); // the miner is paid 89.18378994: a quarter is burned
  assert.equal(supplyLimit(rehearsal), 99_999_999_964_630_400n); // a hard limit just under 1 billion coins, and no tail
  assert.equal(workOf(rehearsal.easiest), 2048n); // one computer can always keep the chain moving
  assert.deepEqual({ easeFromNewest: rehearsal.easeFromNewest, maxBehind: rehearsal.maxBehind }, { easeFromNewest: true, maxBehind: 600 });
  assert.equal(rehearsal.genesis, genesisFor(rehearsal));
  assert.notEqual(rehearsal.genesis, easy.genesis);
  // Three seeds or more, each on its own server.
  assert.ok(MAINNET_SEEDS.length >= 3 && new Set(MAINNET_SEEDS.map(seed => seed.split(':')[0])).size === MAINNET_SEEDS.length);
});

test('every mainnet rule is part of the first block', () => {
  const others = [
    { maxBlockSize: 4_000_001 }, { difficultyBlocks: 61 }, { longestWait: 21 }, { reserve: MAINNET_RESERVE + 1n }, { reserve: 0n },
    { easeFromNewest: false }, { maxBehind: null }, { maxBehind: 601 },
    { name: 'nostra-rehearsal-2' }, { startTime: rehearsal.startTime + 1 }, { blockSeconds: 61 }, { easiest: rehearsal.easiest - 1n },
    { reward: { ...MAINNET_REWARD, tail: COIN } }, { reward: { ...MAINNET_REWARD, halving: 2_102_401 } }, { reward: { ...MAINNET_REWARD, first: MAINNET_REWARD.first + 1n } },
    { reward: { ...MAINNET_REWARD, burn: 0 } }, { reward: { ...MAINNET_REWARD, burn: 24 } }, { reward: { ...MAINNET_REWARD, burn: 100 } },
  ].map(change => genesisFor({ ...rehearsal, ...change }));
  assert.equal(new Set([rehearsal.genesis, ...others]).size, others.length + 1);
  // A burn that is not a whole percent from 0 to 100 is no rule at all.
  for (const burn of [-1, 101, 12.5, '25']) assert.throws(() => genesisFor({ ...rehearsal, reward: { ...MAINNET_REWARD, burn } }));
});

test('the reserve is a number in the rules: no account holds it, and every coin on the chain was mined', () => {
  assert.equal(reserveOf(easy), MAINNET_RESERVE);
  assert.equal(reserveOf(NETWORKS.testnet), 0n);
  const chain = newChain({ network: easy });
  mineMany(chain, REWARD_WAIT + 2, { miner: ana.address });
  mine(chain, { miner: ben.address, payments: [pay(ana, ben, { amount: 30n * COIN, on: easy })] });
  mine(chain, { miner: ana.address, payments: [pay(ben, person('cat'), { amount: 7n * COIN, on: easy }), pay(ana, ben, { amount: COIN, nonce: 1n, on: easy })] });
  mineMany(chain, 5, { miner: person('dan').address });
  const holders = ['ana', 'ben', 'cat', 'dan'].map(name => person(name).address);
  assert.equal(chain.accounts.size, 3); // dan's rewards can't be spent yet
  const held = holders.reduce((sum, address) => sum + chain.account(address).balance, 0n);
  assert.equal(held, mined(easy, chain.tip.height));
  assert.equal(held, BigInt(chain.tip.height) * 8_918_378_994n);
  // The burned quarter is in no account at all.
  assert.equal(burned(easy, chain.tip.height), BigInt(chain.tip.height) * 2_972_792_999n);
  // The rewards never reach into the reserve: the whole schedule, paid and burned, stays under 500 million coins.
  const end = 64 * MAINNET_REWARD.halving;
  const scheduled = mined(easy, end) + burned(easy, end);
  assert.ok(scheduled < 500_000_000n * COIN && scheduled > 499_999_999n * COIN, String(scheduled));
  assert.equal(supplyLimit(easy), scheduled + MAINNET_RESERVE);
  assert.ok(supplyLimit(easy) <= 1_000_000_000n * COIN);
  // Miners are paid about 375 million of it. There is no tail: after the last halving a block pays its fees only.
  assert.ok(mined(easy, end) < 375_000_000n * COIN && mined(easy, end) > 374_999_999n * COIN, String(mined(easy, end)));
  assert.equal(rewardAt(easy, 50 * MAINNET_REWARD.halving), 0n);
});

test('a block may be up to 4 MB on mainnet rules, and no bigger', () => {
  const payment = pay(ana, ben, { on: easy });
  assert.equal(payment.length, PAYMENT_SIZE);
  const block = count => {
    const body = concat(...Array(count).fill(payment));
    return concat(encodeHeader({ height: 1, previous: easy.genesis, payments: paymentsHash(body), miner: ana.address, time: easy.startTime + 1, nonce: 0n }), body);
  };
  const most = Math.floor((4_000_000 - HEADER_SIZE) / PAYMENT_SIZE);
  assert.equal(most, 302);
  assert.equal(decodeBlock(block(80), easy).payments.length, 80); // 1.06 MB
  assert.equal(decodeBlock(block(most), easy).payments.length, most);
  assert.throws(() => decodeBlock(block(most + 1), easy), /wrong size/);
  assert.throws(() => decodeBlock(block(80), NETWORKS.instant), /wrong size/); // too big for a testnet block
  assert.equal(decodeBlock(block(75), NETWORKS.instant).payments.length, 75);
  // A miner fills 1 MB unless it chooses more, up to the network's own size (hostile.test.js).
  assert.equal(new Queue(newChain({ network: easy })).room, 1_000_000 - HEADER_SIZE);
  assert.equal(new Queue(newChain({ network: easy }), { fill: 4_000_000 }).room, 4_000_000 - HEADER_SIZE);
  assert.equal(new Queue(newChain()).room, 1_000_000 - HEADER_SIZE);
});

// A chain of blocks that took these numbers of seconds, all with the same difficulty.
function chainOf(seconds, difficulty) {
  let parent = { height: 0, time: 0 };
  let time = 1000;
  for (const gap of [60, ...seconds]) parent = { height: parent.height + 1, time: (time += gap), difficulty, parent };
  return parent;
}
const steady = (gap, count) => Array(count).fill(gap);
const change = (network, seconds) => {
  const difficulty = workOf(network.easiest) * 1000n;
  return Number(workOf(nextTarget(network, chainOf(seconds, difficulty)))) / Number(difficulty);
};
const near = (value, wanted, slack = 0.001) => assert.ok(Math.abs(value / wanted - 1) < slack, `${value} is not about ${wanted}`);

test('mainnet difficulty follows the last 60 blocks', () => {
  near(change(rehearsal, steady(60, 60)), 1);
  near(change(rehearsal, steady(30, 60)), 2);
  near(change(rehearsal, steady(120, 60)), 0.5);
  // Blocks older than the last 60 don't count on mainnet. On the testnet, with its 90, they still do.
  const fastThenOnTime = [...steady(5, 30), ...steady(60, 60)];
  near(change(rehearsal, fastThenOnTime), 1);
  assert.ok(change(NETWORKS.testnet, fastThenOnTime) > 1.05);
  near(change(rehearsal, steady(0, 60)), 10); // never more than ten times harder at once
});

test('on mainnet a wait counts as up to 20 block times, so the difficulty comes down faster after miners leave', () => {
  const short = { ...rehearsal, longestWait: 6 };
  const afterWait = seconds => [...steady(60, 59), seconds];
  // Up to 6 block times both count the same. A wait of 15 counts in full on mainnet, and as 6 with the testnet's number.
  assert.equal(change(rehearsal, afterWait(300)), change(short, afterWait(300)));
  assert.ok(change(rehearsal, afterWait(900)) < change(short, afterWait(900)) * 0.85);
  assert.equal(change(short, afterWait(900)), change(short, afterWait(360)));
  // Two hours count as 20 minutes, no more.
  assert.equal(change(rehearsal, afterWait(7200)), change(rehearsal, afterWait(1200)));
  assert.ok(change(rehearsal, afterWait(1200)) > 0.6);
  // After five slow blocks in a row mainnet has eased much further.
  const slow = [...steady(60, 55), ...steady(1200, 5)];
  assert.ok(change(rehearsal, slow) < 0.35 && change(short, slow) > 0.5, `${change(rehearsal, slow)} ${change(short, slow)}`);
});

test('on mainnet a block dated ten minutes late, followed by honest ones, changes nothing', () => {
  // The late date is counted in full, and the honest blocks after it count for no time until the clock has caught up.
  const late = [...steady(60, 30), 660, -540, ...steady(60, 28)];
  near(change(rehearsal, late), 1, 0.08);
  // With the testnet's numbers the same blocks make it harder: the late block counts as 6 minutes, not 11.
  assert.ok(change({ ...rehearsal, longestWait: 6 }, late) > change(rehearsal, late));
});

test('the API shows the supply, the reserve and the block size', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  // Free ports, so the test never collides with another program on this computer.
  const [port, api, plainPort, plainApi] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const node = await startNode({ network: easy, folder, port, api });
  const plain = await startNode({ network: NETWORKS.instant, folder: join(folder, 'plain'), port: plainPort, api: plainApi });
  t.after(async () => {
    await node.close();
    await plain.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const get = async (api, path) => (await fetch(`http://127.0.0.1:${api}/api${path}`)).json();
  const reserve = { set: '50000000000000000', claimed: '0', left: '50000000000000000' };
  const limit = '99999999964630400'; // 999,999,999.646304 coins: the schedule and the reserve
  assert.deepEqual(await get(api, '/supply'), { height: 0, mined: '0', burned: '0', waiting: '0', circulating: '0', reserve, total: reserve.set, limit });
  mineMany(node.chain, 3, { miner: ana.address });
  // Rewards wait 20 blocks before they can be spent: until then they are mined, but not circulating.
  // The burned quarter is counted on its own: it is in neither `mined` nor `total`.
  assert.deepEqual(await get(api, '/supply'), { height: 3, mined: '26755136982', burned: '8918378997', waiting: '26755136982', circulating: '0', reserve, total: String(26755136982n + 50000000000000000n), limit });
  mineMany(node.chain, 20, { miner: ana.address });
  const later = await get(api, '/supply');
  assert.equal(later.circulating, String(4n * 8918378994n)); // blocks 1 to 4 can be spent at block 23
  assert.equal(later.burned, String(23n * 2972792999n));
  assert.equal(BigInt(later.mined) + BigInt(later.burned), 23n * 11891171993n); // paid and burned add up to the schedule
  assert.equal(BigInt(later.total), BigInt(later.mined) + BigInt(reserve.set));
  assert.ok(BigInt(later.total) + BigInt(later.burned) <= BigInt(later.limit));
  assert.equal(BigInt(later.circulating) + BigInt(later.waiting), BigInt(later.mined));
  assert.equal(BigInt(later.circulating), [...node.chain.accounts.values()].reduce((sum, account) => sum + account.balance, 0n)); // to the unit
  const network = await get(api, '/network');
  assert.equal(network.blockSize, '4 MB');
  assert.deepEqual(network.settled, { usual: 100, large: 100 }); // mainnet's rules: 100 blocks, one number for every amount
  assert.match(network.reserve, /^500,000,000 coins set aside at the first block/);
  assert.equal(network.reward, '118.91171993 coins a block by the schedule, halving every 2,102,400 blocks until none is left');
  assert.equal(network.burn, "25% of each block's scheduled reward is burned: it is paid to no address. The miner is paid the rest, 89.18378994 coins a block at the start, and every fee");
  // A network without a reserve says so with zeros, and has no reserve line. With a flat reward it has no limit and burns nothing.
  mine(plain.chain, { miner: ana.address });
  assert.deepEqual(await get(plainApi, '/supply'), { height: 1, mined: '1000000000', burned: '0', waiting: '1000000000', circulating: '0', reserve: { set: '0', claimed: '0', left: '0' }, total: '1000000000' });
  const other = await get(plainApi, '/network');
  assert.equal(Object.hasOwn(other, 'burn'), false);
  assert.equal(other.blockSize, '1 MB');
  assert.equal(Object.hasOwn(other, 'reserve'), false);
});

test('a node given several seeds joins through whichever answers', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = [];
  t.after(async () => {
    await Promise.all(running.map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  const start = async (port, peers) => {
    const node = await startNode({ network: NETWORKS.instant, folder: join(root, String(port)), port, peers, retry: 100 });
    running.push(node);
    return node;
  };
  const [seedPort, joinerPort, secondPort, downPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const seed = await start(seedPort, []);
  mineMany(seed.chain, 5, { miner: ana.address });
  // Two of the three seeds are down, the first one included.
  const joiner = await start(joinerPort, [secondPort, seedPort, downPort]);
  await until(() => joiner.chain.tip.id === seed.chain.tip.id);
  assert.equal(joiner.peers.count, 1);
  assert.equal(joiner.peers.dials.size, 3); // it keeps trying the other two
  // A second seed comes up later: the node joins it too, with nothing to restart.
  const second = await start(secondPort, [seedPort]);
  await until(() => joiner.peers.count === 2 && second.chain.tip.id === seed.chain.tip.id);
  // The first seed goes away: the node stays on the network through the second.
  await seed.close();
  running.splice(running.indexOf(seed), 1);
  await until(() => joiner.peers.count === 1);
  mine(second.chain, { miner: ben.address });
  await until(() => joiner.chain.tip.id === second.chain.tip.id);
  assert.equal(joiner.chain.tip.height, 6);
});

test('on mainnet a block dated early, then one dated late, gets no easing: there was no real wait', () => {
  // Blocks a minute apart, the newest at `now`. Then a block dated ten minutes back, and on top of it one dated ten
  // minutes ahead of the clock: 20 block times after its parent, with no stall anywhere.
  const honest = chainOf(steady(60, 30), 1_000_000n);
  const now = honest.time;
  const early = { height: honest.height + 1, time: now - 600, difficulty: 1_000_000n, parent: honest };
  const late = now + 600;
  const old = { ...rehearsal, easeFromNewest: false };
  assert.equal(easing(old, early, late), 1n); // the testnet's rule: counted from the parent, so half the work
  assert.equal(easing(rehearsal, early, late), 0n); // mainnet's: counted from the newest of the last 11 blocks
  assert.ok(nextTarget(old, early, late) > nextTarget(rehearsal, early, late));
  // A real stall is still eased, the same by both: 20 minutes after the newest block, and more for longer.
  assert.equal(easing(rehearsal, honest, now + 1199), 0n);
  assert.equal(easing(rehearsal, honest, now + 1200), 1n);
  assert.equal(easing(rehearsal, honest, now + 1800), 2n);
  assert.equal(easing(old, honest, now + 1800), 2n);
  // After a block that was dated ahead, the wait counts from that date, not from the honest block on top of it.
  const ahead = { height: honest.height + 1, time: now + 600, difficulty: 1_000_000n, parent: honest };
  const after = { height: ahead.height + 1, time: now + 60, difficulty: 1_000_000n, parent: ahead };
  assert.equal(easing(old, after, now + 1260), 1n);
  assert.equal(easing(rehearsal, after, now + 1260), 0n);
  assert.equal(easing(rehearsal, after, now + 1800), 1n);
});

test('on mainnet a block may not be dated more than ten minutes before the newest of the last 11', () => {
  const honest = chainOf(steady(60, 30), 1000n);
  const now = honest.time;
  const testnet = { ...rehearsal, maxBehind: null };
  // Blocks a minute apart: the middle of the last 11 is five minutes back. Both rules give that.
  assert.equal(earliestTime(testnet, honest), now - 300 + 1);
  assert.equal(earliestTime(rehearsal, honest), now - 300 + 1);
  // One block dated ten minutes ahead: the middle hardly moves, but on mainnet the next block can't go back behind
  // the real time. Honest miners lose nothing by it: they date their blocks by the clock anyway.
  const ahead = { height: honest.height + 1, time: now + 600, difficulty: 1000n, parent: honest };
  assert.equal(earliestTime(testnet, ahead), now - 240 + 1);
  assert.equal(earliestTime(rehearsal, ahead), now);
  // A miner with nine blocks in ten dates each as early as allowed. By the testnet's rule the chain's clock falls
  // further and further behind. By mainnet's it stays within ten minutes of the newest honest block.
  const drag = network => {
    let tip = honest;
    for (let i = 0; i < 208; i++) tip = { height: tip.height + 1, time: i % 10 === 9 && i < 200 ? now + (i + 1) * 60 : earliestTime(network, tip), difficulty: 1000n, parent: tip };
    return now + 200 * 60 - tip.time; // how far the newest block's date is behind the last honest one
  };
  assert.ok(drag(testnet) > 30 * 60, `${drag(testnet)}`);
  assert.ok(drag(rehearsal) > 0 && drag(rehearsal) <= 600, `${drag(rehearsal)}`);
});

test('a node on mainnet rules refuses a block dated too far back, and takes the earliest one allowed', () => {
  // Thirty seconds instead of ten minutes, so the test can show it without dating blocks far ahead of the clock.
  const tight = mainnetLike('Mainnet rules, a short limit', 'nostra-mainnet-test-tight', NETWORKS.instant.startTime, { startWork: 1n, maxBehind: 30 });
  const chain = newChain({ network: tight });
  mineMany(chain, 12);
  const newest = chain.tip.time;
  const ahead = mine(chain, { time: newest + 100 });
  assert.equal(chain.earliestTime(ahead), newest + 70);
  assert.throws(() => mine(chain, { time: newest + 69 }), /This block's time is too old\./);
  assert.equal(mine(chain, { time: newest + 70 }), chain.tip);
  assert.equal(mine(chain), chain.tip); // a miner that dates by the clock is moved up to the earliest time allowed
  assert.equal(chain.tip.time, chain.earliestTime(chain.tip.parent));
  // The same dates on the testnet's rule: only the middle of the last 11 counts.
  const plain = newChain();
  mineMany(plain, 12);
  const base = plain.tip.time;
  mine(plain, { time: base + 100 });
  mine(plain, { time: base + 1 });
  assert.equal(plain.tip.height, 14);
});

test('a release with a checkpoint and a lowest work keeps a new mainnet node off a made-up chain', () => {
  // Mainnet has had a checkpoint since 1.0.1. The checkpoints are not part of the first block: a later version adds to
  // them without making a new network, and nodes with and without them stay on the same one.
  const heights = Object.keys(MAINNET_CHECKPOINTS).map(Number);
  assert.ok(heights.length >= 1);
  for (const height of heights) assert.match(MAINNET_CHECKPOINTS[height], /^[0-9a-f]{64}$/);
  assert.ok(MAINNET_MIN_WORK > 2048n * BigInt(Math.max(...heights)), 'no block has less work than the easiest one');
  const start = Date.UTC(2026, 11, 14, 14, 38, 5) / 1000;
  for (const extra of [{}, { checkpoints: MAINNET_CHECKPOINTS, minWork: MAINNET_MIN_WORK }]) {
    assert.equal(mainnetLike('Nostra', 'nostra-mainnet-1', start, extra).genesis, 'cb1732f5204bf3b933d01f6a96f822279ccd11bceceb9ca20cd7baae2af72967');
  }
  const make = extra => mainnetLike('Mainnet rules, for a test', 'nostra-mainnet-test-release', NETWORKS.instant.startTime, { startWork: 1n, ...extra });
  const real = newChain({ network: make() });
  mineMany(real, 20);
  const shipped = make({ checkpoints: { 10: real.best[10].id }, minWork: real.best[10].work });
  assert.equal(shipped.genesis, real.network.genesis);
  // A new node whose seed names lead to an attacker gets 8 fresh blocks from the first block on.
  const thief = person('thief').address;
  const plain = newChain({ network: make() });
  mineMany(plain, 8, { miner: thief });
  assert.equal(plain.synced(), true, 'without a lowest work the node believes it has caught up');
  const fresh = newChain({ network: shipped });
  mineMany(fresh, 8, { miner: thief });
  assert.equal(fresh.synced(), false, 'with it, it does not');
  // So the limit on chain changes doesn't hold it there: the first node with the real chain moves it over.
  for (const entry of real.best.slice(1)) fresh.add(real.blockBytes(entry));
  assert.equal(fresh.tip.id, real.tip.id);
  assert.equal(fresh.synced(), true);
  // And the made-up chain can't grow past the checkpoint's height on any node of this version.
  const stuck = newChain({ network: shipped });
  mineMany(stuck, 9, { miner: thief });
  assert.throws(() => mine(stuck, { miner: thief }), /this version has a checkpoint there/);
});
