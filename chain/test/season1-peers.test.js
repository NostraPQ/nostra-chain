// 1.2.3: two fixes (a node connecting again and again got the whole waiting list each time, and restarted the
// miner's job; and a copied greeting tail made a node close its own connection to another node). No ports: one Peers
// object and connections made of plain objects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Peers, TYPES } from '../peers.js';
import { newChain } from './helpers.js';

const socket = () => ({ destroyed: false, writes: [], writableLength: 0, destroy() { this.destroyed = true; }, write(bytes) { this.writes.push(bytes); } });
const peersFor = (options = {}) => new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, submit() {}, port: 0, log: () => {}, ...options });
const tail = Buffer.from('4e53540311223344', 'hex'); // another node's greeting tail, as anyone can copy it

test('(1.2.3) a public node takes at most 20 new connections a minute from one home, 120 from the onion service', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const open = peersFor({ open: true });
  for (let i = 0; i < 20; i++) assert.equal(open.arrive('203.0.113.7', open.newPerMinute), true);
  assert.equal(open.arrive('203.0.113.7', open.newPerMinute), false, 'the 21st in a minute is refused');
  assert.equal(open.arrive('198.51.100.1', open.newPerMinute), true, 'another home is not affected');
  for (let i = 0; i < 119; i++) assert.equal(open.arrive('127.0.0.1', open.onionNewPerMinute), true);
  assert.equal(open.arrive('127.0.0.1', open.onionNewPerMinute), true);
  assert.equal(open.arrive('127.0.0.1', open.onionNewPerMinute), false);
  t.mock.timers.tick(60_001);
  assert.equal(open.arrive('203.0.113.7', open.newPerMinute), true, 'a minute later it may again');
  // A node that isn't public has no such limit (tests and local setups reconnect freely).
  const closed = peersFor();
  for (let i = 0; i < 100; i++) assert.equal(closed.arrive('203.0.113.7', closed.newPerMinute), true);
});

test('(1.2.3) a fresh node gets at most 256 KB of waiting payments at once, the rest after 20 s; the miner hears at most once a second', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000_000 });
  const waiting = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, bytes: new Uint8Array(100_000).fill(1) }));
  let told = 0;
  const peers = peersFor({ queue: { all: () => waiting, get: () => true, room: 1e6 }, onPeers: () => { told++; } });
  peers.chain.alone = false; // caught up (from 1.2.4 a node that is still catching up passes nothing on)
  const fresh = () => {
    const peer = { socket: socket(), level: 0, work: 0n, ready: false };
    peers.connections.add(peer);
    peers.welcome(peer);
    return peer;
  };
  const paymentsTo = peer => peer.socket.writes.filter(bytes => bytes[0] === TYPES.payment).length; // encodeMessage: the type comes first
  const first = fresh();
  assert.equal(paymentsTo(first), 2, '2 of 100 KB fit in 256 KB');
  for (let i = 0; i < 9; i++) fresh(); // ten connections in a moment
  assert.equal(told, 1, 'the miner heard once');
  t.mock.timers.tick(1000);
  assert.equal(told, 2, 'and once more for the rest, a second later');
  t.mock.timers.tick(19_000);
  assert.equal(paymentsTo(first), 10, 'the rest once it stayed 20 s');
  const gone = fresh();
  peers.connections.delete(gone); // it left before 20 s: nothing more is sent to it
  t.mock.timers.tick(20_000);
  assert.equal(paymentsTo(gone), 2);
});

test('(1.2.3) a copied greeting tail no longer closes a node\'s own connection to the node it names', () => {
  // Over protected links: the book connection to that node proved its node key; the copy proved another key, or none yet.
  const peers = peersFor();
  const book = { socket: socket(), dialled: '192.0.2.10:4200', once: true, tail, level: 3, ready: true, link: {}, node: 'the real node' };
  peers.connections.add(book);
  const liar = { socket: socket(), dialled: undefined, tail, level: 3, saidOnce: false, link: {}, node: 'the liar' };
  peers.connections.add(liar);
  assert.equal(peers.closeTwins(liar), false);
  assert.equal(book.socket.destroyed, false, 'another node key is another node');
  const plain = { socket: socket(), dialled: undefined, tail, level: 3, saidOnce: false };
  peers.connections.add(plain);
  assert.equal(peers.closeTwins(plain), false);
  assert.equal(book.socket.destroyed, false, 'a plain connection is not the twin of one over a link');
  // The real node, proven, dialling back from a seed list: one connection is enough, and the book's closes, as before.
  const real = { socket: socket(), dialled: undefined, tail, level: 3, saidOnce: false, link: {}, node: 'the real node' };
  peers.connections.add(real);
  assert.equal(peers.closeTwins(real), false);
  assert.equal(book.socket.destroyed, true, 'the same node key: the book connection is the spare');
});

test('(1.2.3) without links, a plain connection this node didn\'t dial never closes one already here', () => {
  const peers = peersFor({ links: 'off' });
  const book = { socket: socket(), dialled: '192.0.2.10:4200', once: true, tail, level: 3, ready: true };
  peers.connections.add(book);
  const copy = { socket: socket(), dialled: undefined, tail, level: 3, saidOnce: false };
  peers.connections.add(copy);
  assert.equal(peers.closeTwins(copy), false);
  assert.equal(book.socket.destroyed, false, 'both stay: only its word says it is that node');
  assert.equal(copy.socket.destroyed, false);
  // Two connections this node dialled itself to one node still become one, as before: the book's closes.
  const seedDial = { socket: socket(), dialled: '192.0.2.10:4200', once: false, tail, level: 3 };
  peers.connections.add(seedDial);
  assert.equal(peers.closeTwins(seedDial), false);
  assert.equal(book.socket.destroyed, true);
});
