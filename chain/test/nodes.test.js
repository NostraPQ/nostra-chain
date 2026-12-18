// The reward address a node announces, and the seed node's count of how long each has had a node up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber, toHex } from '../bytes.js';
import { startNode } from '../node.js';
import { NodeLog } from '../nodes.js';
import { decodeAbout, encodeAbout, encodeMessage, TYPES } from '../peers.js';
import { mineMany, network, newChain, person, until } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cleo = person('cleo');
const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
const FAST = { needed: 2, tick: 100, entryAfter: 1, checkEvery: 200 };

function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  const start = async (port, peers = [], options = {}) => {
    const node = await startNode({ network, folder: join(root, String(port)), port, peers, retry: 100, ...options });
    const { close } = node;
    node.close = () => (running.delete(node), close());
    running.add(node);
    return node;
  };
  start.root = root;
  return start;
}

// A connection made by hand. `mark`: what the last 8 bytes of its hello start with. It collects what it is sent.
async function byHand(port, { mark = new Uint8Array(4), about } = {}) {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const got = [];
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
      const length = buffer.readUInt32BE(1);
      got.push({ type: buffer[0], body: buffer.subarray(5, 5 + length) });
      buffer = buffer.subarray(5 + length);
    }
  });
  socket.write(encodeMessage(TYPES.hello, concat(fromHex(newChain().tip.id), fromNumber(0n, 32), mark, [1, 2, 3, 4])));
  if (about) socket.write(encodeMessage(TYPES.about, encodeAbout(about)));
  return { socket, got, types: () => got.map(message => message.type) };
}
const NEW = Buffer.from('NST\x01');

test('about: 36 bytes that carry the version, two flags and the reward address', () => {
  const bytes = encodeAbout({ version: '0.3.4', open: true, mining: false, reward: ana.address });
  assert.equal(bytes.length, 36);
  assert.deepEqual(decodeAbout(Buffer.from(bytes)), { version: '0.3.4', open: true, mining: false, reward: ana.address });
  assert.deepEqual(decodeAbout(Buffer.from(encodeAbout({ version: '1.2', mining: true }))), { version: '1.2.0', open: false, mining: true, reward: null });
  assert.throws(() => encodeAbout({ reward: '0xabc' }), /not a Nostra address/);
});

test('two new nodes tell each other their version and reward address', async t => {
  const start = starter(t);
  const a = await start(4304, [], { reward: ana.address, mine: undefined });
  const b = await start(4305, [4304]);
  await until(() => [...a.peers.connections].some(peer => peer.about) && [...b.peers.connections].some(peer => peer.about));
  const [seenByA] = [...a.peers.connections], [seenByB] = [...b.peers.connections];
  assert.deepEqual(seenByB.about, { version, open: false, mining: false, reward: ana.address });
  assert.deepEqual(seenByA.about, { version, open: false, mining: false, reward: null });
  assert.equal(seenByA.level, 3); // and both can set up a protected link (link.test.js), and mark one-time connections (peers.js)
  assert.equal(a.peers.unnamed, 1);
  assert.equal(b.peers.unnamed, 0);
});

test('a node of an older version is never sent the new message, and a newer one is', async t => {
  // Protected links are off here, so every message can be read by hand. With them on, a node that says level 2 or
  // more is expected to set one up first (link.test.js).
  const node = await starter(t)(4304, [], { reward: ana.address, links: 'off' });
  mineMany(node.chain, 3);
  const old = await byHand(4304); // versions up to 0.3.3 end their hello with 8 random bytes
  const almost = await byHand(4304, { mark: Buffer.from('NST\x00') }); // the mark, but level 0
  const newer = await byHand(4304, { mark: NEW });
  const later = await byHand(4304, { mark: Buffer.from('NST\x07') }); // a later version: a higher level
  await until(() => node.peers.count === 4);
  node.peers.announce();
  await until(() => [old, almost, newer, later].every(peer => peer.types().includes(TYPES.tip)));
  for (const peer of [old, almost]) assert.ok(peer.got.every(message => message.type >= 1 && message.type <= 7), `an old node got ${peer.types()}`);
  for (const peer of [newer, later]) {
    assert.equal(peer.types().filter(type => type === TYPES.about).length, 1);
    assert.equal(decodeAbout(peer.got.find(message => message.type === TYPES.about).body).reward, ana.address);
  }
  assert.equal(node.peers.count, 4, 'nobody was dropped');
});

test('a wrong about gets the sender dropped, and a second one is ignored', async t => {
  const node = await starter(t)(4304);
  const twice = await byHand(4304, { mark: NEW, about: { version: '0.3.4', reward: ana.address } });
  twice.socket.write(encodeMessage(TYPES.about, encodeAbout({ version: '9.9.9', reward: ben.address })));
  await until(() => [...node.peers.connections].some(peer => peer.about));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal([...node.peers.connections][0].about.reward, ana.address);
  assert.equal(node.peers.count, 1);
  for (const body of [new Uint8Array(35), new Uint8Array(37), new Uint8Array(0)]) {
    const bad = await byHand(4304, { mark: NEW });
    await until(() => node.peers.count === 2);
    bad.socket.write(encodeMessage(TYPES.about, body));
    await until(() => bad.socket.closed || bad.socket.destroyed || bad.socket.readableEnded);
    await until(() => node.peers.count === 1);
  }
});

test('the seed node counts a real node, and the count is on /api/nodes', async t => {
  const start = starter(t);
  const seed = await start(4304, [], { api: 4351, countNodes: FAST });
  mineMany(seed.chain, 10);
  const plainNode = await start(4305, [4304]); // no --reward
  const runner = await start(4306, [4304], { reward: ana.address, api: 4352 });
  const read = async (port = 4351) => (await fetch(`http://127.0.0.1:${port}/api/nodes`)).json();
  // The waiting looks at the count itself: the route takes 60 reads a minute from one visitor.
  await until(() => seed.nodes.view().qualified === 1);
  const view = await read();
  assert.deepEqual(view, JSON.parse(JSON.stringify(seed.nodes.view())));
  assert.equal(view.needed, 2);
  assert.equal(view.total, 1);
  assert.equal(view.online, 1);
  assert.equal(view.others, 1);
  const [row] = view.nodes;
  assert.deepEqual(Object.keys(row), ['address', 'version', 'firstSeen', 'lastSeen', 'seconds', 'hours', 'longest', 'online', 'qualified', 'qualifiedAt']);
  assert.equal(row.address, ana.address);
  assert.equal(row.version, version);
  assert.ok(row.seconds >= 2 && row.online && row.qualified && row.qualifiedAt >= row.firstSeen);
  // Nothing about the connection is in the answer or in the file.
  const file = readFileSync(join(start.root, '4304', 'nodes.json'), 'utf8');
  for (const text of [JSON.stringify(view), file]) assert.ok(!/127\.0\.0\.1|::1|4306|localhost/.test(text), text);
  assert.deepEqual(Object.keys(JSON.parse(file).nodes[ana.address]), ['firstSeen', 'lastSeen', 'seconds', 'longest', 'version', 'qualifiedAt']);
  assert.ok([...seed.peers.connections].every(peer => !peer.about?.reward || peer.checked === true));
  assert.equal(plainNode.peers.count, 1);

  // A node that doesn't count nodes has no such route.
  const other = await fetch('http://127.0.0.1:4352/api/nodes');
  assert.equal(other.status, 404);
  assert.match((await other.json()).error, /doesn't count nodes/);

  // The runner stops: its time stops too, and it shows as not online.
  await runner.close();
  await until(() => seed.nodes.view().online === 0);
  const stopped = (await read()).nodes[0].seconds;
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal((await read()).nodes[0].seconds, stopped);
  assert.equal((await read()).nodes[0].online, false);

  // The seed restarts: the time counted is still there, and it carries on when the runner is back.
  await seed.close();
  const again = await start(4304, [], { api: 4353, countNodes: FAST }); // another port: fetch would reuse the closed connection
  const kept = (await read(4353)).nodes[0];
  assert.deepEqual([kept.seconds, kept.online, kept.qualifiedAt], [stopped, false, row.qualifiedAt]);
  await start(4306, [4304], { reward: ana.address });
  await until(() => again.nodes.view().nodes[0].seconds > stopped);
  assert.equal(again.nodes.nodes.get(ana.address).qualifiedAt, row.qualifiedAt, 'the moment it reached the time needed is kept');

  // Too many reads in a minute are refused, and a limit above 1,000 rows is brought down to it.
  assert.equal((await fetch('http://127.0.0.1:4353/api/nodes?limit=5000')).status, 200);
  const codes = [];
  for (let i = 0; i < 62; i++) codes.push((await fetch('http://127.0.0.1:4353/api/nodes?limit=1')).status);
  assert.deepEqual([codes[0], codes.at(-1)], [200, 429]);
});

test('a script that says hello and announces an address is not counted', async t => {
  const logs = [];
  const seed = await starter(t)(4304, [], { countNodes: FAST, log: line => logs.push(line), patience: 1000 });
  mineMany(seed.chain, 10);
  const work = fromNumber(seed.chain.tip.work, 32);
  // It answers every request for a block with "I don't have it".
  const empty = await byHand(4304, { mark: NEW, about: { version: '0.3.4', reward: ana.address } });
  empty.socket.on('data', () => {
    for (const message of empty.got.splice(0)) if (message.type === TYPES.getBlock) empty.socket.write(encodeMessage(TYPES.block));
  });
  empty.socket.write(encodeMessage(TYPES.tip, work));
  const asked = () => [...seed.peers.connections].find(peer => peer.about?.reward === ana.address);
  await until(() => asked()?.checked === false);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(seed.peers.counted().size, 0);
  assert.equal(seed.peers.count, 1, 'a wrong answer stops the count, but is no reason to drop the node');
  // It answers with another block than the one asked for.
  const wrong = await byHand(4304, { mark: NEW, about: { version: '0.3.4', reward: ben.address } });
  const other = seed.chain.store.read(seed.chain.best[1].place);
  wrong.socket.on('data', () => {
    for (const message of wrong.got.splice(0)) if (message.type === TYPES.getBlock) wrong.socket.write(encodeMessage(TYPES.block, toHex(message.body) === seed.chain.best[1].id ? seed.chain.store.read(seed.chain.best[2].place) : other));
  });
  wrong.socket.write(encodeMessage(TYPES.tip, work));
  await until(() => [...seed.peers.connections].find(peer => peer.about?.reward === ben.address)?.checked === false);
  // It never answers: the connection is closed.
  const silent = await byHand(4304, { mark: NEW, about: { version: '0.3.4', reward: cleo.address } });
  silent.socket.write(encodeMessage(TYPES.tip, work));
  await until(() => silent.socket.closed || silent.socket.destroyed || silent.socket.readableEnded);
  // It says its chain is far behind: it isn't asked at all.
  const behind = await byHand(4304, { mark: NEW, about: { version: '0.3.4', reward: cleo.address } });
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.ok(!behind.types().includes(TYPES.getBlock));
  assert.equal(seed.peers.counted().size, 0);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(seed.nodes.nodes.size, 0);
  assert.deepEqual(logs.filter(line => /Banned|unexpected/.test(line)), []);
});

test('one home counts for one reward address at a time', async t => {
  const start = starter(t);
  const seed = await start(4304, [], { countNodes: FAST, oneLocal: true }); // this computer is held to the rule too
  mineMany(seed.chain, 10);
  await start(4305, [4304], { reward: ana.address });
  await until(() => seed.peers.counted().has(ana.address));
  await start(4306, [4304], { reward: ben.address });
  const third = await start(4307, [4304], { reward: ana.address });
  await until(() => [...seed.peers.connections].filter(peer => peer.checked).length === 3);
  assert.deepEqual([...seed.peers.counted().keys()], [ana.address]);
  await third.close();

  // Without the rule for this computer, as on a local network, both count.
  const free = await start(4308, [], { countNodes: FAST });
  mineMany(free.chain, 10);
  await start(4309, [4308], { reward: ana.address });
  await start(4310, [4308], { reward: ben.address });
  await until(() => free.peers.counted().size === 2);
});

// The count alone, with a clock and a list of nodes the test controls.
function counter(t, options = {}) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const world = { time: 1_800_000_000_000, up: new Map(), unnamed: 0, logs: [], folder, file: join(folder, 'nodes.json') };
  world.open = () => new NodeLog({ peers: { counted: () => new Map(world.up), get unnamed() { return world.unnamed; } }, file: world.file, log: line => world.logs.push(line), now: () => world.time, needed: 3600, tick: 60_000, entryAfter: 600, ...options });
  world.log = world.open();
  world.minutes = count => {
    for (let i = 0; i < count; i++) {
      world.time += 60_000;
      world.log.count();
    }
  };
  return world;
}

test('time is counted by the minute, as a total, and a line is made after ten minutes', async t => {
  const world = counter(t);
  const { log } = world;
  world.up.set(ana.address, '0.3.4');
  world.minutes(10); // seen at the first count, so 9 minutes counted
  assert.equal(log.nodes.size, 0);
  assert.equal(log.view().total, 0);
  world.minutes(1);
  assert.deepEqual(log.nodes.get(ana.address), { firstSeen: 1_800_000_060, lastSeen: 1_800_000_660, seconds: 600, longest: 600, version: '0.3.4', qualifiedAt: null });
  world.minutes(20);
  world.up.clear(); // off for an hour
  world.minutes(60);
  assert.equal(log.nodes.get(ana.address).seconds, 1800);
  assert.equal(log.view().nodes[0].online, false);
  world.up.set(ana.address, '0.3.5');
  world.minutes(31); // back: the first count only sees it again
  const line = log.nodes.get(ana.address);
  assert.equal(line.seconds, 3600);
  assert.equal(line.longest, 1800);
  assert.equal(line.version, '0.3.5');
  assert.equal(line.qualifiedAt, Math.floor(world.time / 1000));
  world.minutes(5);
  assert.equal(log.nodes.get(ana.address).qualifiedAt, line.qualifiedAt);
  assert.deepEqual(log.view().nodes[0], { address: ana.address, version: '0.3.5', firstSeen: 1_800_000_060, lastSeen: Math.floor(world.time / 1000), seconds: 3900, hours: 1, longest: 2100, online: true, qualified: true, qualifiedAt: line.qualifiedAt });
});

test('with a start time, nothing counts before it and a node already up counts from the start itself', async t => {
  const from = 1_800_000_000_000 + 30 * 60_000 + 20_000; // half an hour ahead, 20 seconds past a count
  const world = counter(t, { from });
  const { log } = world;
  world.up.set(ana.address, '0.3.4');
  world.minutes(30); // all before the start
  assert.equal(log.nodes.size, 0);
  assert.equal(log.waiting.size, 0);
  assert.deepEqual({ ...log.view(), updated: 0 }, { updated: 0, needed: 3600, from: from / 1000, online: 0, others: 0, total: 0, qualified: 0, nodes: [] });
  assert.equal(JSON.parse(readFileSync(world.file, 'utf8')).version, 1);
  world.minutes(1); // the first count after the start: 40 of its 60 seconds are after it
  assert.deepEqual(log.waiting.get(ana.address), { firstSeen: 1_800_001_860, seconds: 40 });
  world.up.set(ben.address, '0.3.4'); // comes ten minutes after the start
  world.minutes(10);
  assert.deepEqual(log.nodes.get(ana.address), { firstSeen: 1_800_001_860, lastSeen: 1_800_002_460, seconds: 640, longest: 640, version: '0.3.4', qualifiedAt: null });
  assert.equal(log.nodes.has(ben.address), false);
  world.minutes(1);
  assert.equal(log.nodes.get(ben.address).seconds, 600);
  world.log = world.open(); // a restart with the same start time, now in the past, changes nothing
  world.minutes(2);
  assert.equal(world.log.nodes.get(ana.address).seconds, 700 + 60);
  assert.equal(counter(t).log.view().from, null);
});

test('a node that comes and goes before ten minutes gets no line, and lost time is not made up', async t => {
  const world = counter(t);
  world.up.set(ana.address, '0.3.4');
  world.minutes(8);
  world.up.clear();
  world.minutes(1);
  world.up.set(ana.address, '0.3.4');
  world.minutes(8);
  assert.equal(world.log.nodes.size, 0);
  world.minutes(3);
  assert.equal(world.log.nodes.get(ana.address).seconds, 600);
  // The computer slept for a day: at most two minutes are counted for it.
  world.time += 24 * 60 * 60_000;
  world.log.count();
  assert.equal(world.log.nodes.get(ana.address).seconds, 720);
});

test('the count is saved each minute and read again, and an unreadable file is put aside', async t => {
  const world = counter(t);
  world.up.set(ana.address, '0.3.4').set(ben.address, '0.3.4');
  world.minutes(30);
  const saved = readFileSync(world.file, 'utf8');
  assert.deepEqual(readdirSync(world.folder), ['nodes.json']);
  const again = world.open();
  assert.deepEqual(again.nodes, world.log.nodes);
  assert.equal(again.view().online, 0);
  again.close();
  assert.equal(readFileSync(world.file, 'utf8'), saved);

  writeFileSync(world.file, saved.slice(0, 80)); // cut off
  const empty = world.open();
  assert.equal(empty.nodes.size, 0);
  assert.match(world.logs.join('\n'), /couldn't be read/);
  const aside = readdirSync(world.folder).find(name => name.startsWith('nodes.json.unreadable-'));
  assert.equal(readFileSync(join(world.folder, aside), 'utf8'), saved.slice(0, 80));
  assert.ok(!existsSync(world.file));

  writeFileSync(world.file, JSON.stringify({ version: 1, updated: 1, nodes: { [ana.address]: { firstSeen: 1, lastSeen: 2, seconds: 'many', longest: 0, version: '0.3.4' } } }));
  assert.equal(world.open().nodes.size, 0);
});

test('the file has a limit, and lines that counted little and were not seen for a week make room', async t => {
  const world = counter(t, { maxNodes: 2 });
  world.up.set(ana.address, '0.3.4').set(ben.address, '0.3.4');
  world.minutes(11);
  assert.equal(world.log.nodes.size, 2);
  world.up.set(cleo.address, '0.3.4');
  world.minutes(30);
  assert.ok(!world.log.nodes.has(cleo.address), 'no room');
  world.up.delete(ana.address); // 40 minutes counted, then gone
  world.time += 8 * 24 * 60 * 60_000;
  world.minutes(12);
  assert.deepEqual([...world.log.nodes.keys()].sort(), [ben.address, cleo.address].sort());
});

test('the list puts those who reached the time first, in the order they reached it', async t => {
  const world = counter(t, { needed: 1200 });
  world.up.set(ben.address, '0.3.4');
  world.minutes(5);
  world.up.set(ana.address, '0.3.4');
  world.minutes(11);
  world.up.set(cleo.address, '0.3.4');
  world.minutes(15);
  world.unnamed = 4;
  const view = world.log.view();
  assert.deepEqual(view.nodes.map(row => [row.address, row.qualified]), [[ben.address, true], [ana.address, true], [cleo.address, false]]);
  assert.ok(view.nodes[0].qualifiedAt < view.nodes[1].qualifiedAt);
  assert.deepEqual([view.total, view.qualified, view.online, view.others, view.needed], [3, 2, 3, 4, 1200]);
  assert.equal(world.log.view(1).nodes.length, 1);
  assert.equal(world.log.view(1).total, 3);
});
