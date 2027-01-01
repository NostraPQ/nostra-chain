// Nodes telling each other where nodes are (peers.js `find`), so the network is not a star around its seeds.
// And the room a slow node's unsent messages may take, which has to hold a whole block.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber } from '../bytes.js';
import { startNode } from '../node.js';
import { decodeNodes, encodeMessage, encodeNodes, isLocal, Peers, TYPES } from '../peers.js';
import { mainnetLike, NETWORKS } from '../rules.js';
import { freePort, mine, mineMany, network, newChain, until } from './helpers.js';

// Quick timers, so a test takes a second and not ten minutes.
const QUICK = { find: true, findEvery: 40, askEvery: 150, shareEvery: 0, retryKnown: 100, retry: 100, links: 'off' };

function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  const start = async (port, peers = [], options = {}) => {
    const lines = [];
    // Several public nodes on this one computer: their connections to each other aren't Tor's onion visitors (1.2.4).
    const node = await startNode({ network, folder: join(root, String(port)), port, peers, log: line => lines.push(line), ...QUICK, onionVisitors: false, ...options });
    const { close } = node;
    node.lines = lines;
    node.close = () => (running.delete(node), close());
    running.add(node);
    return node;
  };
  start.root = root;
  return start;
}
const same = (...nodes) => () => new Set(nodes.map(node => node.chain.tip.id)).size === 1;
const at = port => `127.0.0.1:${port}`;
const reached = node => [...node.peers.book].filter(([, entry]) => entry.good).map(([key]) => key).sort();
// The nodes `node` is talking to, each counted once however many connections there are to it.
const talksTo = node => new Set([...node.peers.connections].filter(peer => peer.ready).map(peer => peer.tail.toString('hex'))).size;
// The nodes `node` dialled itself and is talking to.
const dialled = node => [...node.peers.connections].filter(peer => peer.ready && peer.dialled !== undefined).length;

// A connection made by hand: says hello with `level`, then sends what the test wants and keeps what it gets.
async function byHand(port, { level = 2 | 0x80 } = {}) {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const got = [];
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
      const length = buffer.readUInt32BE(1);
      got.push({ type: buffer[0], body: Buffer.from(buffer.subarray(5, 5 + length)) });
      buffer = buffer.subarray(5 + length);
    }
  });
  socket.write(encodeMessage(TYPES.hello, concat(fromHex(newChain().tip.id), fromNumber(0n, 32), Buffer.from('NST'), [level], [1, 2, 3, 4])));
  const of = type => got.filter(message => message.type === type);
  return { socket, got, of, send: (type, body) => socket.write(encodeMessage(type, body)) };
}
// Waits until `check` is true and stays true for 200 ms, five times as long as these nodes wait between two dials.
async function lasting(check) {
  let since = null;
  await until(() => {
    since = check() ? since ?? Date.now() : null;
    return since !== null && Date.now() - since >= 200;
  });
}
const isDropped = hand => until(() => hand.socket.closed || hand.socket.destroyed || hand.socket.readableEnded);

test('node addresses travel as short lists, and a list that is not one is refused', () => {
  const nodes = [{ host: '203.0.113.7', port: 4200 }, { host: '', port: 4300 }, { host: '198.51.100.250', port: 65535 }];
  const bytes = encodeNodes(nodes);
  assert.equal(bytes.length, 1 + 11 + 2 + 1 + 2 + 1 + 14 + 2);
  assert.deepEqual(decodeNodes(Buffer.from(bytes)), nodes);
  assert.deepEqual(decodeNodes(Buffer.alloc(0)), []);
  const wrong = /wrong size|not one/;
  assert.throws(() => decodeNodes(Buffer.from(bytes.subarray(0, bytes.length - 1))), wrong); // cut off
  assert.throws(() => decodeNodes(Buffer.from(encodeNodes([{ host: '203.0.113.7', port: 0 }]))), /not one/); // no port
  assert.throws(() => decodeNodes(Buffer.from(encodeNodes([{ host: 'evil.example.org', port: 4200 }]))), /not one/); // a name, not an address
  assert.throws(() => decodeNodes(Buffer.from(encodeNodes(Array.from({ length: 33 }, (_, i) => ({ host: `203.0.113.${i}`, port: 4200 }))))), wrong); // too many
  assert.equal(decodeNodes(Buffer.from(encodeNodes(Array.from({ length: 32 }, (_, i) => ({ host: `203.0.113.${i}`, port: 4200 }))))).length, 32);
  for (const host of ['127.0.0.1', '10.1.2.3', '192.168.1.5', '172.16.0.1', '172.31.255.1', '169.254.1.1', '0.0.0.0', '::1']) assert.equal(isLocal(host), true, host);
  for (const host of ['203.0.113.7', '172.32.0.1', '8.8.8.8', '11.0.0.1']) assert.equal(isLocal(host), false, host);
});

test('nodes that only knew the seed find each other, and stay a network when the seed is gone', async t => {
  const start = starter(t);
  let seed = await start(4304, [], { open: true });
  mineMany(seed.chain, 3);
  const a = await start(4305, [4304], { open: true });
  const b = await start(4306, [4304], { open: true });
  const c = await start(4307, [4304]); // not open to others: it dials out only
  await until(same(seed, a, b, c));
  // Each has dialled the seed and found the open nodes through it. Nobody was given their addresses.
  // Between a and b one connection is enough: whichever dialled second found it was already talking to that node. When
  // both dialled at the very same moment, neither was second. Then both connections may stay, which does no harm, or both
  // may close, and the nodes dial again a little later. So this waits until the network is whole and stays so.
  // Known in 1.0.0. From 1.1.0 both nodes keep the same one of the two connections, by one rule.
  const whole = () => talksTo(a) === 3 && talksTo(b) === 3 && dialled(c) === 3 && [3, 4].includes(dialled(a) + dialled(b)); // the seed twice, and a link between the two, or one each
  await lasting(whole);
  assert.deepEqual(reached(c), [at(4304), at(4305), at(4306)]);
  // The seed checked the two open nodes by dialling them once, and kept one connection to each.
  await until(() => reached(seed).length === 2);
  assert.deepEqual(reached(seed), [at(4305), at(4306)]);
  assert.equal(seed.peers.count, 3);
  // Nobody can dial c, so nobody passes its address on.
  for (const node of [seed, a, b]) assert.ok(!node.peers.book.has(at(4307)), 'c is in no book');

  // The seed goes away. Before, each of these would now be alone.
  await seed.close();
  await until(() => [a, b, c].every(node => [...node.peers.connections].every(peer => peer.at !== at(4304))));
  await lasting(() => talksTo(a) === 2 && talksTo(b) === 2 && talksTo(c) === 2);
  mine(c.chain);
  await until(same(a, b, c));
  mine(a.chain);
  await until(same(a, b, c));
  assert.equal(a.chain.tip.height, 5);

  // And over a restart: a node that ran before finds the others from its own file, with no seed and no --peer.
  await c.close();
  const saved = JSON.parse(readFileSync(join(start.root, '4307', 'peers.json'), 'utf8'));
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.nodes.map(node => node.at).sort(), [at(4304), at(4305), at(4306)]);
  mine(a.chain);
  const back = await start(4307);
  await until(same(a, b, back));
  assert.equal(back.peers.dials.size, 0);
  await until(() => dialled(back) === 2); // a and b, both from the file
  // The seed comes back and is found again by the nodes that remember it.
  seed = await start(4304, [], { open: true });
  await until(same(seed, a, b, back), 30);
});

test('an address is only passed on by a node that reached it itself', async t => {
  const start = starter(t);
  const node = await start(4304, [], { open: true, banLoopback: true });
  const real = await start(4305, [4304], { open: true });
  await until(() => reached(node).length === 1);
  // Someone feeds it a list of addresses that lead nowhere.
  const liar = await byHand(4304);
  await until(() => node.peers.count === 2);
  const ports = new Set(); // free ones, so they really lead nowhere
  while (ports.size < 20) ports.add(await freePort());
  const made = [...ports].map(port => ({ host: '127.0.0.1', port }));
  liar.send(TYPES.nodes, encodeNodes(made));
  await until(() => node.peers.book.size >= 10);
  // Another node asks where nodes are: it hears of the real one only.
  const asker = await byHand(4304);
  await until(() => node.peers.count === 3);
  asker.send(TYPES.getNodes);
  await until(() => asker.of(TYPES.nodes).length === 1);
  assert.deepEqual(decodeNodes(asker.of(TYPES.nodes)[0].body), [{ host: '127.0.0.1', port: 4305 }]);
  // The made-up ones are tried, a few at a time, and dropped after three misses.
  await until(() => node.peers.book.size === 1, 30);
  assert.deepEqual([...node.peers.book.keys()], [at(4305)]);
  assert.equal(node.peers.bans.size, 0);
  assert.equal(real.peers.count, 1);
  // A list that is not one gets the sender dropped.
  liar.send(TYPES.nodes, Buffer.from(encodeNodes([{ host: 'not an address', port: 1 }])));
  await isDropped(liar);
  assert.ok(node.lines.some(line => /node address that is not one/.test(line)));
});

test('a node takes local addresses only from a local node, and its own address never', () => {
  const peers = new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, port: 4304, find: true });
  const list = encodeNodes([{ host: '203.0.113.7', port: 4200 }, { host: '192.168.1.9', port: 4200 }, { host: '127.0.0.1', port: 4304 }, { host: '', port: 4200 }, { host: '2001:db8::1', port: 4200 }]);
  const far = { socket: { remoteAddress: '198.51.100.20' } };
  peers.takeNodes(far, Buffer.from(list));
  assert.deepEqual([...peers.book.keys()], ['203.0.113.7:4200', '198.51.100.20:4200']); // the public one, and the sender's own
  assert.equal(far.claims, '198.51.100.20:4200');
  const near = { socket: { remoteAddress: '192.168.1.20' } };
  peers.takeNodes(near, Buffer.from(list));
  assert.deepEqual([...peers.book.keys()].sort(), ['192.168.1.20:4200', '192.168.1.9:4200', '198.51.100.20:4200', '203.0.113.7:4200']);
  assert.ok([...peers.book.values()].every(entry => entry.good === 0)); // heard of, not reached
  // One node can't fill the book: 256 an hour are taken from it, and the book holds 1,000.
  const many = index => Buffer.from(encodeNodes(Array.from({ length: 32 }, (_, i) => ({ host: `203.0.${index}.${i}`, port: 4200 }))));
  const flood = { socket: { remoteAddress: '198.51.100.21' } };
  for (let i = 0; i < 20; i++) peers.takeNodes(flood, many(i));
  assert.equal(peers.book.size, 4 + 256);
  for (let from = 0; from < 10; from++) {
    const other = { socket: { remoteAddress: `198.51.100.${30 + from}` } };
    for (let i = 0; i < 8; i++) peers.takeNodes(other, many(100 + from * 8 + i));
  }
  assert.equal(peers.book.size, 1000);
  // An address that worked is not pushed out by ones that never did.
  peers.know('203.0.113.99:4200', Date.now());
  assert.equal(peers.book.size, 1000);
  peers.takeNodes({ socket: { remoteAddress: '198.51.100.99' } }, many(250));
  assert.ok(peers.book.get('203.0.113.99:4200').good > 0);
  // A node that doesn't look for nodes takes none, but still refuses a list that is not one.
  const still = new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, port: 4304 });
  still.takeNodes(far, Buffer.from(list));
  assert.equal(still.book.size, 0);
  assert.throws(() => still.takeNodes(far, Buffer.from([200, 1, 2])), /wrong size/);
});

test('a node of an older version is never sent the new messages, and a node that looks for none sends none', async t => {
  const start = starter(t);
  const node = await start(4304, [], { open: true });
  const old = await byHand(4304, { level: 1 }); // 0.3.4 and 0.3.5
  const older = await byHand(4304, { level: 0 });
  const fresh = await byHand(4304);
  await until(() => node.peers.count === 3);
  await until(() => fresh.of(TYPES.getNodes).length >= 2); // asked when it joined, and again while the node wants more
  for (const hand of [old, older]) assert.ok(hand.got.every(message => message.type <= TYPES.about), `an old node got ${hand.got.map(message => message.type)}`);
  assert.equal(node.peers.count, 3);
  // Without `find` (a private setup, or --only-peers): it asks nobody and answers nobody.
  const quiet = await start(4305, [], { find: false });
  const hand = await byHand(4305);
  await until(() => quiet.peers.count === 1);
  hand.send(TYPES.getNodes);
  hand.send(TYPES.nodes, Buffer.from(encodeNodes([{ host: '127.0.0.1', port: 4399 }])));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(hand.of(TYPES.getNodes).length + hand.of(TYPES.nodes).length, 0);
  assert.equal(quiet.peers.book.size, 0);
  assert.equal(quiet.peers.count, 1);
  assert.throws(() => readFileSync(join(start.root, '4305', 'peers.json')), /ENOENT/);
});

test('a file of addresses that can not be read, or is old, is left aside', async t => {
  const start = starter(t);
  const folder = join(start.root, '4304');
  const first = await start(4304);
  await first.close();
  const now = Date.now();
  writeFileSync(join(folder, 'peers.json'), JSON.stringify({ version: 1, nodes: [{ at: '203.0.113.7:4200', good: now - 1000 }, { at: '203.0.113.8:4200', good: now - 20 * 24 * 60 * 60_000 }, { at: 'seed.example.org:4200', good: now }, { at: '203.0.113.9:4200', good: now + 60_000 }, { at: 'nonsense', good: now }] }));
  const peers = new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, port: 4304, find: true, file: join(folder, 'peers.json') });
  assert.deepEqual([...peers.book.keys()], ['203.0.113.7:4200']); // "nonsense" ended the reading: what came before is kept
  writeFileSync(join(folder, 'peers.json'), 'not json');
  assert.equal(new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, port: 4304, find: true, file: join(folder, 'peers.json') }).book.size, 0);
});

test('a node keeps one connection to a seed it also reached through its book, so it takes one of the seed\'s places', async t => {
  for (const links of ['off', 'prefer']) {
    const start = starter(t);
    const seed = await start(4304, [], { open: true, links });
    mineMany(seed.chain, 2);
    // A node that ran before: its file has the seed's address. It starts with no seed given, so it dials it from the book.
    await (await start(4305, [], { links })).close();
    writeFileSync(join(start.root, '4305', 'peers.json'), JSON.stringify({ version: 1, nodes: [{ at: at(4304), good: Date.now() - 1000 }] }));
    const node = await start(4305, [], { links });
    await until(() => [...node.peers.connections].some(peer => peer.ready && peer.once));
    // Then it dials the seed by its given address too, as it does after the seed restarts and the book was quicker.
    node.peers.dials.add(at(4304));
    node.peers.dial(at(4304));
    await until(() => [...node.peers.connections].some(peer => peer.ready && peer.dialled === at(4304) && !peer.once));
    await until(() => node.peers.connections.size === 1 && seed.peers.connections.size === 1);
    const [kept] = node.peers.connections;
    assert.equal(kept.once, false, `links ${links}: the connection kept is the one dialled again if it drops`);
    // And the book doesn't dial it a third time: its address is taken.
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(node.peers.connections.size, 1, `links ${links}`);
    mine(seed.chain);
    await until(same(seed, node));
    await node.close();
    await seed.close();
  }
});

// --- A whole block must fit in what waits for a slow node -----------------------------------------

test('a node that is sent a full 4 MB block and reads slowly is not dropped', async t => {
  const big = mainnetLike('Big blocks', 'nostra-test-big', NETWORKS.instant.startTime, { startWork: 1n, port: 4304, api: 4314 });
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network: big, folder: join(root, 'node'), port: 4304, links: 'off' });
  t.after(async () => {
    await node.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(node.peers.maxUnsent, 6_000_000);
  assert.equal(new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, port: 4398 }).maxUnsent, 4_000_000); // the testnet's 1 MB blocks: as before
  mineMany(node.chain, 4);
  // The node hands out whatever its store holds, so for this test every block it reads is a full one.
  const full = Buffer.alloc(4_000_000, 7);
  node.chain.store.read = () => full;
  const socket = connect(4304, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  socket.write(encodeMessage(TYPES.hello, concat(fromHex(node.chain.best[0].id), fromNumber(0n, 32), new Uint8Array(8))));
  await until(() => node.peers.count === 1);
  socket.pause(); // reads nothing for now
  for (let height = 1; height <= 4; height++) socket.write(encodeMessage(TYPES.getBlock, fromHex(node.chain.best[height].id)));
  const [peer] = [...node.peers.connections];
  await until(() => peer.socket.writableLength >= 3_000_000); // one block is waiting for the slow reader
  // Meanwhile the node has other things to say to it. With room for 4,000,000 bytes only, this ended the connection.
  for (let i = 0; i < 20; i++) node.peers.announce();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(peer.socket.destroyed, false, 'still connected');
  // It starts reading: all four blocks arrive, one after the other, and the announcements too.
  let bytes = 0;
  socket.on('data', chunk => { bytes += chunk.length; });
  socket.resume();
  await until(() => bytes >= 4 * (4_000_000 + 5) + 20 * 37, 30);
  assert.equal(node.peers.count, 1);
  socket.destroy();
});
