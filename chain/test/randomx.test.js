import test from 'node:test';
import assert from 'node:assert/strict';
import { powHash } from '../block.js';
import { fromHex } from '../bytes.js';
import { Chain } from '../chain.js';
import { nextTarget, workOf } from '../difficulty.js';
import { KEY_EVERY, KEY_LAG, keyHeight, randomx, randomxHash } from '../randomx.js';
import { DIFFICULTY_BLOCKS, NETWORKS, randomxFrom } from '../rules.js';
import { Queue } from '../queue.js';
import { Work } from '../work.js';
import { makeBlock, memoryStore, mineMany, network, person } from './helpers.js';

const text = value => new TextEncoder().encode(value);

// RandomX v1.2.1's own test vector (src/tests/tests.cpp line 973), through the addon this release ships for this system.
test('the RandomX addon gives RandomX\'s own test vector, read as a big-endian number like the scrypt hash', () => {
  const hash = '639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f';
  assert.equal(Buffer.from(randomx().hash(text('test key 000'), text('This is a test'))).toString('hex'), hash);
  assert.equal(randomxHash(text('test key 000'), text('This is a test')), BigInt(`0x${hash}`));
});

test('the key is a block at least 64 below, and changes every 2,048 blocks', () => {
  assert.equal(KEY_EVERY, 2048);
  assert.equal(KEY_LAG, 64);
  for (const height of [1, 64, 65, 2048, 2112]) assert.equal(keyHeight(height), 0);
  assert.equal(keyHeight(2113), 2048);
  assert.equal(keyHeight(4160), 2048);
  assert.equal(keyHeight(4161), 4096);
  for (let height = 2113; height < 20_000; height += 37) {
    const at = keyHeight(height);
    assert.ok(at % 2048 === 0 && at <= height - 65 && height - 65 - at < 2048, `${height} -> ${at}`);
  }
});

test('the key comes from the block\'s own branch: a branch that splits below the key block has its own key', () => {
  const id = (height, side = '') => `${side || '00'}${height.toString(16).padStart(62, '0')}`;
  const best = [];
  for (let height = 0; height < 2300; height++) best.push({ height, id: id(height), parent: best[height - 1] });
  const entries = new Map();
  const branch = (from, to) => {
    let parent = best[from];
    for (let height = from + 1; height <= to; height++) {
      parent = { height, id: id(height, 'ff'), parent };
      entries.set(parent.id, parent);
    }
    return parent;
  };
  const chain = { best, entries, isBest: Chain.prototype.isBest, upFrom: Chain.prototype.upFrom };
  const keyFor = (height, parent) => Buffer.from(Chain.prototype.keyFor.call(chain, height, parent)).toString('hex');
  assert.equal(keyFor(2200, best[2199]), id(2048)); // on the winning chain
  assert.equal(keyFor(2200, branch(2000, 2199)), id(2048, 'ff')); // split below the key block: the branch's own block 2048
  entries.clear();
  assert.equal(keyFor(2200, branch(2100, 2199)), id(2048)); // split above it: the same key as the winning chain
  assert.equal(keyFor(100, best[99]), id(0)); // the first keys are the first block
});

// A chain of blocks for the difficulty: each { height, time, difficulty }, the newest returned.
function blocks(list) {
  let parent = { height: 0, time: 0 };
  for (const { height, time, difficulty } of list) parent = { height, time, difficulty, parent };
  return parent;
}

test('at the switch the difficulty starts again: RandomX\'s start, then only RandomX blocks count, and it can fall from there', () => {
  const start = 50_000n;
  const net = { ...NETWORKS.testnet, randomx: randomxFrom(200, start) };
  const scrypt = Array.from({ length: 199 }, (_, i) => ({ height: i + 1, time: 1000 + 60 * i, difficulty: 5_000_000n }));
  const before = blocks(scrypt);
  assert.equal(nextTarget(net, before), net.randomx.start, 'block 200, the first RandomX block');
  assert.notEqual(nextTarget(NETWORKS.testnet, before), net.randomx.start, 'without the switch it follows the scrypt blocks');
  const first = blocks([...scrypt, { height: 200, time: 1000 + 60 * 199, difficulty: start }]);
  assert.equal(nextTarget(net, first), net.randomx.start, 'block 201: one RandomX block is not yet a speed');
  const rx = (gap, count, difficulty = start) => Array.from({ length: count }, (_, i) => ({ height: 200 + i, time: 1000 + 60 * 199 + gap * i, difficulty }));
  const near = (target, wanted) => assert.ok(Math.abs(Number(workOf(target)) / Number(wanted) - 1) < 0.01, `${workOf(target)} is not about ${wanted}`);
  near(nextTarget(net, blocks([...scrypt, ...rx(60, DIFFICULTY_BLOCKS + 1)])), start); // on time: it stays
  near(nextTarget(net, blocks([...scrypt, ...rx(30, DIFFICULTY_BLOCKS + 1)])), 2n * start); // twice as fast: twice the work
  const slow = nextTarget(net, blocks([...scrypt, ...rx(240, DIFFICULTY_BLOCKS + 1)]));
  assert.ok(slow > net.randomx.start, 'slower than planned: easier than the start');
  assert.ok(slow <= net.easiest);
});

test('a node with the switch takes RandomX blocks from it, refuses scrypt-only ones there, and an old node refuses RandomX blocks', () => {
  const easiest = 2n ** 256n / 16n - 1n; // one try in 16 passes, so both kinds of block can be told apart
  const old = { ...network, easiest };
  const net = { ...old, randomx: randomxFrom(6, 16n) };
  const chain = new Chain({ network: net, store: memoryStore() });
  const before = new Chain({ network: old, store: memoryStore() });
  mineMany(chain, 5); // blocks 1 to 5: scrypt
  for (let height = 1; height <= 5; height++) before.add(chain.blockBytes(chain.best[height]));
  assert.equal(before.tip.id, chain.tip.id);

  // A block 6 that is right by RandomX and wrong by scrypt: the new node takes it, the old one doesn't.
  let block;
  for (let time = chain.tip.time + 60; ; time++) {
    block = makeBlock(chain, { time });
    if (powHash(block.subarray(0, 117)) > easiest) break;
  }
  assert.throws(() => before.add(block), /enough work/);
  const six = chain.add(block);
  assert.equal(chain.tip.height, 6);
  assert.ok(chain.workHash(block.subarray(0, 117), 6, chain.best[5]) <= net.randomx.start);
  assert.equal(chain.tip.id, six.id ?? chain.tip.id);

  // A block 7 that is right by scrypt and wrong by RandomX: refused.
  const target = chain.nextTarget(chain.tip, chain.tip.time + 60);
  const parent = chain.tip;
  const header = makeBlock(chain, { time: chain.tip.time + 60 }).subarray(0, 117);
  let wrong;
  for (let nonce = 0n; ; nonce++) {
    const bytes = Uint8Array.from(header);
    new DataView(bytes.buffer).setBigUint64(109, nonce);
    if (powHash(bytes) <= easiest && chain.workHash(bytes, 7, parent) > target) { wrong = bytes; break; }
  }
  assert.throws(() => chain.add(wrong), /enough work/);
  assert.equal(chain.tip.height, 6);
  assert.deepEqual(fromHex(chain.tip.id).length, 32);
});

test('a branch with more work replaces RandomX blocks across the switch', () => {
  const net = { ...network, randomx: randomxFrom(4, 1n) };
  const clock = Math.floor(Date.now() / 1000) + 3600; // the branch's blocks are dated a minute apart, so the clock is ahead
  const chain = new Chain({ network: net, store: memoryStore(), now: () => clock });
  mineMany(chain, 5); // 1-3 scrypt, 4-5 RandomX
  const fork = chain.best[2];
  let parent = fork;
  for (let i = 0; i < 4; i++) parent = chain.add(makeBlock(chain, { parent, time: parent.time + 61 }));
  assert.equal(chain.tip.height, 6);
  assert.equal(chain.tip.id, parent.id);
  assert.equal(chain.best[3].parent.id, fork.id);
});

// A web page that mines one block (work.js, GET /api/work) needs to know which work and, past the switch, which key.
test('work handed to a web miner says scrypt before the switch, and RandomX with the key from it on', () => {
  const chain = new Chain({ network: { ...network, randomx: randomxFrom(3, 1n) }, store: memoryStore() });
  const work = new Work({ chain, queue: new Queue(chain) });
  mineMany(chain, 1);
  assert.equal(work.give(person('ana').address).key, null); // block 2: scrypt
  mineMany(chain, 1);
  const { header, key } = work.give(person('ana').address); // block 3: RandomX
  assert.equal(Buffer.from(key).toString('hex'), chain.best[0].id); // the first keys are the first block
  assert.equal(header.length, 117);
});

test('the network\'s description says scrypt until the switch and RandomX from it', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { startNode } = await import('../node.js');
  const { freePort } = await import('./helpers.js');
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const api = await freePort();
  const node = await startNode({ network: { ...network, randomx: randomxFrom(2_000, 1n) }, folder: join(root, 'a'), port: await freePort(), api });
  t.after(() => node.close());
  const about = await (await fetch(`http://127.0.0.1:${api}/api/network`)).json();
  assert.equal(about.mining, 'Proof of work: scrypt until block 1,999, RandomX from block 2,000');
});
