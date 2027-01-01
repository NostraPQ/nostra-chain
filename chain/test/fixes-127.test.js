// 1.2.7: fixes from private reports. No ports: one Peers object and connections made of plain objects, or a queue on a chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { encodeNodes, Peers, TYPES } from '../peers.js';
import { HELD_PER_SENDER, MAX_PER_SENDER, MIN_FEE, Queue } from '../queue.js';
import { Refused } from '../refused.js';
import { REWARD_WAIT } from '../rules.js';
import { balance, changeKeys, mine, mineMany, newChain, pay, person } from './helpers.js';

const [ana, ben, cat] = ['ana', 'ben', 'cat'].map(person);
const SEED = '203.0.113.7';
const peersFor = (options = {}) => new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, submit() {}, port: 4200, log: process.env.SHOW ? console.error : () => {}, find: true, ...options });
// A connection to `host` whose other side sends `bytes` and hangs up.
function answering(host, bytes) {
  const socket = new PassThrough();
  socket.remoteAddress = host;
  const from = new PassThrough();
  socket[Symbol.asyncIterator] = () => from[Symbol.asyncIterator]();
  from.end(bytes);
  return socket;
}
const SSH = Buffer.from('SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13\r\n');
const wrongFirst = Buffer.concat([Buffer.from([TYPES.tip]), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32)]); // a real message, but not a greeting

test('(1.2.7) a planted address with another service on it gets nobody banned: it is a missed dial', async () => {
  for (const said of [SSH, wrongFirst]) {
    const peers = peersFor();
    peers.know(`${SEED}:22`);
    for (let tries = 1; tries <= 3; tries++) {
      await peers.talk(answering(SEED, said), `${SEED}:22`, undefined, false, true);
      assert.equal(peers.banned(SEED), false, 'the honest node on that computer is not banned');
      assert.equal(peers.book.get(`${SEED}:22`)?.fails, tries < 3 ? tries : undefined);
    }
    assert.equal(peers.book.has(`${SEED}:22`), false, 'and the address is dropped after three tries');
  }
});

test('(1.2.7) a node that connects to us and breaks a rule is still banned, and so is one we were told to dial', async () => {
  const peers = peersFor({ peers: ['198.51.100.9:4200'] });
  await peers.talk(answering('198.51.100.8', SSH), undefined, '198.51.100.8');
  assert.equal(peers.banned('198.51.100.8'), true);
  await peers.talk(answering('198.51.100.9', SSH), '198.51.100.9:4200');
  assert.equal(peers.banned('198.51.100.9'), true);
});

test('(1.2.7) a try from the book never bans the home of a seed or a reserved node, also after a greeting', async () => {
  const peers = peersFor({ reserve: ['198.51.100.10'] });
  peers.reach({ socket: { remoteAddress: SEED }, dialled: `${SEED}:4200` }); // the seed answered as a node
  const greeting = who => Buffer.concat([Buffer.from([TYPES.hello, 0, 0, 0, 72]), Buffer.from(peers.chain.best[0].id, 'hex'), Buffer.alloc(32), Buffer.from('NST'), Buffer.from([0, 1, 2, 3, who])]);
  for (const [host, banned] of [[SEED, false], ['198.51.100.10', false], ['198.51.100.11', true]]) {
    const hello = greeting(Number(host.split('.')[3])), cheats = Buffer.concat([hello, hello]); // it says hello twice
    await peers.talk(answering(host, cheats), `${host}:9999`, undefined, false, true);
    assert.equal(peers.banned(host), banned, host);
  }
});

test('(1.2.7) one computer with many ports, or many claims, gets one place and no head start', () => {
  const peers = peersFor({ outbound: 8 });
  const dialled = [];
  peers.dial = to => {
    dialled.push(to);
    peers.connections.add({ socket: { remoteAddress: undefined }, dialled: to, once: true, ready: false }); // still connecting
  };
  for (let port = 5000; port < 5200; port++) peers.know(`198.51.100.66:${port}`);
  for (let i = 1; i <= 7; i++) peers.know(`203.0.113.${i}:4200`);
  for (let i = 0; i < 40; i++) peers.findMore();
  assert.equal(dialled.length, 8);
  assert.equal(dialled.filter(to => to.startsWith('198.51.100.66:')).length, 1);
  // A visitor that claims an address: it is one of the many, not the first.
  let first = 0;
  for (let round = 0; round < 300; round++) {
    const other = peersFor();
    other.dial = to => { if (to === '198.51.100.70:4200') first++; };
    for (let i = 1; i <= 9; i++) other.know(`203.0.113.${i}:4200`);
    other.know('198.51.100.70:4200');
    other.connections.add({ socket: { remoteAddress: '198.51.100.70' }, claims: '198.51.100.70:4200' });
    other.findMore();
  }
  assert.ok(first < 90, `about 30 of 300 expected, not all: ${first}`);
});

test('(1.2.7) connecting again starts no new count of the addresses taken from a home', () => {
  const peers = peersFor();
  let next = 0;
  const list = () => Buffer.from(encodeNodes(Array.from({ length: 32 }, () => ({ host: `8.${next >> 8 & 255}.${next++ & 255}.1`, port: 4200 }))));
  for (let connection = 0; connection < 5; connection++) {
    const peer = { socket: { remoteAddress: '198.51.100.21' } };
    for (let i = 0; i < 10; i++) peers.takeNodes(peer, list());
  }
  assert.equal(peers.book.size, 256);
  peers.takeNodes({ socket: { remoteAddress: '198.51.100.22' } }, list());
  assert.equal(peers.book.size, 288, 'another home has its own count');
});

test('(1.2.7) a visitor that proved nothing holds no place in the node count', () => {
  const peers = peersFor();
  const real = { about: { reward: ana.address, version: '1.2.7' }, ready: true, checked: true, socket: { remoteAddress: SEED } };
  const empty = { about: { reward: ben.address, version: '1.2.7' }, ready: true, checked: false, socket: { remoteAddress: SEED } };
  peers.caughtUp = peer => peer !== empty;
  peers.connections.add(empty).add(real);
  assert.deepEqual([...peers.counted().keys()], [ana.address]);
  // Two real ones on one home: still one, the first.
  peers.connections.add({ ...real, about: { reward: cat.address, version: '1.2.7' } });
  assert.deepEqual([...peers.counted().keys()], [ana.address]);
});

function setUp(options) {
  const chain = newChain();
  const queue = new Queue(chain, options);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  for (const who of [ana, ben]) mine(chain, { miner: who.address });
  mineMany(chain, REWARD_WAIT);
  return { chain, queue };
}
const send = (queue, bytes) => { try { queue.add(bytes); } catch (error) { if (!(error instanceof Refused)) throw error; return error; } return undefined; };

test('(1.2.7) a held payment that finds the queue full stays held, and goes in later', () => {
  const { chain, queue } = setUp({ maxSize: 2 });
  assert.ok(send(queue, pay(ana, cat, { nonce: 1n, fee: MIN_FEE })).held);
  send(queue, pay(ben, cat, { nonce: 0n, fee: MIN_FEE * 9n }));
  send(queue, pay(ana, cat, { nonce: 0n, fee: MIN_FEE * 9n }));
  assert.equal(queue.size, 2);
  assert.equal(queue.heldCount, 1, 'not dropped');
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.equal(queue.size, 1);
  assert.equal(queue.heldCount, 0);
});

test('(1.2.7) what no longer fits in line after a lost block is held, not dropped', () => {
  const { chain, queue } = setUp();
  const fork = chain.tip;
  for (let n = 0; n < MAX_PER_SENDER; n++) queue.add(pay(ana, cat, { nonce: BigInt(n), fee: MIN_FEE }));
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  const more = Math.min(4, HELD_PER_SENDER);
  for (let n = 0; n < more; n++) queue.add(pay(ana, cat, { nonce: BigInt(MAX_PER_SENDER + n), fee: MIN_FEE }));
  mine(chain, { parent: mine(chain, { parent: fork }) }); // the block is lost
  assert.equal(queue.size, MAX_PER_SENDER);
  assert.equal(queue.heldCount, more, 'the later ones wait');
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.equal(queue.size, more);
});

test('(1.2.7) a key change behind a payment survives a lost block', () => {
  const { chain, queue } = setUp();
  const fork = chain.tip;
  queue.add(pay(ana, cat, { fee: MIN_FEE }));
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  queue.add(changeKeys(ana, ben, { nonce: 1n, short: false }));
  mine(chain, { parent: mine(chain, { parent: fork }) });
  assert.equal(queue.size + queue.heldCount, 2);
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.equal([...queue.payments.values()][0]?.kind, 'keyChange');
});

test('(1.2.7) a payment behind one that expired is dropped with it, so sending it again pays once', () => {
  const { chain, queue } = setUp();
  queue.add(pay(ana, ben, { nonce: 0n, expires: chain.tip.height + 1, fee: MIN_FEE }));
  queue.add(pay(ana, cat, { nonce: 1n, amount: 777n, fee: MIN_FEE }));
  mine(chain); // without them: the first one is over
  assert.equal(queue.size + queue.heldCount, 0, 'nothing waits out of sight');
  queue.add(pay(ana, cat, { nonce: queue.nextNonce(ana.address), amount: 777n, fee: MIN_FEE }));
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.equal(balance(chain, cat), 777n);
});

test('(1.2.7) a payment refused for old keys goes in once a lost block undoes the key change', () => {
  const { chain, queue } = setUp();
  const fork = chain.tip;
  mine(chain, { payments: [changeKeys(ana, person('ana-next'), { nonce: 0n, short: false, fee: MIN_FEE })] });
  const old = pay(ana, cat, { nonce: 1n, fee: MIN_FEE });
  assert.ok(send(queue, old), 'its keys are old now');
  assert.ok(send(queue, old), 'and it is remembered');
  mine(chain, { parent: mine(chain, { parent: fork }) }); // the key change is undone
  queue.held.clear(); queue.payments.clear(); queue.lines.clear();
  assert.equal(send(queue, pay(ana, cat, { nonce: 0n, fee: MIN_FEE })), undefined);
  assert.equal(send(queue, old), undefined, 'good again');
  assert.equal(queue.size, 2);
});

test('(1.2.7) a node that does not mine checks the RandomX hash too, in a process of its own', async () => {
  const { randomxProblemApart } = await import('../randomx.js');
  const module = code => `data:text/javascript,${encodeURIComponent(code)}`;
  assert.equal(randomxProblemApart(), null, 'this system can hash');
  assert.equal(randomxProblemApart(module("export const randomxProblem = o => o.hash ? 'no JIT here' : null")), 'no JIT here', 'its reason is passed on');
  assert.match(randomxProblemApart(module("export const randomxProblem = () => process.kill(process.pid, 'SIGKILL')")), /could not run its test/, 'a crash is a warning, not the end of the node');
  assert.match(randomxProblemApart(module("export const randomxProblem = () => { throw new Error('x'); }")), /could not run its test/);
});
