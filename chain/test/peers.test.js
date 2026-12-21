import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber } from '../bytes.js';
import { HEADER_SIZE } from '../block.js';
import { startNode } from '../node.js';
import { encodeMessage, networkHeight, readPeer, TYPES } from '../peers.js';
import { COIN, NETWORKS, REWARD_WAIT } from '../rules.js';
import { balance, changeKeys, makeBlock, mine, mineMany, network, newChain, pay, payShort, person, until } from './helpers.js';

const ana = person('ana');
const ben = person('ben');

// Starts nodes in throwaway folders on ports 4304 and up. Each test stops its own.
function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  return async (port, peers = [], options = {}) => {
    const node = await startNode({ network, folder: join(root, String(port)), port, peers, retry: 100, ...options });
    const { close } = node;
    node.close = () => (running.delete(node), close());
    running.add(node);
    return node;
  };
}
const same = (...nodes) => () => new Set(nodes.map(node => node.chain.tip.id)).size === 1;

// A dishonest node: says hello properly, then sends whatever the test wants.
async function rogue(port, { hello = true, work = 0n } = {}) {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  if (hello) socket.write(encodeMessage(TYPES.hello, concat(fromHex(newChain().tip.id), fromNumber(work, 32), new Uint8Array(8))));
  return socket;
}
const isDropped = socket => until(() => socket.closed || socket.destroyed || socket.readableEnded);

test('three nodes agree, and one that was off catches up', async t => {
  const start = starter(t);
  // In a line, so the middle one has to pass things on.
  const a = await start(4304);
  const b = await start(4305, [4304]);
  let c = await start(4306, [4305]);
  mine(a.chain, { miner: ana.address });
  await until(same(a, b, c));
  mineMany(c.chain, REWARD_WAIT);
  await until(same(a, b, c));
  assert.equal(a.chain.tip.height, REWARD_WAIT + 1);
  // The middle node passed blocks on both ways, and counts them for the node screen.
  assert.ok(b.peers.relayed.in >= REWARD_WAIT + 1 && b.peers.relayed.out >= REWARD_WAIT + 1, JSON.stringify(b.peers.relayed));

  await c.close();
  a.submit(pay(ana, ben, { amount: COIN }));
  await until(() => b.queue.size === 1);
  mine(b.chain, { payments: b.queue.pick().map(payment => payment.bytes) });
  mineMany(b.chain, 3);
  await until(same(a, b));
  assert.equal(a.queue.size, 0);

  c = await start(4306, [4305]);
  await until(same(a, b, c));
  assert.equal(balance(c.chain, ben), COIN);
  assert.deepEqual(c.chain.accounts, a.chain.accounts);
});

test('when two chains compete, every node moves to the one with more work', async t => {
  const start = starter(t);
  const options = { batch: 2 }; // so the competing part is longer than one message
  const a = await start(4304, [], options);
  let b = await start(4305, [4304], options);
  mine(a.chain, { miner: ana.address });
  mineMany(a.chain, REWARD_WAIT);
  await until(same(a, b));
  await b.close();

  b = await start(4305, [], options); // now they can't hear each other
  const payment = pay(ana, ben, { amount: COIN });
  a.submit(payment);
  mine(a.chain, { payments: [payment] });
  mineMany(a.chain, 3); // 4 blocks: within the 6 a node may rewrite
  mineMany(b.chain, 6, { miner: ben.address });
  const winner = b.chain.tip.id;
  await b.close();

  b = await start(4305, [4304], options);
  await until(same(a, b));
  assert.equal(a.chain.tip.id, winner);
  assert.equal(a.queue.size, 1, 'the payment left behind is waiting again');
  await until(() => b.queue.size === 1);
});

test('bad messages get the sender dropped, and the node carries on', async t => {
  const node = await starter(t)(4304);
  mineMany(node.chain, 2);
  const random = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7919) % 251));
  const forged = pay(ana, ben).slice();
  forged[forged.length - 1] ^= 1;
  mine(node.chain, { miner: ana.address });
  mineMany(node.chain, REWARD_WAIT);
  const frame = (type, length) => concat([type], fromNumber(length, 4));
  const bad = {
    'random bytes': random,
    'a huge length': frame(TYPES.block, 2 ** 32 - 1),
    'a block one byte too big': frame(TYPES.block, 1_000_001),
    'an unknown type': frame(99, 0),
    'a second hello': encodeMessage(TYPES.hello, new Uint8Array(72)),
    'a block nobody asked for': encodeMessage(TYPES.block, makeBlock(node.chain)),
    'headers nobody asked for': encodeMessage(TYPES.headers, new Uint8Array(HEADER_SIZE)),
    'a short request': encodeMessage(TYPES.getBlock, new Uint8Array(3)),
    'a short tip': encodeMessage(TYPES.tip, new Uint8Array(3)),
    'a short about': encodeMessage(TYPES.about, new Uint8Array(3)),
    'half an id': encodeMessage(TYPES.getHeaders, new Uint8Array(33)),
    'a forged payment': encodeMessage(TYPES.payment, forged),
    'a cut off payment': encodeMessage(TYPES.payment, forged.subarray(5)),
  };
  for (const [name, bytes] of Object.entries(bad)) {
    const socket = await rogue(4304);
    await until(() => node.peers.count === 1);
    socket.resume().write(bytes);
    await isDropped(socket).catch(() => assert.fail(`not dropped after ${name}`));
    await until(() => node.peers.count === 0);
  }
  // No hello, or the wrong network.
  for (const bytes of [encodeMessage(TYPES.getBlock, new Uint8Array(32)), encodeMessage(TYPES.hello, new Uint8Array(72))]) {
    const socket = await rogue(4304, { hello: false });
    socket.resume().write(bytes);
    await isDropped(socket);
  }
  // Half a message, then gone.
  (await rogue(4304)).end(frame(TYPES.block, 900_000));
  mine(node.chain);
  const friend = await starter(t)(4305, [4304]);
  await until(same(node, friend));
});

test('a node that lies about its work is dropped', async t => {
  const node = await starter(t)(4304);
  for (const answer of [new Uint8Array(0), makeBlock(newChain({ network: NETWORKS.local })).subarray(0, HEADER_SIZE)]) {
    const socket = await rogue(4304, { work: 2n ** 200n });
    await until(() => node.peers.count === 1);
    socket.resume().write(encodeMessage(TYPES.headers, answer));
    await isDropped(socket);
  }
  // Sending a block we already know again and again must not keep us busy forever.
  const { header } = mine(node.chain);
  const socket = await rogue(4304, { work: 2n ** 200n });
  await until(() => node.peers.count === 1);
  const again = encodeMessage(TYPES.headers, header);
  socket.resume().write(concat(again, again, again));
  await isDropped(socket);
  assert.equal(node.chain.tip.height, 1);
});

test('a node that asks for a lot and never reads can not fill the memory', async t => {
  const node = await starter(t)(4304);
  mineMany(node.chain, 60);
  const socket = await rogue(4304);
  await until(() => node.peers.count === 1);
  socket.pause();
  const ask = encodeMessage(TYPES.getHeaders, fromHex(node.chain.best[0].id));
  for (let i = 0; i < 20_000; i++) socket.write(ask); // the answers would be 140 MB
  await new Promise(resolve => setTimeout(resolve, 1000));
  const [peer] = node.peers.connections;
  assert.ok(peer.socket.writableLength < 100_000);
  socket.destroy();
});

test('a node takes a limited number of connections', async t => {
  const node = await starter(t)(4304, [], { maxInbound: 3 });
  const sockets = [];
  for (let i = 0; i < 6; i++) sockets.push((await rogue(4304)).resume());
  await until(() => sockets.filter(socket => socket.closed).length === 3);
  assert.equal(node.peers.connections.size, 3);
  for (const socket of sockets) socket.destroy();
});

test('silent connections are closed', async t => {
  const node = await starter(t)(4304, [], { patience: 300 });
  const silent = await rogue(4304, { hello: false });
  const stuck = await rogue(4304, { work: 5n }); // says it has more blocks, then never sends them
  await Promise.all([silent, stuck].map(socket => isDropped(socket.resume())));
  await until(() => node.peers.connections.size === 0);
});

test('a public node takes a few connections from one visitor, and can be reached by address', async t => {
  const start = starter(t);
  const node = await start(4304, [], { open: true, maxPerHome: 2, onionPlaces: 2 }); // from this computer the cap is onionPlaces (1.2.2)
  const friend = await start(4305, ['127.0.0.1:4304']);
  await until(() => friend.peers.count === 1 && node.peers.count === 1);
  const sockets = [];
  for (let i = 0; i < 4; i++) sockets.push((await rogue(4304)).resume());
  await until(() => sockets.filter(socket => socket.closed).length === 3);
  assert.equal(node.peers.connections.size, 2);
  for (const socket of sockets) socket.destroy();
});

test('a wrong node address is refused', () => {
  assert.deepEqual(readPeer('4301'), { host: '127.0.0.1', port: 4301 });
  assert.deepEqual(readPeer('node.example.org:4300'), { host: 'node.example.org', port: 4300 });
  for (const text of ['', '0', '70000', 'node.example.org', 'http://x:4300', 'a b:1']) assert.throws(() => readPeer(text));
});

test('key changes and short payments travel between nodes, and a split network agrees on the heavier side', async t => {
  const start = starter(t);
  const next = person('ana, second keys');
  const a = await start(4304);
  const b = await start(4305, [4304]);
  mine(a.chain, { miner: ana.address });
  mineMany(a.chain, REWARD_WAIT);
  await until(same(a, b));
  // The first payment stores the keys, then a key change, then a short payment with the new keys: all sent to b.
  b.submit(pay(ana, ben, { amount: COIN }));
  await until(() => a.queue.size === 1);
  mine(a.chain, { payments: a.queue.pick().map(payment => payment.bytes) });
  await until(same(a, b));
  b.submit(changeKeys(ana, next, { nonce: 1n }));
  await until(() => a.queue.size === 1);
  mine(a.chain, { payments: a.queue.pick().map(payment => payment.bytes) });
  await until(same(a, b));
  assert.equal(b.chain.account(ana.address).generation, 1);
  b.submit(payShort(ana, ben, { keys: next.keys, nonce: 2n, amount: COIN }));
  await until(() => a.queue.size === 1);
  mine(a.chain, { payments: a.queue.pick().map(payment => payment.bytes) });
  await until(same(a, b));
  assert.equal(balance(b.chain, ben), 2n * COIN);

  // Split: c starts alone and mines more work. When it joins, everyone follows it, and the key change on the
  // losing side goes back to the queue.
  await b.close();
  const fork = a.chain.tip;
  const c = await start(4306);
  for (const block of a.chain.best.slice(1)) c.chain.add(a.chain.blockBytes(block));
  assert.equal(c.chain.tip.id, fork.id);
  const third = person('ana, third keys');
  a.submit(changeKeys(ana, third, { keys: next.keys, generation: 1, nonce: 3n }));
  mine(a.chain, { payments: a.queue.pick().map(payment => payment.bytes) });
  assert.equal(a.chain.account(ana.address).generation, 2);
  mineMany(c.chain, 3);
  const d = await start(4305, [4304, 4306]); // joins the two sides
  await until(same(a, c, d));
  assert.equal(a.chain.tip.id, c.chain.tip.id);
  assert.equal(a.chain.tip.height, fork.height + 3);
  assert.equal(a.chain.account(ana.address).generation, 1, 'the losing key change was undone');
  assert.equal(a.queue.size, 1, 'and waits to go in again');
  mine(a.chain, { payments: a.queue.pick().map(payment => payment.bytes) });
  await until(same(a, c, d));
  assert.equal(c.chain.account(ana.address).generation, 2);
});

test('a node that sends a bad block or payment is banned, and its next connection is shut at once', async t => {
  const logs = [];
  const node = await starter(t)(4304, [], { banLoopback: true, log: line => logs.push(line) });
  mine(node.chain, { miner: ana.address });
  mineMany(node.chain, REWARD_WAIT);
  const forged = pay(ana, ben).slice();
  forged[forged.length - 1] ^= 1;
  const socket = await rogue(4304);
  await until(() => node.peers.count === 1);
  socket.resume().write(encodeMessage(TYPES.payment, forged));
  await isDropped(socket);
  assert.ok(logs.some(line => /Banned/.test(line)));
  const again = await rogue(4304, { hello: false }).catch(() => null);
  if (again) await isDropped(again);
  assert.equal(node.peers.count, 0);
  // A node on another network is only dropped, not banned.
  node.peers.bans.clear();
  const lost = await rogue(4304, { hello: false });
  lost.resume().write(encodeMessage(TYPES.hello, new Uint8Array(72)));
  await isDropped(lost);
  assert.equal(node.peers.bans.size, 0);
  // Bans end.
  node.peers.bans.set('127.0.0.1', Date.now() - 1);
  const friend = await starter(t)(4305, [4304]);
  await until(same(node, friend));
});

test('random messages of every type never crash a node, and it keeps working', async t => {
  const logs = [];
  const node = await starter(t)(4304, [], { log: line => logs.push(line) });
  mine(node.chain, { miner: ana.address });
  mineMany(node.chain, REWARD_WAIT);
  let seed = 7;
  const next = max => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % max;
  };
  const valid = [pay(ana, ben), makeBlock(node.chain), new Uint8Array(32), new Uint8Array(HEADER_SIZE * 2)];
  for (let round = 0; round < 120; round++) {
    const socket = await rogue(4304, { hello: round % 5 !== 0 });
    socket.resume();
    for (let i = 0; i < 3; i++) {
      const type = 1 + next(9); // 1 to 8 are real types, 9 is unknown
      const base = valid[next(valid.length)];
      const body = Uint8Array.from(base.subarray(0, next(base.length + 1)));
      for (let flips = next(4); flips > 0 && body.length; flips--) body[next(body.length)] ^= 1 << next(8);
      if (!socket.destroyed) socket.write(encodeMessage(type, body));
    }
    socket.destroy();
  }
  await until(() => node.peers.count === 0);
  assert.deepEqual(logs.filter(line => /unexpected/.test(line)), []);
  mine(node.chain);
  const friend = await starter(t)(4305, [4304]);
  await until(same(node, friend));
});

test('after a split longer than 6 blocks, a node keeps its own chain and says an operator must choose', async t => {
  const logs = [];
  const start = starter(t);
  const a = await start(4304, [], { log: line => logs.push(line) });
  const friend = await start(4307, [4304]); // a's side of the split: a is connected and caught up
  const c = await start(4306);
  mineMany(a.chain, 8);
  mineMany(c.chain, 12, { miner: ben.address }); // more work, on a branch that splits at the start
  await until(same(a, friend));
  await until(() => !a.chain.alone);
  const own = a.chain.tip;
  const b = await start(4305, [4306]);
  await until(() => b.chain.tip.id === c.chain.tip.id); // b had nothing of its own, so it follows the most work
  await b.peers.dial(4304); // now b meets a, whose own 8 blocks would all be rewritten
  await until(() => logs.some(line => /splits more than 6 blocks/.test(line)));
  assert.equal(a.chain.tip, own);
});

test('idle connections can not keep a known node out: reserved places, pushing out the least useful, dropping idle ones', async t => {
  const start = starter(t);
  // Reserved addresses always get in, even past the limit.
  const open = await start(4306, [], { maxInbound: 2, reserve: ['127.0.0.1'] });
  const many = [];
  for (let i = 0; i < 4; i++) many.push((await rogue(4306)).resume());
  await until(() => open.peers.connections.size === 4);
  for (const socket of many) socket.destroy();

  // Without a reservation: three idle sockets fill every place.
  const node = await start(4304, [], { maxInbound: 3, maxPerHome: 10, onionPlaces: 10, grace: 200, idle: 60_000 });
  const idle = [];
  for (let i = 0; i < 3; i++) idle.push((await rogue(4304)).resume());
  await until(() => node.peers.connections.size === 3);
  // A real node with new blocks arrives after the grace time: it pushes out an idle one and syncs.
  await new Promise(resolve => setTimeout(resolve, 300));
  const friend = await start(4305, [], {});
  mineMany(friend.chain, 3);
  friend.peers.dials.add(4304);
  friend.peers.dial(4304);
  await until(same(node, friend));
  assert.equal(idle.filter(socket => socket.closed || socket.destroyed || socket.readableEnded).length >= 1, true);
  // The next newcomer pushes out another idle socket, never the node that sent blocks.
  await new Promise(resolve => setTimeout(resolve, 300));
  const late = (await rogue(4304)).resume();
  await until(() => idle.filter(socket => socket.closed || socket.readableEnded).length >= 2);
  assert.equal(friend.peers.count, 1, 'the node that sent blocks is still connected');
  for (const socket of [...idle, late]) socket.destroy();
});

test('when more than half the places are taken, nodes that send nothing useful are dropped', async t => {
  const node = await starter(t)(4304, [], { maxInbound: 4, idle: 200 });
  const sockets = [];
  for (let i = 0; i < 3; i++) sockets.push((await rogue(4304)).resume());
  // They keep announcing their tip, which doesn't count as useful.
  const timer = setInterval(() => sockets.forEach(socket => socket.writable && socket.write(encodeMessage(TYPES.tip, fromNumber(0n, 32)))), 50);
  t.after(() => clearInterval(timer));
  await Promise.all(sockets.map(isDropped));
  await until(() => node.peers.connections.size === 0);
});

test('forged short payments from a node are checked once each, rate limited, and the node is let go, never banned', async t => {
  const logs = [];
  const node = await starter(t)(4304, [], { banLoopback: true, log: line => logs.push(line) });
  mine(node.chain, { miner: ana.address });
  mineMany(node.chain, REWARD_WAIT);
  mine(node.chain, { payments: [pay(ana, ben)] }); // Ana's keys are now on the chain
  const real = payShort(ana, ben, { nonce: 1n });
  const forge = at => { const bytes = real.slice(); bytes[bytes.length - 1 - at] ^= 1; return bytes; };
  // The same forgery twice costs one signature check.
  assert.throws(() => node.queue.add(forge(0)), error => error.badSignature);
  assert.equal(node.queue.refused.size, 1);
  assert.throws(() => node.queue.add(forge(0)), error => error.badSignature && !error.cheat);
  // A node at our tip that sends 21 forgeries in an hour is let go, and waits ten minutes before it may come back. It is never banned
  // (1.2.5: five were a day's ban, and a node on a block of its own at the same height sends such payments with good faith).
  const socket = await rogue(4304, { work: node.chain.tip.work }); // from 1.2.4 strikes count only from a node at our tip
  await until(() => node.peers.count === 1);
  socket.resume();
  for (let i = 1; i <= 20; i++) socket.write(encodeMessage(TYPES.payment, forge(i)));
  await until(() => [...node.peers.unstruckTimes.values()][0]?.length === 20);
  assert.equal(node.peers.count, 1, 'twenty of them are still forgiven');
  socket.write(encodeMessage(TYPES.payment, forge(21)));
  await isDropped(socket);
  assert.ok(logs.some(line => /bad signatures/.test(line)));
  assert.ok(!logs.some(line => /Banned/.test(line)) && !node.peers.banned('127.0.0.1') && node.peers.strikes.size === 0, 'let go, not banned');
  assert.equal(node.peers.cooling.size, 1);
  // The forgeries don't block the real payment, which has the same id.
  assert.equal(node.queue.add(real).id, node.queue.refused.size > 0 && [...node.queue.payments.keys()][0]);
  // Rate limit: a burst of 200, then 20 a second.
  const peer = { tokens: 200, filled: Date.now() };
  let taken = 0;
  while (node.peers.takeToken(peer)) taken++;
  assert.ok(taken >= 200 && taken < 205, String(taken));
});

const thief = person('thief');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a miner cut off for more than 6 blocks rejoins the network by itself when it is back', async t => {
  const start = starter(t);
  const a = await start(4304, [], { aloneAfter: 200 });
  const b = await start(4305, [4304], { aloneAfter: 200 });
  const m = await start(4306, [4304], { aloneAfter: 200 });
  mineMany(a.chain, 3);
  await until(same(a, b, m));
  await until(() => !a.chain.alone && !b.chain.alone && !m.chain.alone); // all caught up
  // Its internet drops: no other node.
  m.peers.dials.clear();
  for (const peer of m.peers.connections) peer.socket.destroy();
  await until(() => m.chain.alone === true);
  assert.equal(m.chain.synced(), false);
  // Alone, it mines 8 blocks. The network mines 10 meanwhile, and stays connected.
  mineMany(m.chain, 8, { miner: ben.address });
  mineMany(a.chain, 10);
  await until(same(a, b));
  assert.ok(!a.chain.alone && !b.chain.alone, 'connected nodes never count as cut off');
  // Back online: it moves 8 blocks back to the network's chain with no help, and counts as caught up again.
  m.peers.dials.add(4304);
  m.peers.dial(4304);
  await until(same(a, b, m));
  await until(() => m.chain.alone === false && m.chain.synced());
});

test('a private miner still can not reverse a payment on a node that stays connected', async t => {
  const start = starter(t);
  const logs = [];
  const shop = await start(4304, [], { aloneAfter: 1000, log: line => logs.push(line) });
  const honest = await start(4305, [4304], { aloneAfter: 1000 });
  const robber = await start(4306, [], {});
  mineMany(shop.chain, 3);
  await until(same(shop, honest));
  for (const entry of shop.chain.best.slice(1)) robber.chain.add(shop.chain.blockBytes(entry));
  const fork = shop.chain.tip;
  mineMany(shop.chain, 7); // the payment is buried 7 deep
  const kept = shop.chain.tip;
  await until(same(shop, honest));
  // In secret, the robber mines a heavier branch from before it, then connects.
  for (let i = 0; i < 9; i++) mine(robber.chain, { parent: i ? robber.chain.tip : fork, miner: thief.address });
  assert.ok(robber.chain.tip.work > kept.work);
  robber.peers.dials.add(4304);
  robber.peers.dial(4304);
  await until(() => logs.some(line => /splits more than 6 blocks/.test(line)));
  await wait(300);
  // The alarm has it too (GET /api/reorgs), from the first header alone: our 7 blocks from block 4 on.
  const refused = [...shop.chain.refused.values()];
  assert.equal(refused.length, 1);
  assert.deepEqual({ depth: refused[0].depth, from: refused[0].from, checkpoint: refused[0].checkpoint }, { depth: 7, from: fork.height + 1, checkpoint: false });
  assert.equal(refused[0].ahead, String(robber.chain.tip.work - kept.work));
  assert.equal(shop.chain.tip, kept);
  assert.equal(honest.chain.tip.id, kept.id);
  assert.ok(!shop.chain.alone && shop.chain.synced());
});

test('on a public network, mining pauses while the node has no other node, and starts again when one connects', async t => {
  const start = starter(t);
  const logs = [];
  const m = await start(4304, [], { network: { ...network, pauseAlone: true }, mine: ana.address, log: line => logs.push(line) });
  await wait(500);
  assert.equal(m.chain.tip.height, 0, 'nothing mined alone');
  // Right after the start it waits quietly while the first peers connect, instead of raising an alarm.
  assert.ok(m.paused() && !logs.some(line => /No peers, mining paused/.test(line)));
  const friend = await start(4305, [4304]);
  await until(() => m.chain.tip.height >= 2);
  await friend.close();
  // Once it has mined, losing every peer is said straight away.
  await until(() => logs.filter(line => /No peers, mining paused/.test(line)).length === 1);
  const height = m.chain.tip.height;
  await wait(500);
  assert.ok(m.chain.tip.height <= height + 1, 'at most a block that was already found');
});

test('on a public network, three seeds that start together at block 0 all mine, and agree', async t => {
  const start = starter(t);
  const options = { network: { ...network, pauseAlone: true }, mine: ana.address };
  const [a, b, c] = await Promise.all([start(4304, [4305, 4306], options), start(4305, [4304, 4306], options), start(4306, [4304, 4305], options)]);
  // None of them has more than the others, so each has caught up as soon as it hears the others: mining starts at once.
  await until(() => [a, b, c].every(node => node.chain.tip.height >= 3), 20);
  await Promise.all([a, b, c].map(node => node.miner.close()));
  // Two tips with the same work stay apart until the next block, as on any proof-of-work chain: one more on the heaviest.
  mine([a, b, c].reduce((most, node) => (node.chain.tip.work > most.chain.tip.work ? node : most)).chain);
  await until(same(a, b, c));
});

test('on a public network, a miner waits while its node loads the chain, and a node that only claims more work holds it up for `catchUp` at most', async t => {
  const start = starter(t);
  const logs = [];
  const m = await start(4304, [], { network: { ...network, pauseAlone: true }, mine: ana.address, catchUp: 4000, patience: 30_000, log: line => logs.push(line) });
  // A liar: it says its chain has far more work, and never sends a header.
  const liar = await rogue(4304, { work: 10n ** 40n });
  t.after(() => liar.destroy());
  const friend = await start(4305, [4304]);
  await until(() => m.peers.count === 2);
  const from = Date.now();
  assert.equal(m.paused(), 'loading', 'two nodes to talk to, but one says there is more chain to load');
  await until(() => m.chain.tip.height >= 1, 15);
  assert.ok(Date.now() - from >= 2500, `it mined ${Date.now() - from} ms after the liar came, before catchUp`);
  assert.equal(m.chain.best[1].miner, ana.address);
  await until(same(m, friend));
});

// --- 1.2.2: Veil mode dials only onion addresses from its book, and /api/status counts peers by version ---------------
test('(1.2.2) a node in Veil mode tries only onion addresses from its book, never an IP address through Tor', async t => {
  const start = starter(t);
  const veil = await start(4384, [], { proxy: { host: '127.0.0.1', port: 9 }, find: true, findEvery: 60_000, log: () => {} });
  const dialled = [];
  veil.peers.dial = to => dialled.push(String(to));
  for (const key of ['203.0.113.7:4300', '198.51.100.2:4300', `${'a'.repeat(56)}.onion:4300`, 'node.example.org:4300']) veil.peers.know(key);
  for (let i = 0; i < 20; i++) veil.peers.findMore();
  assert.deepEqual(dialled, [`${'a'.repeat(56)}.onion:4300`], 'the onion address once, and nothing else');
  // Without a proxy every address may be tried.
  const plainNode = await start(4385, [], { find: true, findEvery: 60_000, log: () => {} });
  const tried = [];
  plainNode.peers.dial = to => tried.push(String(to));
  plainNode.peers.know('203.0.113.7:4300');
  plainNode.peers.findMore();
  assert.deepEqual(tried, ['203.0.113.7:4300']);
});

test('(1.2.2) /api/status counts the connected nodes by the version they announced, and shows no address', async t => {
  const start = starter(t);
  const a = await start(4386, [], { api: 4387 });
  const b = await start(4388, [4386]);
  await until(() => a.peers.count === 1 && b.peers.count === 1);
  await until(() => [...a.peers.connections].some(peer => peer.about));
  const status = await (await fetch('http://127.0.0.1:4387/api/status')).json();
  const version = JSON.parse((await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.deepEqual(status.peerVersions, { [version]: 1 });
  assert.ok(!JSON.stringify(status.peerVersions).includes('127.0.0.1'));
  assert.ok(status.sync.height >= a.chain.tip.height, 'the network height is never below our own');
});

test('(1.2.2) the network height comes from the newest header and the clock, not from how many headers have come so far', () => {
  const now = 1_800_000_000;
  // A network at 7,500 blocks, 60 s apart. Headers come 500 at a time: whatever the newest one so far, the answer is 7,500.
  for (let have = 500; have <= 7000; have += 500) {
    assert.deepEqual(networkHeight({ height: have, time: now - (7500 - have) * 60 }, now, 60), { height: 7500, exact: false }, `after ${have} headers`);
  }
  // Up to date (the newest header under 10 block times old): exact.
  assert.deepEqual(networkHeight({ height: 7499, time: now - 30 }, now, 60), { height: 7499, exact: true });
  assert.deepEqual(networkHeight({ height: 7495, time: now - 599 }, now, 60), { height: 7504, exact: true });
  // A clock behind the header: never below the header itself.
  assert.deepEqual(networkHeight({ height: 100, time: now + 500 }, now, 60), { height: 100, exact: true });
});

// --- 1.2.5 ------------------------------------------------------------------------------------------------------------
test('(1.2.5) a node that was let go isn\'t looked for again while it cools off, whatever port it lists', async t => {
  const node = await starter(t)(4386, [], { find: true, findEvery: 60_000, log: () => {} }), tried = [];
  node.peers.dial = to => tried.push(String(to));
  for (let port = 4300; port < 4340; port++) node.peers.know(`203.0.113.7:${port}`);
  node.peers.know('198.51.100.2:4300');
  node.peers.cooling.set('203.0.113.7', Date.now() + 60_000);
  for (let i = 0; i < 60; i++) node.peers.findMore();
  assert.deepEqual(tried, ['198.51.100.2:4300']);
  node.peers.cooling.set('203.0.113.7', Date.now() - 1); // over
  node.peers.findMore();
  assert.match(tried[1], /^203\.0\.113\.7:/);
});

test('(1.2.5) /api/status: a dialled stranger that only claims more work ends `synced`, but not `catchingUp`; a held payment is said', async t => {
  const start = starter(t), node = await start(4386, [], { api: 4387 }), friend = await start(4388, [4386]);
  mineMany(node.chain, REWARD_WAIT + 3, { miner: ana.address });
  await until(same(node, friend));
  const status = async () => (await fetch('http://127.0.0.1:4387/api/status')).json();
  await until(async () => (await status()).catchingUp === false && (await status()).synced);
  const liar = await rogue(4386, { work: 10n ** 12n });
  t.after(() => liar.destroy());
  await until(() => node.peers.count === 2);
  [...node.peers.connections].find(peer => peer.work === 10n ** 12n).dialled = 4399; // as if this node had picked it from its address list
  const now = await status();
  assert.equal(now.synced, false); assert.equal(now.catchingUp, false);
  // A payment that comes before the one ahead of it.
  const send = async payment => { const r = await fetch('http://127.0.0.1:4387/api/payments', { method: 'POST', body: JSON.stringify({ payment: Buffer.from(payment).toString('hex') }) }); return { code: r.status, ...await r.json() }; };
  const second = pay(ana, ben, { nonce: 1n });
  for (let i = 0; i < 2; i++) { const r = await send(second); assert.equal(r.code, 400); assert.equal(r.held, true); }
  assert.equal((await send(pay(ana, ben, { nonce: 5n, fee: 1n }))).held, undefined);
  const { now: clock } = node.chain;
  node.chain.now = () => clock.call(node.chain) + 26 * 60 * 60; // nobody claims anything, but the newest block is over a day old
  assert.equal((await status()).catchingUp, true);
  node.chain.now = clock;
  assert.equal((await status()).catchingUp, false);
  node.chain.alone = true;
  assert.equal((await status()).catchingUp, true);
});
