// 1.2.4: RandomX caches, onion visitors, false alarms, the proxy,
// control characters, the height bound, the reorg check. More in wallet-counter.test.js and bridge-node.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as dialTcp, createServer } from 'node:net';
import { join } from 'node:path';
import { ANCHOR_SPEED, ANCHORS, believableHeight, plannedHeight } from '../believable.js';
import { toHex } from '../bytes.js';
import { KEY_BUILD_EVERY, MAX_SIDE_BYTES, sideLimit } from '../chain.js';
import { check } from '../check.js';
import { startNode } from '../node.js';
import { decodeNodes, encodeNodes, Peers, TYPES } from '../peers.js';
import { highestBelievable, MAINNET_CHECKPOINTS, NETWORKS } from '../rules.js';
import { parseClean } from '../style.js';
import { freePort, mineMany, network, newChain, until } from './helpers.js';

const socket = (remoteAddress = '127.0.0.1') => ({ remoteAddress, destroyed: false, writes: [], writableLength: 0, destroy() { this.destroyed = true; }, write(bytes) { this.writes.push(bytes); } });
const peersFor = (options = {}) => new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, submit() {}, port: 4200, log: () => {}, ...options });
const reward = n => `0x${String(n).repeat(64)}`;

test('(1.2.4) the tip\'s RandomX key is never pushed out, and an OLDER key gets a cache at most every 10 s of the chain\'s own clock', t => {
  // The chain's own clock (seconds, from Date.now()), not one of the test's: at first the limit was 10,000 s.
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 27, 12) });
  assert.ok(KEY_BUILD_EVERY * 1000 < 60_000, 'well under a minute');
  const chain = newChain();
  Object.defineProperty(chain, 'tip', { value: { height: 20_600 } }); // keys of 20,480 (the tip's), 18,432 and 16,384 exist
  const key = n => new Uint8Array(32).fill(n), [T, A, B, F] = [key(1), key(2), key(3), key(4)];
  chain.keyFor = () => T; // the key the next block needs
  const hashed = [];
  chain.rxHash = k => { hashed.push(k[0]); return 0n; };
  const header = new Uint8Array(117), OLD = 16_500, OLDER = 14_500, NEWER = 22_600, PREVIOUS = 18_500; // keys 16,384, 14,336, 22,528, 18,432
  chain.keyedHash(T, header, 20_601);
  chain.keyedHash(A, header, OLD); // an older key: a cache is built, after the tip's key was used last
  assert.deepEqual(hashed, [1, 1, 2]);
  assert.deepEqual(chain.cached, [toHex(A), toHex(T)]);
  assert.throws(() => chain.keyedHash(B, header, OLDER), error => error.later && /no cache for right now/.test(error.message), 'another older key at once: later, not cheating');
  assert.deepEqual(chain.cached, [toHex(A), toHex(T)], 'nothing was built for it');
  chain.keyedHash(A, header, OLD); // a cached key: always
  t.mock.timers.tick(KEY_BUILD_EVERY * 1000 - 1000);
  assert.throws(() => chain.keyedHash(B, header, OLDER), /no cache/, 'not before 10 s');
  t.mock.timers.tick(1000);
  chain.keyedHash(B, header, OLDER);
  assert.deepEqual(chain.cached, [toHex(B), toHex(T)], 'B took A\'s place, not the tip\'s');
  // A NEWER key (catching up across a key change: those headers already showed their work) is never limited, even at once;
  // nor the key just before the tip's (an honest reorganisation across a key change needs it).
  chain.keyedHash(F, header, NEWER);
  assert.deepEqual(chain.cached, [toHex(F), toHex(T)]);
  const P = key(5);
  chain.keyedHash(P, header, PREVIOUS);
  chain.keyedHash(F, header, NEWER);
  assert.deepEqual(chain.cached, [toHex(F), toHex(T)]);
  // The alarm's check never builds a cache (cachedOnly).
  assert.throws(() => chain.keyedHash(P, header, PREVIOUS, true), error => error.later && !error.cheat);
  chain.keyedHash(T, header, 20_601); // the tip's key is still cached and costs no build
  assert.deepEqual(chain.cached, [toHex(T), toHex(F)]);
});

test('(1.2.4) all onion visitors count as one home; on a node that isn\'t public, local nodes still count apart', () => {
  const add = (peers, n, onion) => peers.connections.add({ ready: true, onion, checked: true, work: 0n, about: { reward: reward(n), version: '1.2.4' }, socket: socket() });
  const open = peersFor({ open: true });
  open.caughtUp = () => true;
  for (const n of [1, 2, 3]) add(open, n, true);
  assert.deepEqual([...open.counted().keys()], [reward(1)], 'through Tor one address counts, the first');
  const local = peersFor();
  local.caughtUp = () => true;
  for (const n of [1, 2, 3]) add(local, n, false);
  assert.equal(local.counted().size, 3, 'trying it on one computer: unchanged');
});

test('(1.2.4) an onion visitor can\'t name an address of its own or a local one, and is never sent local ones', () => {
  const peers = peersFor({ open: true, find: true });
  const visitor = { ready: true, onion: true, level: 3, socket: socket() };
  const nodes = list => Buffer.from(encodeNodes(list)); // as it comes off the wire
  peers.takeNodes(visitor, nodes([{ port: 4300 }, { host: '10.0.0.5', port: 4200 }, { host: '192.168.1.9', port: 4200 }]));
  assert.equal(visitor.claims, undefined);
  assert.deepEqual([...peers.book.keys()], [], 'nothing to dial on this computer or its network');
  peers.takeNodes(visitor, nodes([{ host: '203.0.113.7', port: 4200 }]));
  assert.deepEqual([...peers.book.keys()], ['203.0.113.7:4200'], 'public addresses as from anyone');
  peers.book.set('10.0.0.5:4200', { good: Date.now(), tried: 0, fails: 0 });
  peers.shareNodes(visitor);
  const sent = visitor.socket.writes.find(bytes => bytes[0] === TYPES.nodes);
  assert.deepEqual(decodeNodes(Buffer.from(sent.subarray(5))).map(n => n.host), [], 'the local address isn\'t shared with Tor');
  // A local node on a node that isn't public still gets them, as before.
  const home = peersFor({ find: true }), neighbour = { ready: true, onion: false, level: 3, socket: socket('192.168.1.20') };
  home.book.set('10.0.0.5:4200', { good: Date.now(), tried: 0, fails: 0 });
  home.shareNodes(neighbour);
  assert.deepEqual(decodeNodes(Buffer.from(neighbour.socket.writes.find(bytes => bytes[0] === TYPES.nodes).subarray(5))).map(n => n.host), ['10.0.0.5']);
});

test('(1.2.4) when the 32 onion places are full, a new visitor pushes out one that sent nothing useful', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network, folder: join(root, 'seed'), port, open: true, links: 'off', grace: 300, log: () => {} });
  t.after(async () => { await node.close(); rmSync(root, { recursive: true, force: true }); });
  const hold = () => new Promise(resolve => {
    const s = dialTcp({ host: '127.0.0.1', port });
    s.once('data', chunk => resolve({ s, hello: chunk[0] === 1 }));
    s.on('close', () => resolve({ s, hello: false }));
    s.on('error', () => {});
  });
  const held = [];
  for (let i = 0; i < 32; i++) held.push(await hold());
  t.after(() => held.forEach(({ s }) => s.destroy()));
  assert.ok(held.every(h => h.hello));
  await new Promise(resolve => setTimeout(resolve, 400)); // past `grace`, and none of them said anything
  const newcomer = await hold();
  t.after(() => newcomer.s.destroy());
  assert.equal(newcomer.hello, true, 'the 33rd gets in');
  await until(() => held.some(h => h.s.destroyed || h.s.readyState === 'closed'), 5);
  assert.equal(node.peers.connections.size, 32, 'still 32 onion places');
});

test('(1.2.4) a block of our own chain is never noted as a refused branch', () => {
  const chain = newChain();
  mineMany(chain, 5);
  const said = [];
  chain.onRefused = note => said.push(note);
  chain.noteRefused(chain.best[2], chain.tip.work + 1000n);
  assert.equal(chain.refused.size, 0);
  assert.deepEqual(said, []);
});

test('(1.2.4) with a proxy, a name that only looks like 127.x goes through the proxy', async t => {
  const asked = [];
  const proxy = createServer(s => {
    let step = 0;
    s.on('data', chunk => {
      if (step++ === 0) return s.write(Buffer.from([5, 0]));
      if (chunk[3] === 3) asked.push(chunk.subarray(5, 5 + chunk[4]).toString());
      s.destroy();
    });
    s.on('error', () => {});
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const peers = peersFor({ proxy: { host: '127.0.0.1', port: proxy.address().port }, retry: 60_000 });
  t.after(() => peers.close());
  peers.dial('127.example.com:4200', { once: true });
  await until(() => asked.length === 1, 5);
  assert.deepEqual(asked, ['127.example.com']);
});

test('(1.2.4) control characters from a node never reach the terminal', () => {
  const answer = JSON.stringify({ error: 'bad\u001b]52;c;ZXZpbA==\u0007 news', list: [{ id: '\u009b2Jx' }], n: 5 });
  assert.deepEqual(parseClean(answer), { error: 'bad]52;c;ZXZpbA== news', list: [{ id: '2Jx' }], n: 5 });
});

test('(1.2.4) the wallet\'s height bound starts at the newest checkpoint, and real chains stay under it', () => {
  const at = (y, m, d, h, min) => Date.UTC(y, m, d, h, min) / 1000;
  // 1.2.8: the anchor is the newest mainnet checkpoint, block 25,640, so it is live on a node that carries the checkpoints.
  assert.equal(ANCHORS['nostra-mainnet-1'].height, Math.max(...Object.keys(MAINNET_CHECKPOINTS).map(Number)));
  assert.equal(MAINNET_CHECKPOINTS[ANCHORS['nostra-mainnet-1'].height], ANCHORS['nostra-mainnet-1'].id);
  // From the old anchor (block 5,820, 18 Dec 2026 12:59:13 UTC) to the new one the real chain stayed under the bound's speed.
  const old = { height: 5820, time: 1797598753 }, anchor = ANCHORS['nostra-mainnet-1'];
  assert.ok((anchor.height - old.height) / ((anchor.time - old.time) / 60) < ANCHOR_SPEED, 'mainnet ran slower than the bound');
  const mainnetLike = { name: 'nostra-mainnet-1', startTime: Date.UTC(2026, 11, 14, 14, 38, 5) / 1000, blockSeconds: 60, checkpoints: { 25640: anchor.id } };
  const now = at(2027, 0, 1, 14, 40);
  assert.ok(believableHeight(mainnetLike, now) >= 25_991, 'mainnet was at 25,991 then');
  // A payment's last block counts from no higher than the planned height : above the real chain, so honest payments
  // get their full day, and at most about 6 h plus the chain's lag since the checkpoint above it.
  assert.ok(plannedHeight(mainnetLike, now) > 25_991 && plannedHeight(mainnetLike, now) < 25_991 + 600);
  assert.equal(plannedHeight({ ...mainnetLike, checkpoints: {} }, now), null);
  assert.ok(believableHeight(mainnetLike, now) <= 25_991 + 2 * 1440, 'and the bound is under two days ahead of it');
  assert.ok(highestBelievable(mainnetLike, now) > 25_991 + 3 * 1440, 'the old one was over three days ahead');
  assert.ok(believableHeight(NETWORKS.testnet, now) >= 27_175, 'testnet was at 27,175');
  assert.ok(believableHeight(NETWORKS.testnet, now) < highestBelievable(NETWORKS.testnet, now));
  const other = { ...mainnetLike, checkpoints: { 25640: '00'.repeat(32) } };
  assert.equal(believableHeight(other, now), highestBelievable(other, now), 'another chain with the same name: the old bound');
  // A node without the new checkpoint (only 5,820) has no live anchor: the old bound, never a lower one.
  const before = { ...mainnetLike, checkpoints: { 5820: '8e001ce2fc0b3731846484eb56a4cfaeaa89aa85d713dc1409fb6987130ce292' } };
  assert.equal(believableHeight(before, now), highestBelievable(before, now));
  // A year on, the bound from the checkpoint still grows, but at a quarter of the speed since it, not half since the start.
  const later = now + 365 * 24 * 3600;
  assert.ok(believableHeight(mainnetLike, later) - highestBelievable(mainnetLike, later) < -100_000);
});

test('(1.2.4) when /reorgs doesn\'t answer, the check keeps its place and says so', async () => {
  const get = async path => {
    if (path.endsWith('/status')) return { network: 'n', height: 10, peers: 3, synced: true };
    if (path.endsWith('/reorgs')) throw new Error('500');
    return [{ height: 10, time: 1000 }];
  };
  const result = await check({ url: 'u', seen: 500, now: 2000, get });
  assert.equal(result.seen, 500, 'the chain changes since 500 are looked at next time');
  assert.ok(result.notes.some(note => /didn't answer for its list of chain changes/.test(note)));
  const old = await check({ url: 'u', seen: 500, now: 2000, get: async path => { if (path.endsWith('/reorgs')) throw new Error('404'); return get(path); } });
  assert.equal(old.seen, 2000, 'a version without the list moves on, as before');
});

test('(1.2.4) a restarting node counts as caught up only once a node it was told to dial is here and caught up', () => {
  const peers = peersFor({ peers: ['192.0.2.10:4200'] });
  assert.equal(peers.chain.alone, true, 'a node that just started');
  const stranger = { ready: true, dialled: undefined, work: 0n, socket: socket('203.0.113.9') };
  peers.connections.add(stranger);
  peers.watchAlone();
  assert.equal(peers.chain.alone, true, 'one node that connected to us, with no more work: not enough');
  const book = { ready: true, dialled: '198.51.100.4:4200', once: true, work: 0n, socket: socket('198.51.100.4') };
  peers.connections.add(book);
  peers.watchAlone();
  assert.equal(peers.chain.alone, true, 'nor one from the address book');
  const seed = { ready: true, dialled: '192.0.2.10:4200', once: false, work: 0n, socket: socket('192.0.2.10') };
  peers.connections.add(seed);
  peers.watchAlone();
  assert.equal(peers.chain.alone, false, 'the seed is here and has no more work: caught up');
  // A node told to dial nobody (a seed itself) goes by the nodes it has, as before.
  const lone = peersFor();
  lone.connections.add({ ready: true, dialled: undefined, work: 0n, socket: socket('203.0.113.9') });
  lone.watchAlone();
  assert.equal(lone.chain.alone, false);
});

test('(1.2.4) a whole branch of maxReorg + 2 full blocks fits in memory', () => {
  assert.equal(sideLimit({ maxReorg: 30, maxBlockSize: 4_000_000 }), 128_000_000, 'mainnet: 32 blocks of 4 MB');
  assert.equal(sideLimit(NETWORKS.testnet), MAX_SIDE_BYTES, 'testnet: 64 MB was already enough');
  assert.equal(newChain({ network: { ...network, maxReorg: 30, maxBlockSize: 4_000_000 } }).maxSide, 128_000_000);
});

test('(1.2.4) a node that is behind doesn\'t pass on other nodes\' payments, nor its queue to newcomers', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder: join(root, 'a'), port: await freePort(), log: () => {} });
  t.after(async () => { await node.close(); rmSync(root, { recursive: true, force: true }); });
  mineMany(node.chain, 22);
  const { pay, person } = await import('./helpers.js');
  const shared = [];
  node.peers.sharePayment = payment => shared.push(payment.id);
  node.peers.offerAll = () => shared.push('all that waits');
  node.chain.alone = true; // catching up (from 1.2.4 the gate is `alone`, not `behind()`)
  node.submit(pay(person('miner'), person('ben'), { nonce: 0n }), { from: 'another node' });
  assert.deepEqual(shared, [], 'kept, not passed on');
  assert.equal(node.queue.size, 1);
  const newcomer = { socket: socket('198.51.100.7'), level: 0, work: 0n, ready: false };
  node.peers.connections.add(newcomer);
  node.peers.welcome(newcomer);
  assert.equal(newcomer.socket.writes.filter(bytes => bytes[0] === TYPES.payment).length, 0);
  // After a block, nothing kept is passed on either while catching up (chain.onChange shared them).
  mineMany(node.chain, 1);
  assert.deepEqual(shared, []);
  node.chain.alone = false;
  node.submit(pay(person('miner'), person('ben'), { nonce: 1n }), { from: 'another node' });
  assert.equal(shared.length, 1, 'caught up: passed on as before');
  node.submit(pay(person('miner'), person('ben'), { nonce: 2n })); // the API's own (no `from`): the same rule
  assert.equal(shared.length, 2);
});

test('(1.2.4) each onion visitor has its own strikes', () => {
  const peers = peersFor({ open: true });
  const a = { onion: true, socket: socket() }, b = { onion: true, socket: socket() };
  for (let i = 0; i < 4; i++) peers.strike(a);
  peers.strike(b); // before, the fifth strike of the shared 127.0.0.1 cut off b
  assert.throws(() => peers.strike(a), /bad signatures/);
  const c = { socket: socket('203.0.113.5') }, d = { socket: socket('203.0.113.5') };
  for (let i = 0; i < 4; i++) peers.strike(c);
  assert.throws(() => peers.strike(d), /bad signatures/, 'one home still shares its strikes');
});

test('(1.2.4) a connection that never finished its greeting can be pushed out after 15 s, before idle ones', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000_000 });
  const peers = peersFor({ open: true });
  const silent = { ready: false, opened: Date.now(), useful: Date.now(), socket: socket('203.0.113.1') };
  const idle = { ready: true, opened: Date.now() - 600_000, useful: Date.now() - 120_000, socket: socket('203.0.113.2') };
  assert.equal(peers.leastUseful([silent], false), null, 'not at once');
  t.mock.timers.tick(15_001);
  assert.equal(peers.leastUseful([silent], false), silent);
  assert.equal(peers.leastUseful([idle, silent], false), silent, 'unfinished ones go first');
  assert.equal(peers.leastUseful([idle], false), idle, 'an idle one after `grace`, as before');
});

test('(1.2.4) when a header must wait ("later"), the blocks of the headers checked before it are fetched', async () => {
  const { makeBlock } = await import('./helpers.js');
  const ours = newChain(), theirs = newChain();
  mineMany(ours, 3);
  for (let i = 0; i < 6; i++) theirs.add(makeBlock(theirs, { miner: `0x${'ab'.repeat(32)}` })); // more work, another branch
  const peers = new Peers({ chain: ours, queue: { pick: () => [], all: () => [] }, submit() {}, port: 4200, log: () => {} });
  const real = ours.checkHeader.bind(ours);
  ours.checkHeader = (block, parent, options) => {
    if (block.height === 6) throw Object.assign(new Error('Try again later.'), { later: true }); // e.g. a RandomX cache
    return real(block, parent, options);
  };
  const peer = { socket: socket('203.0.113.4'), ready: true, level: 3, work: theirs.tip.work, sync: { last: null, ids: [], next: 0, asked: [] }, heard: Date.now() };
  peers.connections.add(peer);
  const headers = Buffer.concat(theirs.best.slice(1).map(entry => Buffer.from(entry.header)));
  await peers.takeHeaders(peer, headers);
  assert.ok(peer.sync, 'the sync goes on');
  assert.equal(peer.sync.ids.length, 5, 'headers 1 to 5 were checked');
  assert.ok(peer.socket.writes.some(bytes => bytes[0] === TYPES.getBlock), 'their blocks are asked for, not dropped');
});

test('(1.2.4) a miner thread that loses the RandomX key race stops its old job, and a current one goes on in light mode', async () => {
  const { mineJob } = await import('../miner-thread.js');
  const data = { job: new Int32Array(new SharedArrayBuffer(4)), tries: new BigInt64Array(new SharedArrayBuffer(8)), index: 0 };
  const posted = [];
  const lostRace = { calls: 0 };
  // The real addon's error when another thread built the shared dataset for a newer job's key (nostra_randomx.cpp).
  const addon = ({ newerJobArrives }) => () => ({
    mineSetup() {},
    mineHash() {
      lostRace.calls++;
      if (newerJobArrives) Atomics.add(data.job, 0, 1);
      throw new Error('RandomX: the dataset is for another key');
    },
    hash: () => new Uint8Array(32), // light mode: a hash of zero, so the job finds its block at once
  });
  const key = new Uint8Array(32).fill(7), target = 2n ** 255n;
  // The old job: the newer job took the dataset. Before 1.2.4 this error ended the node.
  assert.doesNotThrow(() => mineJob({ job: 0, header: new Uint8Array(117), target, key, fast: true }, { data, post: m => posted.push(m), rx: addon({ newerJobArrives: true }) }));
  assert.equal(posted.filter(m => m.header).length, 0, 'the old job found nothing and just stopped');
  // The current job hit the same error: it goes on in light mode and finds its block.
  posted.length = 0;
  const job = Atomics.load(data.job, 0);
  mineJob({ job, header: new Uint8Array(117), target, key, fast: true }, { data, post: m => posted.push(m), rx: addon({ newerJobArrives: false }) });
  assert.deepEqual(posted.filter(m => m.mode).map(m => m.mode), ['RandomX, fast', 'RandomX, light']);
  assert.equal(posted.filter(m => m.header).length, 1);
  // A job that is already old when it starts doesn't build the dataset at all.
  let built = 0;
  mineJob({ job: job - 1, header: new Uint8Array(117), target, key, fast: true }, { data, post: () => {}, rx: () => ({ mineSetup: () => { built++; } }) });
  assert.equal(built, 0);
});

test('(1.2.4) the faucet pays its own network\'s fee, so its payments go in on a mainnet-like network too', async () => {
  const { Faucet } = await import('../faucet.js');
  const { Queue } = await import('../queue.js');
  const { mainnetLike, REWARD_WAIT } = await import('../rules.js');
  const { person } = await import('./helpers.js');
  const easy = mainnetLike('Mainnet rules, for the tests', 'nostra-mainnet-test', NETWORKS.instant.startTime, { startWork: 1n });
  const chain = newChain({ network: easy }), queue = new Queue(chain), tap = person('tap');
  chain.onChange = ({ returned }) => queue.refresh(returned);
  const faucet = new Faucet({ chain, queue, submit: bytes => queue.add(bytes), keys: tap.keys, now: () => 0 });
  mineMany(chain, 3, { miner: tap.address });
  mineMany(chain, REWARD_WAIT);
  const { id } = await faucet.give(person('ana').address, '1.1.1.1'); // before 1.2.4: "The fee is too low" (the testnet's fee)
  assert.ok(queue.payments.has(id));
});

test('(1.2.4) a key change against a long history of keys that share most bytes is quick', async () => {
  const { keyRules } = await import('../chain.js');
  const lattice = new Uint8Array(1952).fill(9);
  const hashKey = i => { const k = new Uint8Array(32); new DataView(k.buffer).setUint32(28, i); return k; };
  const account = { keys: Array.from({ length: 4000 }, (_, i) => ({ lattice, hash: hashKey(i) })) };
  const change = i => ({ kind: 'keyChange', generation: 3999, newLatticeKey: lattice, newHashKey: hashKey(i) });
  keyRules(change(4000), account, reason => new Error(reason)); // the fingerprints are made once
  const start = performance.now();
  for (let i = 0; i < 50; i++) keyRules(change(5000 + i), account, reason => new Error(reason));
  const ms = performance.now() - start;
  assert.ok(ms < 500, `50 key changes took ${Math.round(ms)} ms`); // byte by byte it was ~125 ms each
  assert.throws(() => keyRules(change(17), account, reason => new Error(reason)), /used these keys before/, 'the rule is the same');
});

test('(1.2.4) a header of a block found broken, or built on one, is cheating', async () => {
  const { makeBlock } = await import('./helpers.js');
  const ours = newChain(), theirs = newChain();
  mineMany(ours, 3);
  for (let i = 0; i < 4; i++) theirs.add(makeBlock(theirs, { miner: `0x${'cd'.repeat(32)}` }));
  ours.broken.add(theirs.best[2].id);
  const peers = new Peers({ chain: ours, queue: { pick: () => [], all: () => [] }, submit() {}, port: 4200, log: () => {} });
  const peer = { socket: socket('203.0.113.4'), ready: true, level: 3, work: theirs.tip.work, sync: { last: null, ids: [], next: 0, asked: [] }, heard: Date.now() };
  await assert.rejects(peers.takeHeaders(peer, Buffer.concat(theirs.best.slice(1).map(entry => Buffer.from(entry.header)))), error => error.cheat && /breaks the rules/.test(error.message));
});

test('(1.2.4) a payment signed with keys its account changed in the last 10 blocks is refused without a strike', async () => {
  const { Queue, STALE_BLOCKS } = await import('../queue.js');
  const { changeKeys, mine, payShort, person } = await import('./helpers.js');
  const chain = newChain(), queue = new Queue(chain), ana = person('ana-stale'), next = person('ana-next'), ben = person('ben');
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mineMany(chain, 3, { miner: ana.address });
  const { REWARD_WAIT } = await import('../rules.js');
  mineMany(chain, REWARD_WAIT);
  const { pay } = await import('./helpers.js');
  mine(chain, { payments: [pay(ana, ben, { nonce: 0n })] }); // the chain keeps ana's keys
  mine(chain, { payments: [changeKeys(ana, next, { nonce: 1n })] }); // and now she changed them
  const stale = payShort(ana, ben, { nonce: 2n }); // signed with the keys she had: what a node that missed the change accepts
  assert.throws(() => queue.add(stale), error => /changed a few blocks ago/.test(error.message) && !error.badSignature && !error.cheat);
  mineMany(chain, STALE_BLOCKS);
  assert.throws(() => queue.add(payShort(ana, ben, { nonce: 2n, amount: 101n })), error => error.badSignature, 'later it is a bad signature again');
  assert.doesNotThrow(() => queue.add(payShort(ana, ben, { nonce: 2n, keys: next.keys })), 'her new keys work');
});

test('(1.2.4) strikes count for an hour', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 50_000_000 });
  const peers = peersFor();
  const c = { socket: socket('203.0.113.5') };
  for (let i = 0; i < 4; i++) peers.strike(c);
  t.mock.timers.tick(60 * 60_000 + 1);
  assert.doesNotThrow(() => peers.strike(c), 'the four before are gone');
});

test('(1.2.4) a newcomer over the onion rate pushes nobody out', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network, folder: join(root, 'seed'), port, open: true, links: 'off', grace: 300, onionNewPerMinute: 32, log: () => {} });
  t.after(async () => { await node.close(); rmSync(root, { recursive: true, force: true }); });
  const hold = () => new Promise(resolve => {
    const s = dialTcp({ host: '127.0.0.1', port });
    s.once('data', chunk => resolve({ s, hello: chunk[0] === 1 }));
    s.on('close', () => resolve({ s, hello: false }));
    s.on('error', () => {});
  });
  const held = [];
  for (let i = 0; i < 32; i++) held.push(await hold());
  t.after(() => held.forEach(({ s }) => s.destroy()));
  await new Promise(resolve => setTimeout(resolve, 400));
  const late = await hold(); // the 33rd this minute: refused before anyone is pushed out
  t.after(() => late.s.destroy());
  assert.equal(late.hello, false);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(held.filter(h => !h.s.destroyed && h.s.readyState === 'open').length, 32, 'all 32 still there');
});

test('(1.2.4) a full rate table drops names that ran out before it refuses anyone', async t => {
  const { Limits } = await import('../limits.js');
  let now = 1_000;
  const limits = new Limits(() => now, 2);
  assert.ok(limits.take('a', 5, 10));
  assert.ok(limits.take('b', 5, 10));
  assert.equal(limits.take('c', 5, 10), null, 'full, and both still count');
  now += 11; // a and b ran out (well before CLEAN_EVERY)
  assert.ok(limits.take('c', 5, 10), 'room again');
});

test('(1.2.4) a job that went stale while the dataset was set up stops before hashing', async () => {
  const { mineJob } = await import('../miner-thread.js');
  const data = { job: new Int32Array(new SharedArrayBuffer(4)), tries: new BigInt64Array(new SharedArrayBuffer(8)), index: 0 };
  let hashed = 0;
  mineJob({ job: 0, header: new Uint8Array(117), target: 2n ** 255n, key: new Uint8Array(32), fast: true }, { data, post: () => {}, rx: () => ({
    mineSetup() { Atomics.add(data.job, 0, 1); }, // a newer job came while this one waited
    mineHash() { hashed++; return new Uint8Array(32); },
    hash() { hashed++; return new Uint8Array(32); },
  }) });
  assert.equal(hashed, 0);
});

test('(1.2.4) payments that waited while the node caught up go out once it has', () => {
  const waiting = [{ id: 'p1', bytes: new Uint8Array(10).fill(1) }];
  const peers = peersFor({ queue: { all: () => waiting, get: () => true, room: 1e6 } }); // 1.2.7: all that waits, not one block of it
  const shared = [];
  peers.send = (peer, type, bytes) => { if (type === TYPES.payment) shared.push(waiting.find(payment => payment.bytes === bytes).id); };
  peers.connections.add({ ready: true, dialled: undefined, work: 0n, socket: socket('203.0.113.9') });
  assert.equal(peers.chain.alone, true);
  peers.watchAlone();
  assert.equal(peers.chain.alone, false);
  assert.deepEqual(shared, ['p1']);
});

test('(1.2.4) RandomX results must be 32 bytes, and a miner checks the test vector at start', async () => {
  const { randomxProblem, sized } = await import('../randomx.js');
  assert.throws(() => sized(new Uint8Array(0)), /0 bytes instead of 32/, 'an empty result would read as 0 and pass any target');
  assert.throws(() => sized(new Uint8Array(31)), /31 bytes/);
  assert.equal(sized(new Uint8Array(32)).length, 32);
  assert.equal(randomxProblem(), null);
  assert.equal(randomxProblem({ hash: true }), null, 'this system gives RandomX\'s own test vector');
});

test('(1.2.4) a bad signature counts against a node only when it claims our tip\'s work', async () => {
  const { Refused } = await import('../refused.js');
  const peers = peersFor();
  mineMany(peers.chain, 3);
  peers.submit = () => { throw Object.assign(new Refused('This payment doesn\'t have two valid signatures.'), { badSignature: true }); };
  const tip = peers.chain.tip.work;
  // From a node behind us: counted per home across its connections, for an hour; past 20 the node is let go, and its home's new
  // connections are refused for a while, with no ban.
  const first = { socket: socket('203.0.113.1'), ready: true, work: tip - 1n, tokens: 1000, filled: Date.now() };
  for (let i = 0; i < 12; i++) await peers.handle(first, TYPES.payment, new Uint8Array(10));
  const again = { socket: socket('203.0.113.1'), ready: true, work: 0n, tokens: 1000, filled: Date.now() }; // the same home, reconnected, claiming another work
  for (let i = 0; i < 8; i++) await peers.handle(again, TYPES.payment, new Uint8Array(10));
  assert.equal(peers.strikes.size, 0, 'no strike from another tip');
  await assert.rejects(peers.handle(again, TYPES.payment, new Uint8Array(10)), /Too many payments whose signatures fail here/, 'the 21st from that home: let go');
  assert.equal(again.harmless, true, 'not banned');
  assert.equal(peers.banned('203.0.113.1'), false);
  assert.ok([...peers.cooling.values()][0] > Date.now(), 'its new connections wait a while');
  const same = { socket: socket('203.0.113.2'), ready: true, work: tip, tokens: 1000, filled: Date.now() };
  await peers.handle(same, TYPES.payment, new Uint8Array(10));
  assert.equal(peers.strikes.size, 0);
  assert.equal([...peers.unstruckTimes.values()].at(-1).length, 1, 'at our own work: counted, no strike (1.2.5: it can be another block at the same height)');
  const tor = { ...same, socket: socket('127.0.0.1'), onion: true };
  for (let i = 0; i < 4; i++) await peers.handle(tor, TYPES.payment, new Uint8Array(10));
  await assert.rejects(peers.handle(tor, TYPES.payment, new Uint8Array(10)), /bad signatures/, 'a Tor visitor keeps the lower limit');
});

test('(1.2.4) payments from nodes on another tip share one budget of checks: 20 a second', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 70_000_000 });
  const peers = peersFor();
  let checked = 0;
  peers.submit = (bytes, from, { beforeCheck } = {}) => { beforeCheck?.(); checked++; }; // charged right before a check, like the queue does
  const other = { socket: socket('203.0.113.7'), ready: true, work: peers.chain.tip.work + 1n, tokens: 1000, filled: Date.now() };
  for (let i = 0; i < 30; i++) await peers.handle(other, TYPES.payment, new Uint8Array(10));
  assert.equal(checked, 20, 'the rest dropped unchecked');
  t.mock.timers.tick(1000);
  await peers.handle(other, TYPES.payment, new Uint8Array(10));
  assert.equal(checked, 21, 'a second later: room again');
  const atTip = { socket: socket('203.0.113.8'), ready: true, work: peers.chain.tip.work, tokens: 1000, filled: Date.now() };
  for (let i = 0; i < 30; i++) await peers.handle(atTip, TYPES.payment, new Uint8Array(10));
  assert.equal(checked, 51, 'nodes at our tip are not in it (their bad signatures are struck)');
});

test('(1.2.4) a payment refused before a key change this node lacked goes in once it has it; a stale one costs no second check', async () => {
  const { Queue } = await import('../queue.js');
  const { changeKeys, mine, pay, payShort, person } = await import('./helpers.js');
  const { REWARD_WAIT } = await import('../rules.js');
  const chain = newChain(), queue = new Queue(chain), ana = person('ana-np01'), next = person('ana-np01-next'), ben = person('ben');
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mineMany(chain, 3, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  mine(chain, { payments: [pay(ana, ben, { nonce: 0n })] });
  const change = changeKeys(ana, next, { nonce: 1n });
  const newKeys = payShort(ana, ben, { nonce: 2n, keys: next.keys }); // what a node that has the key change passes on
  // This node hasn't got the key change yet (in the queue, not in a block): the new-key payment fails here.
  assert.throws(() => queue.add(newKeys), error => error.badSignature || /key change waiting|counter/.test(error.message));
  mine(chain, { payments: [change] });
  assert.doesNotThrow(() => queue.add(newKeys), 'once it has the key change, the same bytes go in');
  // An old-key payment of the last few blocks: refused as stale; the same bytes again cost no signature check.
  const old = payShort(ana, ben, { nonce: 3n, amount: 7n });
  assert.throws(() => queue.add(old), error => error.stale && !error.badSignature);
  const checks = queue.checks;
  assert.throws(() => queue.add(old), error => error.stale);
  assert.equal(queue.checks, checks, 'no second check');
});

test('(1.2.4) before hello a connection may send only a hello; big messages only once it is ready', () => {
  const peers = peersFor();
  const fresh = { ready: false };
  assert.equal(peers.limitFor(fresh, TYPES.hello), 72);
  assert.equal(peers.limitFor(fresh, TYPES.block), 64, 'no 4 MB set aside for a connection that said nothing yet (64 bytes, so it is refused with the reason)');
  const linking = { ready: false, tail: Buffer.alloc(8), linking: {} };
  assert.ok(peers.limitFor(linking, TYPES.linkOffer) > 0);
  assert.equal(peers.limitFor(linking, TYPES.block), 64);
  const proving = { ready: false, tail: Buffer.alloc(8), link: {} };
  assert.ok(peers.limitFor(proving, TYPES.sealed) < 6000);
  assert.equal(peers.limitFor({ ready: true }, TYPES.block), peers.limits[TYPES.block]);
});

test('(1.2.4) the node reports the most key changes of one account, and the alarm speaks above 50', async () => {
  const { changeKeys, mine, pay, person } = await import('./helpers.js');
  const { REWARD_WAIT } = await import('../rules.js');
  const chain = newChain(), ana = person('ana-cs1'), ben = person('ben');
  mineMany(chain, 3, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  mine(chain, { payments: [pay(ana, ben, { nonce: 0n })] });
  assert.equal(chain.mostKeyChanges, 0);
  mine(chain, { payments: [changeKeys(ana, person('ana-cs1-next'), { nonce: 1n })] });
  assert.equal(chain.mostKeyChanges, 1);
  const status = most => async path => (path.endsWith('/status') ? { network: 'n', height: 10, peers: 3, synced: true, mostKeyChanges: most } : path.endsWith('/reorgs') ? { tip: { height: 10 }, now: 100, since: 0, reorgs: [], refused: [], limit: 30 } : []);
  assert.ok((await check({ url: 'u', now: 100, get: status(51) })).details.some(d => d.kind === 'keys'));
  assert.ok(!(await check({ url: 'u', now: 100, get: status(50) })).details.some(d => d.kind === 'keys'));
  assert.ok(!(await check({ url: 'u', now: 100, get: status(undefined) })).details.some(d => d.kind === 'keys'), 'older nodes say nothing');
});

test('(1.2.4) a home that is cooling off gets no new connection for a while (no ban)', async t => {
  const { home } = await import('../limits.js');
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network, folder: join(root, 'n'), port, links: 'off', log: () => {} });
  t.after(async () => { await node.close(); rmSync(root, { recursive: true, force: true }); });
  const hello = () => new Promise(resolve => {
    const s = dialTcp({ host: '127.0.0.1', port });
    s.once('data', chunk => { resolve(chunk[0] === 1); s.destroy(); });
    s.on('close', () => resolve(false));
    s.on('error', () => {});
  });
  assert.equal(await hello(), true);
  node.peers.cooling.set(home('127.0.0.1'), Date.now() + 60_000);
  assert.equal(await hello(), false, 'refused while it cools off');
  assert.equal(node.peers.banned('127.0.0.1'), false);
  node.peers.cooling.set(home('127.0.0.1'), Date.now() - 1);
  assert.equal(await hello(), true, 'and welcome again afterwards');
});

test('(1.2.4) the relay hold comes from headers this node checked, not from claims', () => {
  const peers = peersFor();
  peers.chain.alone = false;
  const tip = peers.chain.tip;
  const ahead = { ...tip, work: tip.work + 1000n, height: tip.height + 50 };
  const claimOnly = { ready: true, work: tip.work + 10n ** 30n, socket: socket('203.0.113.3') }; // claims, shows nothing
  peers.connections.add(claimOnly);
  assert.equal(peers.holding, false, 'a claim alone does not hold the relay');
  const far = { ready: true, far: true, sync: { last: ahead }, socket: socket('203.0.113.4') };
  peers.connections.add(far);
  assert.equal(peers.holding, false, 'nor headers of a branch refused as too far back');
  const shown = { ready: true, sync: { last: ahead }, socket: socket('203.0.113.5') };
  peers.connections.add(shown);
  assert.equal(peers.holding, true, 'checked headers with more work: the relay waits');
});

test('(1.2.4) old-key payments count per home like the rest: past 20 in an hour the node is let go', async () => {
  const { Refused } = await import('../refused.js');
  const peers = peersFor();
  peers.submit = () => { throw Object.assign(new Refused('This payment was signed with keys its account changed a few blocks ago.'), { stale: true }); };
  const peer = { socket: socket('203.0.113.9'), ready: true, work: peers.chain.tip.work, tokens: 1000, filled: Date.now() };
  for (let i = 0; i < 20; i++) await peers.handle(peer, TYPES.payment, new Uint8Array(10));
  await assert.rejects(peers.handle(peer, TYPES.payment, new Uint8Array(10)), /keys their accounts changed/);
  assert.equal(peers.strikes.size, 0, 'never a strike');
});

test('(1.2.4) a node that answers "I don\'t have it" to a block it showed is not banned; the download ends and starts again', async () => {
  const ours = newChain(), theirs = newChain();
  mineMany(theirs, 5);
  const peers = new Peers({ chain: ours, queue: { pick: () => [], all: () => [] }, submit() {}, port: 4200, log: () => {} });
  const headers = Buffer.concat(theirs.best.slice(1).map(entry => Buffer.from(entry.header)));
  const body = height => Buffer.from(theirs.blockBytes(theirs.best[height])), none = Buffer.alloc(0);
  const asks = peer => peer.socket.writes.filter(bytes => bytes[0] === TYPES.getHeaders).length;
  const peer = { socket: socket('203.0.113.6'), ready: true, level: 3, work: theirs.tip.work, sync: null, heard: Date.now() };
  peers.connections.add(peer);
  peers.sync(peer);
  assert.equal(asks(peer), 1);
  await peers.takeHeaders(peer, headers);
  assert.equal(peer.sync.asked.length, 5);
  await peers.handle(peer, TYPES.block, body(1));
  await peers.handle(peer, TYPES.block, none); // block 2: "I don't have it"
  for (const height of [3, 4]) await peers.handle(peer, TYPES.block, body(height)); // on their way already
  assert.ok(peer.sync, 'the answers still on their way are waited for');
  await peers.handle(peer, TYPES.block, none);
  assert.equal(peer.sync, null, 'then the download is over');
  assert.equal(peer.asked, 0, 'and nothing is waited for');
  assert.equal(ours.tip.height, 1, 'what came before the missing block is kept');
  assert.equal(peers.banned('203.0.113.6'), false);
  assert.equal(peers.strikes.size, 0);
  assert.equal([...peers.unstruckTimes.values()][0].length, 1, 'one download counts once');
  assert.equal(asks(peer), 1, 'it is not asked again at once');
  // Its next announcement: a new download, and this time it has every block.
  await peers.handle(peer, TYPES.tip, Buffer.from(theirs.tip.work.toString(16).padStart(64, '0'), 'hex'));
  assert.equal(asks(peer), 2);
  await peers.takeHeaders(peer, headers);
  for (let height = 2; height <= 5; height++) await peers.handle(peer, TYPES.block, body(height));
  assert.equal(ours.tip.id, theirs.tip.id, 'and it catches up');
});

test('(1.2.4) a missing block: news that came meanwhile starts the next download at once; again and again, the node is let go; a wrong block is still cheating', async () => {
  const ours = newChain(), theirs = newChain();
  mineMany(theirs, 2);
  const peers = new Peers({ chain: ours, queue: { pick: () => [], all: () => [] }, submit() {}, port: 4200, log: () => {} });
  const headers = Buffer.concat(theirs.best.slice(1).map(entry => Buffer.from(entry.header))), none = Buffer.alloc(0);
  const peer = { socket: socket('203.0.113.8'), ready: true, level: 3, work: theirs.tip.work, sync: null, heard: Date.now() };
  peers.connections.add(peer);
  const round = async () => {
    await peers.takeHeaders(peer, headers);
    peer.work++; // an announcement during the download
    await peers.handle(peer, TYPES.block, none);
    await peers.handle(peer, TYPES.block, none);
  };
  peers.sync(peer);
  for (let i = 0; i < 20; i++) {
    await round();
    assert.ok(peer.sync, 'a new download began');
  }
  await assert.rejects(round(), /Too many blocks it showed and then didn't have/);
  assert.equal(peer.harmless, true, 'let go, not banned');
  assert.equal(peers.banned('203.0.113.8'), false);
  const other = { socket: socket('203.0.113.9'), ready: true, level: 3, work: theirs.tip.work, sync: null, heard: Date.now() };
  peers.sync(other);
  await peers.takeHeaders(other, headers);
  await assert.rejects(peers.handle(other, TYPES.block, Buffer.from(theirs.blockBytes(theirs.best[2]))), /a block we didn't ask for/);
  const unasked = { socket: socket('203.0.113.10'), ready: true, level: 3, work: 0n, sync: null, heard: Date.now() };
  await assert.rejects(peers.handle(unasked, TYPES.block, none), /a block we didn't ask for/, 'an empty block nobody asked for too');
});

test('(1.2.4) junk that costs no signature check doesn\'t use up the budget for nodes on another tip', async () => {
  const { pay, person } = await import('./helpers.js');
  const { Queue } = await import('../queue.js');
  const chain = newChain(), ana = person('ana-s3'), ben = person('ben-s3'), cleo = person('cleo-s3');
  for (const who of [ana, ben]) mineMany(chain, 3, { miner: who.address });
  mineMany(chain, 25);
  const queue = new Queue(chain);
  const peers = new Peers({ chain, queue, submit: (bytes, from, options) => queue.add(bytes, options), port: 4200, log: () => {} });
  const from = host => ({ socket: socket(host), ready: true, work: chain.tip.work + 1n, tokens: 1000, filled: Date.now() });
  // Signed first: signing takes a while, and the budget would fill again meanwhile.
  const known = pay(ana, cleo, { nonce: 0n }), honest = pay(ben, cleo, { nonce: 0n }), late = pay(ben, cleo, { nonce: 1n });
  queue.add(known);
  const before = queue.checks, junk = from('203.0.113.21');
  for (let i = 0; i < 60; i++) await peers.handle(junk, TYPES.payment, known); // "already sent": free to refuse
  assert.equal(queue.checks, before, 'no signature was checked for them');
  await peers.handle(from('203.0.113.22'), TYPES.payment, honest);
  assert.equal(queue.checks, before + 1, 'an honest payment from a node on another tip is still looked at');
  assert.equal(queue.payments.size, 2);
  // Past the budget nothing is checked, and nothing is remembered as refused: the same payment goes in later.
  peers.otherTip.tokens = 0; peers.otherTip.filled = Date.now() + 60_000;
  await peers.handle(from('203.0.113.23'), TYPES.payment, late);
  assert.equal(queue.checks, before + 1, 'dropped unchecked');
  queue.add(late);
  assert.equal(queue.payments.size, 3);
});

// A queue's answers without real signatures: `kind` says how each payment fails. `checks` counts what reached a signature check.
function failing(peers, kind) {
  const count = { checks: 0 };
  peers.submit = (bytes, from, { beforeCheck } = {}) => {
    beforeCheck?.();
    count.checks++;
    throw Object.assign(new peers.Refused('no'), kind);
  };
  return count;
}

test('(1.2.4) an honest node on another tip is never let go for payments that fail here', async () => {
  const { Refused } = await import('../refused.js');
  // Ahead: it has a block with key changes we don't have yet, and passes on payments with the new keys. Behind: it lacks the block
  // we have, and passes on payments with the old keys. 100 of each, whoever sent them to it.
  for (const [work, kind] of [[1n, { badSignature: true }], [-1n, { stale: true }], [1n, { stale: true }]]) {
    const peers = Object.assign(peersFor(), { Refused });
    mineMany(peers.chain, 3);
    failing(peers, kind);
    const tip = peers.chain.tip.work, honest = { socket: socket('203.0.113.31'), ready: true, work: tip + work, tokens: 1000, filled: Date.now() };
    for (let i = 0; i < 100; i++) {
      peers.otherTip.tokens = 20; // the shared budget is not what stops it here
      await peers.handle(honest, TYPES.payment, new Uint8Array(10));
    }
    assert.equal(honest.socket.gone ?? false, false);
    assert.equal(peers.cooling.size + peers.strikes.size + peers.unstruckTimes.size, 0, 'no strike, no count, no wait');
    // At our tip again (it got the block), its payments are looked at at once.
    honest.work = tip;
    let looked = 0;
    peers.submit = () => { looked++; };
    await peers.handle(honest, TYPES.payment, new Uint8Array(10));
    assert.equal(looked, 1);
  }
});

test('(1.2.4) a flooding node gains nothing by claiming another tip: 20 failed checks in 10 minutes for its home, and the others keep theirs', async t => {
  const { Refused } = await import('../refused.js');
  const peers = Object.assign(peersFor(), { Refused }), count = failing(peers, { badSignature: true });
  mineMany(peers.chain, 3);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const tip = peers.chain.tip.work, from = (host, work) => ({ socket: socket(host), ready: true, work, tokens: 100_000, filled: Date.now() });
  // Ahead, further ahead, over many connections, for 9 minutes, 20 a second.
  let flood = from('203.0.113.41', tip + 1n);
  for (let second = 0; second < 540; second++) {
    if (second % 30 === 0) flood = from('203.0.113.41', tip + BigInt(second + 1));
    for (let i = 0; i < 20; i++) await peers.handle(flood, TYPES.payment, new Uint8Array(10));
    t.mock.timers.tick(1000);
  }
  assert.equal(count.checks, 20, 'of 10,800 payments, 20 were checked');
  // An honest node on another tip still gets its payments checked: the flood used none of the shared budget.
  let looked = 0;
  peers.submit = (bytes, peer, { beforeCheck } = {}) => { beforeCheck?.(); looked++; };
  const honest = from('203.0.113.42', tip + 1n);
  for (let i = 0; i < 10; i++) await peers.handle(honest, TYPES.payment, new Uint8Array(10));
  assert.equal(looked, 10);
  // Changing its claim doesn't help: behind us and at our tip it is counted and let go.
  const again = failing(peers, { badSignature: true });
  await peers.handle(from('203.0.113.41', tip - 1n), TYPES.payment, new Uint8Array(10));
  assert.equal(again.checks, 0, 'behind: the same allowance, used up');
  const same = from('203.0.113.41', tip);
  await assert.rejects(async () => { for (let i = 0; i < 30; i++) await peers.handle(same, TYPES.payment, new Uint8Array(10)); }, /bad signatures/);
  assert.ok([...peers.cooling.values()].some(until => until > Date.now()), 'let go, and its address waits');
  // Through Tor all visitors share one allowance.
  t.mock.timers.tick(2000);
  const tor = failing(peers, { badSignature: true });
  for (let i = 0; i < 60; i++) await peers.handle({ ...from('127.0.0.1', tip + 1n), onion: true }, TYPES.payment, new Uint8Array(10));
  assert.equal(tor.checks, 20);
  // Payments that are refused for free, or are good, use none of it.
  t.mock.timers.tick(11 * 60_000);
  const good = from('203.0.113.43', tip + 1n);
  looked = 0;
  peers.submit = (bytes, peer, { beforeCheck } = {}) => { if (looked % 2) throw new Refused('already sent'); beforeCheck?.(); };
  for (; looked < 100; looked++) { peers.otherTip.tokens = 20; await peers.handle(good, TYPES.payment, new Uint8Array(10)); }
  assert.equal(peers.failedAt(good).times.length, 0);
});

test('(1.2.4) a reserved node gets in while its home cools off', async t => {
  const { home } = await import('../limits.js');
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network, folder: join(root, 'n'), port, links: 'off', reserve: ['127.0.0.1'], log: () => {} });
  t.after(async () => { await node.close(); rmSync(root, { recursive: true, force: true }); });
  node.peers.cooling.set(home('127.0.0.1'), Date.now() + 60_000);
  const greeted = await new Promise(resolve => {
    const s = dialTcp({ host: '127.0.0.1', port });
    s.once('data', chunk => { resolve(chunk[0] === 1); s.destroy(); });
    s.on('close', () => resolve(false));
    s.on('error', () => {});
  });
  assert.equal(greeted, true);
});

test('(1.2.5) two blocks at one height: an honest node on the other one is not banned', async () => {
  const { changeKeys, makeBlock, payShort, pay, person } = await import('./helpers.js');
  const { Queue } = await import('../queue.js');
  const ours = newChain(), theirs = newChain(), ana = person('ana-f1'), next = person('ana-f1-next'), ben = person('ben-f1');
  const both = options => { const block = makeBlock(ours, options); ours.add(block); theirs.add(block); };
  for (let i = 0; i < 4; i++) both({ miner: ana.address });
  for (let i = 0; i < 24; i++) both({});
  both({ payments: [pay(ana, ben, { nonce: 0n })] });
  ours.add(makeBlock(ours, {}));
  theirs.add(makeBlock(theirs, { payments: [changeKeys(ana, next, { nonce: 1n })] })); // only their block has the key change
  assert.equal(ours.tip.work, theirs.tip.work);
  assert.notEqual(ours.tip.id, theirs.tip.id);
  const queue = new Queue(ours), peers = new Peers({ chain: ours, queue, submit: (bytes, from, o) => queue.add(bytes, o), port: 4200, log: () => {} });
  const honest = { socket: socket('203.0.113.51'), ready: true, work: theirs.tip.work, tokens: 1000, filled: Date.now() };
  for (let i = 0; i < 8; i++) await peers.handle(honest, TYPES.payment, payShort({ ...ana, keys: next.keys }, ben, { nonce: 1n, amount: 100n + BigInt(i) }));
  assert.ok(queue.checks >= 8, 'their signatures were checked, and failed here');
  assert.equal(peers.strikes.size, 0, '8 payments with the new keys: before, banned at the 5th');
  assert.equal(peers.banned('203.0.113.51'), false);
});

test('(1.2.5) the first failed check counts also when there is no budget for the second', async () => {
  const { Refused } = await import('../refused.js');
  const peers = peersFor();
  mineMany(peers.chain, 3);
  let checks = 0;
  peers.submit = (bytes, from, { beforeCheck } = {}) => { beforeCheck?.(); checks++; peers.otherTip.tokens = 0; peers.otherTip.filled = Date.now() + 60_000; beforeCheck?.(); checks++; throw Object.assign(new Refused('no'), { badSignature: true }); };
  const flood = { socket: socket('203.0.113.61'), ready: true, work: peers.chain.tip.work + 1n, tokens: 1000, filled: Date.now() };
  for (let i = 0; i < 60; i++) { peers.otherTip.tokens = 1; peers.otherTip.filled = Date.now(); await peers.handle(flood, TYPES.payment, new Uint8Array(10)); }
  assert.equal(checks, 20, 'then nothing more is checked for this home');
  assert.equal(peers.failedAt(flood).times.length, 20, 'one payment counts once');
});

test('(1.2.5) keys an account had two changes ago, in the last blocks, are known too', async () => {
  const { changeKeys, mine, pay, payShort, person } = await import('./helpers.js');
  const { Queue } = await import('../queue.js');
  const chain = newChain(), ana = person('ana-k'), ben = person('ben-k'), [k1, k2, k3, k4] = ['k1', 'k2', 'k3', 'k4'].map(n => person(`ana-${n}`));
  mineMany(chain, 6, { miner: ana.address });
  mineMany(chain, 24);
  mine(chain, { payments: [pay(ana, ben, { nonce: 0n })] });
  mine(chain, { payments: [changeKeys(ana, k1, { nonce: 1n }), changeKeys(ana, k2, { nonce: 2n, keys: k1.keys, generation: 1 })] });
  const queue = new Queue(chain), old = keys => payShort({ ...ana, keys }, ben, { nonce: 3n });
  for (const keys of [ana.keys, k1.keys]) assert.throws(() => queue.add(old(keys)), error => error.stale === true && !error.badSignature);
  assert.throws(() => queue.add(old(person('nobody').keys)), error => error.badSignature === true);
  // At most three older keys are tried, whatever an account does.
  mine(chain, { payments: [changeKeys(ana, k3, { nonce: 3n, keys: k2.keys, generation: 2 }), changeKeys(ana, k4, { nonce: 4n, keys: k3.keys, generation: 3 })] });
  const before = queue.checks;
  assert.throws(() => queue.add(payShort({ ...ana, keys: person('nobody').keys }, ben, { nonce: 5n })), error => error.badSignature === true);
  assert.equal(queue.checks - before, 4);
});
