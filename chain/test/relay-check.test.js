// From 1.2.5 in every release: a node with no chain must not pass the counting node's spot checks by fetching the answers from that
// node itself. Node counting only (--count-nodes).
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber, toHex } from '../bytes.js';
import { startNode } from '../node.js';
import { encodeAbout, encodeMessage, TYPES } from '../peers.js';
import { mine, mineMany, network, newChain, pay, person, until } from './helpers.js';
import { encodeHeader } from '../block.js';
import { REWARD_WAIT } from '../rules.js';

const ana = person('ana');
const ben = person('ben');
const FAST = { needed: 2, tick: 100, entryAfter: 1, checkEvery: 200 };
const NEW = Buffer.from('NST\x01');

function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  return async (port, peers = [], options = {}) => {
    const node = await startNode({ network, folder: join(root, String(port)), port, peers, retry: 100, ...options });
    running.add(node);
    return node;
  };
}

// A connection made by hand that hands every message it is sent to `on`.
async function byHand(port, { about, on = () => {} } = {}) {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
      const length = buffer.readUInt32BE(1);
      on({ type: buffer[0], body: Buffer.from(buffer.subarray(5, 5 + length)) });
      buffer = buffer.subarray(5 + length);
    }
  });
  socket.write(encodeMessage(TYPES.hello, concat(fromHex(newChain().tip.id), fromNumber(0n, 32), NEW, [1, 2, 3, 4])));
  if (about) socket.write(encodeMessage(TYPES.about, encodeAbout(about)));
  return socket;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a relay that fetches its answers from the seed on the same connection is not counted', async t => {
  const logs = [];
  const seed = await starter(t)(4304, [], { countNodes: FAST, patience: 3000, log: line => logs.push(line) });
  mineMany(seed.chain, 20);
  let asked = 0;
  // It keeps no chain: each block the seed asks for, it asks the seed for, and passes on what comes back.
  const relay = await byHand(4304, {
    about: { version: '0.3.4', reward: ana.address },
    on: ({ type, body }) => {
      if (type === TYPES.getBlock) asked++, relay.write(encodeMessage(TYPES.getBlock, body));
      if (type === TYPES.block) relay.write(encodeMessage(TYPES.block, body));
    },
  });
  relay.write(encodeMessage(TYPES.tip, fromNumber(seed.chain.tip.work, 32)));
  const peer = () => [...seed.peers.connections].find(p => p.about?.reward === ana.address);
  await until(() => peer()?.checked === false, 8);
  assert.ok(asked >= 3, 'one check asks for several blocks at once');
  assert.equal(seed.peers.counted().size, 0);
  assert.ok(logs.some(line => /asked for a block it is being checked on\. The check fails\./.test(line)), logs.join('\n'));
  await wait(1500); // and it never gets counted later
  assert.equal(seed.peers.counted().size, 0);
  assert.equal(seed.nodes.nodes.size, 0);
  assert.deepEqual(logs.filter(line => /Banned|unexpected/.test(line)), []);
});

for (const oneLocal of [false, true]) {
  test(`a relay that fetches its answers through a second connection is not counted${oneLocal ? ' (same home)' : ''}`, async t => {
    const logs = [];
    const seed = await starter(t)(4304, [], { countNodes: FAST, patience: 3000, oneLocal, log: line => logs.push(line) });
    mineMany(seed.chain, 20);
    const pending = [];
    // The second connection announces no address and keeps no chain: it only fetches.
    const fetcher = await byHand(4304, { on: ({ type, body }) => type === TYPES.block && relay.write(encodeMessage(TYPES.block, body)) });
    const relay = await byHand(4304, {
      about: { version: '0.3.4', reward: ben.address },
      on: ({ type, body }) => type === TYPES.getBlock && (pending.push(toHex(body)), fetcher.write(encodeMessage(TYPES.getBlock, body))),
    });
    relay.write(encodeMessage(TYPES.tip, fromNumber(seed.chain.tip.work, 32)));
    const peer = () => [...seed.peers.connections].find(p => p.about?.reward === ben.address);
    await until(() => pending.length >= 3 && peer()?.checked === false, 8);
    assert.equal(seed.peers.counted().size, 0);
    assert.ok(logs.some(line => /didn't answer in time/.test(line)), logs.join('\n'));
    await wait(1500);
    assert.equal(seed.peers.counted().size, 0);
  });
}

test('real nodes are still counted, and a node catching up from the seed meanwhile gets every block', async t => {
  const start = starter(t);
  const seed = await start(4304, [], { countNodes: FAST, patience: 3000 });
  mineMany(seed.chain, 40);
  const runner = await start(4305, [4304], { reward: ana.address });
  const second = await start(4306, [4304], { reward: ben.address });
  await until(() => seed.peers.counted().size === 2, 15);
  // A new node catches up from the seed while the two are checked again and again: holds slow it, never stop it.
  const fresh = await start(4307, [4304]);
  await until(() => fresh.chain.tip.id === seed.chain.tip.id, 20);
  await until(() => seed.nodes.view().qualified === 2, 15);
  assert.equal(runner.chain.tip.id, seed.chain.tip.id);
  assert.equal(second.chain.tip.id, seed.chain.tip.id);
});

test('a node of the same home that catches up asks for a block another one is checked on: it waits, and nobody fails for it', async t => {
  const logs = [], got = [];
  const seed = await starter(t)(4304, [], { countNodes: { ...FAST, checkEvery: 60_000 }, patience: 30_000, oneLocal: true, log: line => logs.push(line) });
  mineMany(seed.chain, 12);
  const checked = await byHand(4304);
  await until(() => seed.peers.count === 1);
  const [peer] = seed.peers.connections;
  peer.about = { reward: ana.address, version: '1.2.5' };
  const id = seed.chain.best[3].id;
  peer.check = { ids: [id], answers: 0, ok: true, over: false, deadline: Date.now() + 20_000 }; // a check under way
  const other = await byHand(4304, { on: ({ type, body }) => type === TYPES.block && got.push(body.length) });
  await until(() => seed.peers.count === 2);
  other.write(encodeMessage(TYPES.getBlock, fromHex(id)));
  await until(() => [...seed.peers.connections].some(one => one !== peer && one.held?.length === 1));
  assert.equal(peer.check.ok, true, 'the checked node did nothing wrong');
  assert.equal(got.length, 0);
  peer.check = null; // it answered
  seed.peers.release();
  await until(() => got.length === 1);
  assert.deepEqual(logs.filter(line => /Spot check/.test(line)), []);
  // The checked node itself asking for the block is another matter.
  peer.check = { ids: [id], answers: 0, ok: true, over: false, deadline: Date.now() + 20_000 };
  checked.write(encodeMessage(TYPES.getBlock, fromHex(id)));
  await until(() => peer.check.ok === false);
  assert.equal(logs.filter(line => /asked for a block it is being checked on\. The check fails/.test(line)).length, 1);
});

test('big blocks held back by a check come one by one, and the node that asked for them stays connected', async t => {
  const seed = await starter(t)(4304, [], { countNodes: { ...FAST, checkEvery: 60_000 }, patience: 30_000, oneLocal: true });
  mineMany(seed.chain, 30);
  const { read } = seed.chain.store;
  seed.chain.store.read = place => Buffer.concat([read(place), Buffer.alloc(1_000_000)]); // as if each block held a megabyte of payments
  t.after(() => { seed.chain.store.read = read; });
  const got = [];
  let closed = false;
  const syncing = await byHand(4304, { on: ({ type, body }) => type === TYPES.block && got.push(body.length) });
  syncing.on('close', () => { closed = true; });
  await until(() => seed.peers.count === 1);
  const [peer] = seed.peers.connections;
  peer.about = { reward: ana.address, version: '1.2.5' };
  peer.check = { ids: [seed.chain.best[1].id], answers: 0, ok: true, over: false, deadline: Date.now() + 700 }; // a check under way holds everything back
  for (let i = 2; i < 18; i++) syncing.write(encodeMessage(TYPES.getBlock, fromHex(seed.chain.best[i].id)));
  await until(() => peer.held?.length === 16);
  assert.equal(got.length, 0);
  await until(() => got.length === 16 || closed, 15);
  assert.equal(closed, false, 'it was cut off');
  assert.equal(got.length, 16);
});

// From 1.2.7h (outside report, 27 Dec): the counting node's own API gave out the header and the signed payments of a block
// it was checking, and those rebuild the block byte for byte. While a check lasts, the API holds them back too.
const API = 4356;
const read = async path => { const r = await fetch(`http://127.0.0.1:${API}/api/${path}`); return { status: r.status, json: r.ok ? await r.json() : null }; };
async function rebuild(id) {
  const block = await read(`blocks/${id}`);
  if (block.status !== 200) return null;
  const b = block.json;
  const parts = [encodeHeader({ height: b.height, previous: b.previous, payments: b.paymentsHash, miner: b.miner, time: b.time, nonce: BigInt(b.number) })];
  for (const { id: payment } of b.payments) {
    const signed = await read(`signed/${payment}`);
    if (signed.status !== 200) return null;
    parts.push(fromHex(signed.json.payment));
  }
  return Buffer.concat(parts.map(part => Buffer.from(part)));
}

test('a relay that rebuilds its answers from the seed\'s own API is not counted (1.2.7h)', async t => {
  const logs = [];
  const seed = await starter(t)(4304, [], { countNodes: FAST, patience: 3000, api: API, log: line => logs.push(line) });
  mine(seed.chain, { miner: ana.address });
  mineMany(seed.chain, REWARD_WAIT);
  mine(seed.chain, { payments: [pay(ana, ben)] });
  mineMany(seed.chain, 12);
  // Outside a check the rebuild is exact, so without the hold this relay would pass.
  for (const at of [3, REWARD_WAIT + 2]) {
    const entry = seed.chain.best[at];
    assert.deepEqual(await rebuild(entry.id), Buffer.from(seed.chain.store.read(entry.place)), `block ${at}`);
  }
  let asked = 0, busy = 0;
  const relay = await byHand(4304, {
    about: { version: '1.2.6', reward: ana.address },
    on: async ({ type, body }) => {
      if (type !== TYPES.getBlock) return;
      asked++;
      const bytes = await rebuild(toHex(body));
      if (bytes) relay.write(encodeMessage(TYPES.block, bytes));
      else busy++;
    },
  });
  relay.write(encodeMessage(TYPES.tip, fromNumber(seed.chain.tip.work, 32)));
  const peer = () => [...seed.peers.connections].find(p => p.about?.reward === ana.address);
  await until(() => peer()?.checked === false && asked >= 3, 8);
  assert.ok(busy >= 1, 'the API held the checked blocks back');
  assert.equal(seed.peers.counted().size, 0);
  await wait(1500);
  assert.equal(seed.peers.counted().size, 0);
  assert.equal(seed.nodes.nodes.size, 0);
});

test('while a check lasts the API answers 503 for its blocks and their payments, and the rest as before (1.2.7h)', async t => {
  const seed = await starter(t)(4304, [], { countNodes: { ...FAST, checkEvery: 60_000 }, patience: 30_000, api: API });
  mine(seed.chain, { miner: ana.address });
  mineMany(seed.chain, REWARD_WAIT);
  const paid = pay(ana, ben);
  mine(seed.chain, { payments: [paid] });
  mineMany(seed.chain, 5);
  const at = REWARD_WAIT + 2, entry = seed.chain.best[at];
  const [{ id: payment }] = (await read(`blocks/${at}`)).json.payments;
  await byHand(4304);
  await until(() => seed.peers.count === 1);
  const [peer] = seed.peers.connections;
  peer.check = { ids: [entry.id], answers: 0, ok: true, over: false, deadline: Date.now() + 20_000 };
  assert.equal((await read(`blocks/${entry.id}`)).status, 503);
  assert.equal((await read(`blocks/${at}`)).status, 503, 'by height too');
  assert.equal((await read(`signed/${payment}`)).status, 503);
  assert.equal((await read(`blocks/${at - 1}`)).status, 200, 'other blocks are not held');
  assert.equal((await read(`payments/${payment}`)).status, 200, 'the payment itself still shows');
  peer.check.over = true; // the check ended
  assert.equal((await read(`blocks/${entry.id}`)).status, 200);
  assert.equal((await read(`signed/${payment}`)).json.payment, toHex(paid));
});
