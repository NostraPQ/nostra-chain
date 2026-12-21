// What a hostile miner or peer could do on day one with little
// hash power. H1: blocks filled to 1 MB by default. M1: headers of a branch that splits too far back cost nothing
// to refuse, and a node that keeps showing one is struck. M2: blocks of losing branches have a memory limit, and
// bodies are only fetched for a branch whose headers already have more work than ours.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HEADER_SIZE } from '../block.js';
import { concat, fromNumber } from '../bytes.js';
import { Chain, MAX_SIDE_BYTES } from '../chain.js';
import { MAX_PAYMENT_SIZE } from '../payment.js';
import { MAX_PLANNED, Peers, TYPES } from '../peers.js';
import { DEFAULT_FILL, Queue } from '../queue.js';
import { mainnetLike, minFee, NETWORKS, REWARD_WAIT } from '../rules.js';
import { makeBlock, memoryStore, mine, mineMany, newChain, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');
const easy = mainnetLike('Mainnet rules, for the tests', 'nostra-mainnet-test', NETWORKS.instant.startTime, { startWork: 1n });

// --- H1: how much of a block a miner fills -------------------------------------------------------

test('a miner fills 1 MB by default, also where the rule allows 4 MB', () => {
  assert.equal(DEFAULT_FILL, 1_000_000);
  assert.equal(new Queue(newChain({ network: easy })).room, 1_000_000 - HEADER_SIZE);
  assert.equal(new Queue(newChain()).room, 1_000_000 - HEADER_SIZE); // the testnet's own limit is 1 MB anyway
});

test('a miner can choose to fill more, up to the network\'s limit and never past it', () => {
  assert.equal(new Queue(newChain({ network: easy }), { fill: 4_000_000 }).room, 4_000_000 - HEADER_SIZE);
  assert.equal(new Queue(newChain({ network: easy }), { fill: 2_500_000 }).room, 2_500_000 - HEADER_SIZE);
  assert.equal(new Queue(newChain({ network: easy }), { fill: 9_000_000 }).room, 4_000_000 - HEADER_SIZE);
  assert.equal(new Queue(newChain(), { fill: 4_000_000 }).room, 1_000_000 - HEADER_SIZE);
  assert.throws(() => new Queue(newChain({ network: easy }), { fill: HEADER_SIZE + MAX_PAYMENT_SIZE - 1 }), /at least/);
  assert.throws(() => new Queue(newChain({ network: easy }), { fill: 1.5e6 + 0.5 }), /at least/);
});

test('the payments picked for one block stay within the fill', () => {
  const chain = newChain({ network: easy });
  const queue = new Queue(chain, { fill: HEADER_SIZE + 2 * MAX_PAYMENT_SIZE });
  chain.onChange = ({ returned }) => queue.refresh(returned);
  for (const who of [ana, ben, cat]) mine(chain, { miner: who.address });
  mineMany(chain, REWARD_WAIT);
  for (const who of [ana, ben, cat]) queue.add(pay(who, person('dan'), { on: easy, fee: minFee(MAX_PAYMENT_SIZE, easy) }));
  const picked = queue.pick();
  assert.equal(picked.length, 2);
  assert.ok(picked.reduce((sum, payment) => sum + payment.bytes.length, 0) <= queue.room);
});

// --- M1 and M2 (planner): a node and another node's branch --------------------------------------

// Our node has `ours` blocks. The other node shares the first `shared` and then has `theirs` of its own.
function twoChains({ ours = 20, shared, theirs }) {
  const node = new Chain({ network: NETWORKS.instant, store: memoryStore() });
  const other = new Chain({ network: NETWORKS.instant, store: memoryStore() });
  mineMany(node, ours, { miner: ana.address });
  for (let height = 1; height <= shared; height++) other.add(node.blockBytes(node.best[height]));
  mineMany(other, theirs, { miner: ben.address });
  const headers = other.best.slice(shared + 1).map(entry => entry.header);
  return { node, other, headers };
}

function peersFor(chain, options = {}) {
  const peers = new Peers({ chain, links: 'off', log: () => {}, ...options });
  chain.alone = false; // caught up, as a node that has been talking to others is
  const sent = [];
  peers.send = (peer, type) => sent.push(type);
  return { peers, sent };
}
const stranger = (work, from = 'home-1') => ({ from, work, ready: true, socket: { destroyed: false, writableLength: 0, remoteAddress: '203.0.113.7' } });

// Counts the mining checks a node makes.
function countChecks(chain) {
  const counter = { checks: 0 };
  const check = chain.checkHeader.bind(chain);
  chain.checkHeader = (...values) => { counter.checks++; return check(...values); };
  return counter;
}

test('headers of a branch that splits too far back are refused after one header\'s mining work is checked', async () => {
  const { node, headers } = twoChains({ ours: 20, shared: 5, theirs: 30 });
  assert.equal(node.synced(), true);
  const { peers } = peersFor(node);
  const counter = countChecks(node);
  const peer = stranger(10n ** 9n);
  peers.sync(peer);
  await peers.takeHeaders(peer, concat(...headers));
  // One check: the first header's, so the branch can be noted for the alarm (GET /api/reorgs). Not the other 29.
  assert.equal(counter.checks, 1);
  assert.equal(peer.far, true);
  assert.equal(peer.sync, null);
  const [note] = node.refused.values();
  assert.equal(note.depth, 15);
});

test('a branch that splits within the limit is still checked and followed', async () => {
  const { node, headers } = twoChains({ ours: 20, shared: 17, theirs: 6 });
  const { peers, sent } = peersFor(node);
  const counter = countChecks(node);
  const peer = stranger(10n ** 9n);
  peers.sync(peer);
  await peers.takeHeaders(peer, concat(...headers));
  assert.equal(counter.checks, 6);
  assert.notEqual(peer.far, true);
  assert.ok(sent.includes(TYPES.getBlock)); // it has more work: its blocks are fetched
});

test('a node that keeps showing the same far branch is struck, and the fifth strike is a ban', async () => {
  const { node, headers } = twoChains({ ours: 20, shared: 5, theirs: 30 });
  const { peers } = peersFor(node);
  const body = concat(...headers);
  const show = async () => {
    const peer = stranger(10n ** 9n); // a new connection from the same home each time
    peers.sync(peer);
    await peers.takeHeaders(peer, body);
  };
  await show(); // the first time is not held against it: it may just be on the other side of a split
  for (let repeat = 1; repeat <= 4; repeat++) await show();
  assert.equal(peers.strikes.get('home-1').length, 4); // from 1.2.4 the times of the strikes (they count for an hour)
  await assert.rejects(show(), error => error.cheat && /far back/.test(error.message));
  // Another home showing it for the first time is not struck.
  const peer = stranger(10n ** 9n, 'home-2');
  peers.sync(peer);
  await peers.takeHeaders(peer, body);
  assert.equal(peers.strikes.has('home-2'), false);
});

test('a far branch is remembered for a day only', async () => {
  const { node, headers } = twoChains({ ours: 20, shared: 5, theirs: 30 });
  const { peers } = peersFor(node);
  const body = concat(...headers);
  let now = Date.now();
  peers.now = () => now;
  const show = async () => { const peer = stranger(10n ** 9n); peers.sync(peer); await peers.takeHeaders(peer, body); };
  await show();
  now += 24 * 60 * 60 * 1000 + 1;
  await show();
  assert.equal(peers.strikes.has('home-1'), false);
});

test('bodies are not fetched for a branch with less work than ours, even if ours grew meanwhile', async () => {
  const { node, other, headers } = twoChains({ ours: 20, shared: 17, theirs: 4 });
  const { peers, sent } = peersFor(node);
  const peer = stranger(other.tip.work + 10n ** 6n); // it claims more than it has
  peers.sync(peer);
  mine(node, { miner: ana.address }); // our chain grows while its headers are on their way
  peer.work = node.tip.work; // and its next announcement says no more than ours
  await peers.takeHeaders(peer, concat(...headers));
  assert.equal(sent.includes(TYPES.getBlock), false);
  assert.equal(peer.sync, null);
});

test('a node stops asking for headers after MAX_PLANNED that still have less work than ours', async () => {
  assert.ok(MAX_PLANNED <= 2_000);
  const { node, headers } = twoChains({ ours: 20, shared: 17, theirs: 2 });
  const { peers, sent } = peersFor(node, { planned: 2 });
  const peer = stranger(10n ** 9n);
  peers.sync(peer);
  sent.length = 0;
  await peers.takeHeaders(peer, concat(...headers));
  assert.deepEqual(sent, []);
  assert.equal(peer.sync, null);
});

// --- M2: blocks of losing branches in memory ----------------------------------------------------

const heldBytes = chain => [...chain.entries.values()].reduce((sum, entry) => sum + (entry.bytes?.length ?? 0), 0);

// A block body of payments that name an address and carry no keys: they aren't checked until the block is applied.
function junk(count, mark) {
  const one = i => concat(Uint8Array.of(2), new Uint8Array(32).fill((mark + i) % 251 + 1), new Uint8Array(32).fill(9), fromNumber(1n, 8), fromNumber(1n, 8), fromNumber(0n, 8), fromNumber(0, 4), new Uint8Array(3309 + 7856));
  return concat(...Array.from({ length: count }, (_, i) => one(i)));
}

test('blocks of losing branches keep at most MAX_SIDE_BYTES in memory, the oldest going first', () => {
  assert.equal(MAX_SIDE_BYTES, 64_000_000);
  // From 1.2.4 a mainnet-like chain holds more by default (maxReorg + 2 full blocks: season1-124.test.js); the way blocks go is the same.
  const chain = new Chain({ network: easy, store: memoryStore(), maxSide: MAX_SIDE_BYTES });
  mineMany(chain, 8);
  const fork = chain.best[7];
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push(chain.add(makeBlock(chain, { parent: fork, body: junk(355, i * 7), miner: person(`m${i}`).address })).id);
  assert.ok(heldBytes(chain) <= MAX_SIDE_BYTES, `held ${heldBytes(chain)}`);
  assert.equal(chain.entries.has(ids[0]), false);
  assert.equal(chain.entries.has(ids.at(-1)), true);
  assert.equal(chain.sideBytes, heldBytes(chain));
});

test('when a side block goes, the blocks built on it go too', () => {
  const chain = new Chain({ network: NETWORKS.instant, store: memoryStore(), maxSide: 1_000 });
  mineMany(chain, 10);
  const a1 = chain.add(makeBlock(chain, { parent: chain.best[6], miner: ben.address }));
  const a2 = chain.add(makeBlock(chain, { parent: a1, miner: ben.address }));
  for (let i = 0; i < 10; i++) chain.add(makeBlock(chain, { parent: chain.best[9], miner: person(`n${i}`).address }));
  assert.equal(chain.entries.has(a1.id), false);
  assert.equal(chain.entries.has(a2.id), false);
  assert.ok(chain.sideBytes <= 1_000);
});

test('a side branch that wins leaves memory, and its blocks are saved', () => {
  const chain = new Chain({ network: NETWORKS.instant, store: memoryStore() });
  mineMany(chain, 10, { miner: ana.address });
  let parent = chain.best[8];
  for (let i = 0; i < 2; i++) parent = chain.add(makeBlock(chain, { parent, miner: ben.address }));
  assert.ok(chain.sideBytes > 0);
  chain.add(makeBlock(chain, { parent, miner: ben.address })); // now it has more work
  assert.equal(chain.tip.miner, ben.address);
  assert.equal(chain.sideBytes, 0);
  assert.equal(heldBytes(chain), 0);
});

test('a mainnet node takes payments only at the network\'s own lowest fee', () => {
  const chain = newChain({ network: easy });
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const testnetFee = minFee(13_210, NETWORKS.testnet);
  assert.throws(() => queue.add(pay(ana, ben, { on: easy, fee: testnetFee })), /fee is too low/);
  queue.add(pay(ana, ben, { on: easy, fee: minFee(13_210, easy) }));
});

// --- One address, several nodes (seen in the rehearsal: the seeds dropped a second node behind one address) ---
import { connect as dialTcp } from 'node:net';
import { mkdtempSync as makeTemp, rmSync as removeAll } from 'node:fs';
import { join as joinPath } from 'node:path';
import { startNode } from '../node.js';
import { network as localNetwork, until as waitFor } from './helpers.js';

// Opens a plain connection and reports whether the node sent its hello (type 1) or closed first.
const probe = port => new Promise(resolve => {
  const socket = dialTcp({ host: '127.0.0.1', port });
  const done = value => { socket.destroy(); resolve(value); };
  socket.on('data', chunk => done(chunk[0] === 1 ? { socket, hello: true } : { hello: false }));
  socket.on('close', () => done({ hello: false }));
  socket.on('error', () => done({ hello: false }));
});
const holdOpen = port => new Promise(resolve => {
  const socket = dialTcp({ host: '127.0.0.1', port });
  socket.once('data', chunk => resolve({ socket, hello: chunk[0] === 1 }));
  socket.on('close', () => resolve({ socket, hello: false }));
  socket.on('error', () => {});
});

test('a public node lets two nodes behind one address in, each with one place; from this computer (onion visitors, 1.2.2) it takes 32, and the 33rd is refused', async t => {
  const root = makeTemp(joinPath(import.meta.dirname, '.tmp-'));
  const nodes = [];
  t.after(async () => { await Promise.all(nodes.map(node => node.close())); removeAll(root, { recursive: true, force: true }); });
  const start = async (port, peers, options = {}) => {
    const node = await startNode({ network: localNetwork, folder: joinPath(root, String(port)), port, peers, log: () => {}, links: 'off', retry: 100, ...options });
    nodes.push(node);
    return node;
  };
  const seed = await start(4391, [], { open: true });
  const a = await start(4392, [4391]);
  const b = await start(4393, [4391]);
  // Both reach the seed, and each takes one place: two connections in all from this address.
  await waitFor(() => a.peers.count === 1 && b.peers.count === 1 && seed.peers.count === 2);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(seed.peers.connections.size, 2, 'no second connection from either node');
  // From 1.2.2 connections from this computer have their own cap, 32 on a public node (Tor hands every onion visitor over from
  // 127.0.0.1): thirty more fit, well past the 8 of one other address ...
  const held = [];
  for (let i = 0; i < 30; i++) held.push(await holdOpen(4391));
  t.after(() => held.forEach(({ socket }) => socket.destroy()));
  assert.ok(held.every(({ hello }) => hello), 'connections 3 to 32 get a hello');
  // ... and the 33rd is closed before its hello.
  const extra = await probe(4391);
  assert.equal(extra.hello, false, 'the 33rd connection from this computer is refused');
});

// --- A made-up header on a far branch -------------------------
import { decodeHeader, encodeHeader, powHash } from '../block.js';

test('a made-up header with no proof of work, on a branch that splits too far back, is dropped as cheating and never noted for the alarm', async () => {
  // A network where most nonces fail, so a header can be made that does not have its work.
  const hard = mainnetLike('Mainnet rules, some work', 'nostra-mainnet-test-work', NETWORKS.instant.startTime, { startWork: 32n, maxReorg: 6 }); // limit 6 here (mainnet's is 30): a short branch is enough
  const node = new Chain({ network: hard, store: memoryStore() });
  const other = new Chain({ network: hard, store: memoryStore() });
  mineMany(node, 10, { miner: ana.address });
  for (let height = 1; height <= 2; height++) other.add(node.blockBytes(node.best[height]));
  mineMany(other, 12, { miner: ben.address }); // more work than ours, splitting 8 blocks back (the limit is 6)
  const real = other.best[3];
  const target = node.nextTarget(node.best[2], decodeHeader(real.header).time);
  let fake;
  for (let nonce = 1n; ; nonce++) {
    fake = encodeHeader({ ...decodeHeader(real.header), nonce });
    if (powHash(fake) > target) break;
  }
  const lines = [];
  const { peers } = peersFor(node, { log: line => lines.push(line) });
  const peer = stranger(10n ** 9n);
  peers.sync(peer);
  const headers = [fake, ...other.best.slice(4).map(entry => entry.header)];
  await assert.rejects(peers.takeHeaders(peer, concat(...headers)), error => error.cheat === true && /enough work/.test(error.message));
  assert.equal(node.refused.size, 0, 'nothing noted for GET /api/reorgs');
  assert.equal(node.tip.height, 10, 'our chain is kept');
  // The same branch with its real first header is noted, so the test above is not passing by accident.
  const honest = peersFor(node).peers;
  const peer2 = stranger(10n ** 9n, 'home-2');
  honest.sync(peer2);
  await honest.takeHeaders(peer2, concat(...other.best.slice(3).map(entry => entry.header)));
  assert.equal(node.refused.size, 1);
  assert.equal([...node.refused.values()][0].depth, 8);
  // The made-up header raised no alarm in the log either: it is a cheat, and only its ban is said (by the connection).
  assert.ok(!lines.some(line => /splits more than/.test(line)), JSON.stringify(lines));
});
