// The bridge rule inside a real node (bridge/build/node, made by make-node.mjs from chain-next). Test names carry
// the ids in bridge/THREATS.md (N01 … N06). Every signature here is real.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { concat, fromHex } from '../bytes.js';
import { Chain } from '../chain.js';
import { startNode } from '../node.js';
import { encodeMessage, TYPES } from '../peers.js';
import { Queue } from '../queue.js';
import { Refused } from '../refused.js';
import { NETWORKS } from '../rules.js';
import { Stats } from '../stats.js';
import { balance, freePort, makeBlock, memoryStore, mine, mineMany, pay, person, until } from './helpers.js';
import { N, PAUSE, RESUME, control, entry, release, stopSigning, testBridge, testNetwork } from './bridge-kit.js';

after(stopSigning);

// The quick test network, with mainnet's reserve and a bridge from block 3. `wait` 3 so a reorg can reach a payment.
const net = testNetwork(testBridge({ from: 3, wait: 3 }));
const two = [entry('alice', 500n * N), entry('bob', 50n * N)];
const who = name => ({ address: entry(name, 1n).to });

async function api(port, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, json: await response.json() };
}

function temp(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('N01 a release sent to the API goes into a block, is paid after the wait, and the books show it', async t => {
  const root = temp(t);
  const port = await freePort();
  const node = await startNode({ network: net, folder: join(root, 'a'), port: await freePort(), api: port });
  t.after(() => node.close());
  mineMany(node.chain, 3);
  const bytes = await release(net, 0, two);
  const sent = await api(port, 'bridge', { item: Buffer.from(bytes).toString('hex') });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  // A bridge item isn't a payment: /api/bridge shows it, the payment routes don't.
  for (const path of [`payments/${sent.json.id}`, `signed/${sent.json.id}`]) assert.equal((await api(port, path)).status, 404, path);
  const again = await api(port, 'bridge', { item: Buffer.from(bytes).toString('hex') });
  assert.equal(again.status, 400);
  mine(node.chain, { payments: node.queue.pick().map(item => item.bytes) });
  const releasedAt = node.chain.tip.height;
  let view = (await api(port, 'bridge')).json;
  assert.equal(view.next, '2');
  assert.equal(view.pending.length, 1);
  assert.equal(view.reserve.pending, String(550n * N));
  assert.equal(balance(node.chain, who('alice')), 0n);
  mineMany(node.chain, 2);
  assert.equal(balance(node.chain, who('alice')), 0n, 'not before the wait');
  mine(node.chain);
  assert.equal(node.chain.tip.height, releasedAt + 3);
  assert.equal(balance(node.chain, who('alice')), 500n * N);
  assert.equal(balance(node.chain, who('bob')), 50n * N);
  // The text for people says which rule issues from the reserve.
  assert.match((await api(port, 'network')).json.reserve, /no address and no keys\. Only the bridge rule issues from it, from block 3$/);
  const supply = (await api(port, 'supply')).json;
  assert.deepEqual(supply.reserve, { set: String(500_000_000n * N), claimed: String(550n * N), pending: '0', left: String(500_000_000n * N - 550n * N), voided: '0' });
  // What holders were paid circulates too: `circulating` is every balance added up, to the unit.
  assert.equal(BigInt(supply.circulating), [...node.chain.accounts.values()].reduce((sum, account) => sum + account.balance, 0n));
  view = (await api(port, 'bridge')).json;
  assert.equal(view.credited, '2');
  const releases = (await api(port, 'bridge/releases')).json;
  assert.deepEqual(releases.batches[0].entries.map(e => e.status), ['paid', 'paid']);
  assert.deepEqual(releases.batches[0].signers, [0, 1, 2, 3, 4]);
  // Each read walks the bridge's log: 60 a minute for a visitor, like the other heavy reads.
  for (let i = 1; i < 60; i++) assert.equal((await api(port, 'bridge/releases')).status, 200);
  assert.equal((await api(port, 'bridge/releases')).status, 429);
  // The holder can spend it: Alice's address here has no keys, so pay from a real test person instead.
  const anaNet = person('ana');
  const ana = await release(net, 2, [{ to: anaNet.address, amount: 1000n * N }], { by: [2, 3, 4, 5, 6] });
  node.submit(ana);
  mine(node.chain, { payments: node.queue.pick().map(item => item.bytes) });
  mineMany(node.chain, 3);
  assert.equal(balance(node.chain, anaNet), 1000n * N);
  node.submit(pay(anaNet, who('carol'), { amount: 10n * N, fee: 2_000_000n, on: net }));
  mine(node.chain, { payments: node.queue.pick().map(item => item.bytes) });
  assert.equal(balance(node.chain, who('carol')), 10n * N);
});

test('N02 a reorg undoes releases and payouts exactly, and the release comes back to the queue', async () => {
  const chain = new Chain({ network: net, store: memoryStore() });
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mineMany(chain, 3);
  const fork = chain.tip;
  const before = { bridge: chain.bridge, log: chain.bridgeLog.length };
  queue.add(await release(net, 0, two));
  mine(chain, { payments: queue.pick().map(item => item.bytes) });
  mineMany(chain, 3); // paid
  assert.equal(balance(chain, who('alice')), 500n * N);
  assert.equal(chain.bridge.credited, 2n);
  // 1.2.4: the payout is in the explorer's balance chart, and goes with the block that paid it.
  const stats = new Stats(chain);
  assert.deepEqual(chain.bridgeCredits.get(who('alice').address), [{ height: chain.tip.height, amount: 500n * N }]);
  assert.equal(stats.balances(who('alice').address).at(-1).balance, String(500n * N));
  assert.equal(queue.bridgeItems.size, 0);
  // A branch with more work and no release replaces those 4 blocks.
  let parent = fork;
  for (let i = 0; i < 5; i++) parent = chain.add(makeBlock(chain, { parent, miner: person('other').address }));
  assert.equal(chain.tip, parent);
  assert.equal(balance(chain, who('alice')), 0n, 'the payout is undone');
  assert.equal(chain.bridgeCredits.has(who('alice').address), false, 'and its record (1.2.4)');
  assert.deepEqual(stats.balances(who('alice').address), []);
  assert.equal(chain.bridge.credited, 0n);
  assert.equal(chain.bridge.next, 0n);
  assert.equal(chain.bridgeLog.length, before.log);
  assert.deepEqual({ ...chain.bridge, recent: [], pending: [] }, { ...before.bridge, recent: [], pending: [] });
  assert.equal(queue.bridgeItems.size, 1, 'the release waits again');
  mine(chain, { payments: queue.pick().map(item => item.bytes) });
  mineMany(chain, 3);
  assert.equal(balance(chain, who('alice')), 500n * N, 'and is paid on the new branch, once');
  assert.equal(chain.bridge.claimed, 550n * N);
});

test('N03 the queue: out of turn waits outside, bad signatures count as cheating, items in order go first', async () => {
  const chain = new Chain({ network: net, store: memoryStore() });
  const queue = new Queue(chain);
  mineMany(chain, 3);
  const second = await release(net, 2, [entry('carol', 70n * N)]);
  assert.throws(() => queue.add(second), error => error instanceof Refused && !error.cheat && /next lock/.test(error.message));
  const forged = Uint8Array.from(await release(net, 0, two));
  forged[forged.length - 1] ^= 1;
  assert.throws(() => queue.add(forged), error => error instanceof Refused && error.cheat && error.badSignature);
  const first = await release(net, 0, two);
  queue.add(first);
  queue.add(second); // valid after the first
  assert.deepEqual(queue.pick().map(item => item.first), [0n, 2n]);
  mine(chain, { payments: queue.pick().map(item => item.bytes) });
  assert.equal(chain.bridge.next, 3n);
});

test('N03b the queue keeps bridge items apart from payments, and puts them first', async () => {
  const chain = new Chain({ network: net, store: memoryStore() });
  const queue = new Queue(chain);
  const ana = person('ana');
  mine(chain, { miner: ana.address });
  mineMany(chain, 25);
  queue.add(pay(ana, who('dan'), { fee: 2_000_000n, on: net }));
  queue.add(await release(net, 0, two));
  const picked = queue.pick();
  assert.deepEqual(picked.map(item => item.kind), ['bridgeRelease', 'payment']);
  mine(chain, { payments: picked.map(item => item.bytes) });
  assert.equal(chain.bridge.next, 2n);
  assert.equal(balance(chain, who('dan')), 100n);
});

test('N04 a block with a bad release is refused', async () => {
  const chain = new Chain({ network: net, store: memoryStore() });
  mineMany(chain, 3);
  const forged = Uint8Array.from(await release(net, 0, two));
  forged[200] ^= 1; // inside the first signature
  assert.throws(() => mine(chain, { payments: [forged] }), error => error instanceof Refused && error.cheat);
  const height = chain.tip.height;
  const ahead = await release(net, 5, two);
  assert.throws(() => mine(chain, { payments: [ahead] }), error => error instanceof Refused && error.cheat && /next lock/.test(error.message));
  const pauseTwice = await control(net, PAUSE, 0);
  mine(chain, { payments: [pauseTwice] });
  assert.equal(chain.bridge.paused, true);
  assert.throws(() => mine(chain, { payments: [pauseTwice] }), error => error instanceof Refused);
  assert.equal(chain.tip.height, height + 1);
});

test('N05 before the bridge starts, and on networks without one, bridge items are refused; payments go on', async () => {
  const chain = new Chain({ network: net, store: memoryStore() });
  mine(chain);
  const early = await release(net, 0, two);
  assert.throws(() => mine(chain, { payments: [early] }), error => error instanceof Refused && /not on yet/.test(error.message));
  const plain = new Chain({ network: NETWORKS.instant, store: memoryStore() });
  mine(plain);
  assert.throws(() => mine(plain, { payments: [early] }), error => error instanceof Refused && error.cheat);
  assert.throws(() => new Queue(plain).add(early), error => error instanceof Refused && error.cheat);
  const ana = person('ana');
  mine(plain, { miner: ana.address });
  mineMany(plain, 25);
  mine(plain, { payments: [pay(ana, who('dan'))] });
  assert.equal(balance(plain, who('dan')), 100n);
});

test('N06 a release travels from node to node (over the protected links) and the other node mines it', async t => {
  const root = temp(t);
  const portA = await freePort();
  const portB = await freePort();
  const a = await startNode({ network: net, folder: join(root, 'a'), port: portA, retry: 100 });
  const b = await startNode({ network: net, folder: join(root, 'b'), port: portB, peers: [portA], retry: 100 });
  t.after(async () => { await a.close(); await b.close(); });
  mineMany(a.chain, 3);
  await until(() => b.chain.tip.id === a.chain.tip.id);
  a.submit(await release(net, 0, two));
  await until(() => b.queue.bridgeItems.size === 1);
  mine(b.chain, { payments: b.queue.pick().map(item => item.bytes) });
  await until(() => a.chain.tip.id === b.chain.tip.id);
  assert.equal(a.chain.bridge.next, 2n);
  assert.equal(a.queue.bridgeItems.size, 0);
});

// A node from before 1.1.0 (hello level 2 or lower) takes a bridge item for a payment message that is too big, and bans
// the node that sent it. So it is never sent one, neither when it arrives nor when it connects later. Payments still go.
test('N06b a node from before 1.1.0 is never sent a bridge item; payments still go to it', async t => {
  const root = temp(t);
  const port = await freePort();
  const a = await startNode({ network: net, folder: join(root, 'a'), port });
  t.after(() => a.close());
  const ana = person('ana');
  mine(a.chain, { miner: ana.address });
  mineMany(a.chain, 25);
  // An older node: the mark, level 2, and "no protected links", so its talk stays plain and can be read here.
  async function older() {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    await once(socket, 'connect');
    const got = [];
    let data = Buffer.alloc(0);
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 5 && data.length >= 5 + data.readUInt32BE(1)) {
        const length = data.readUInt32BE(1);
        got.push({ type: data[0], first: data[5] });
        data = data.subarray(5 + length);
      }
    });
    socket.write(encodeMessage(TYPES.hello, concat(fromHex(a.chain.best[0].id), new Uint8Array(32), Buffer.from('NST'), [0x80 | 2], new Uint8Array(4))));
    t.after(() => socket.destroy());
    return got;
  }
  const before = await older();
  await until(() => [...a.peers.connections].some(peer => peer.ready));
  a.submit(await release(net, 0, two)); // a bridge item: never to `before`
  a.submit(pay(ana, who('dan'), { fee: 2_000_000n, on: net })); // a payment: sent after it, so it proves the item wasn't
  const later = await older(); // connects while both wait in the queue
  const payments = got => got.filter(message => message.type === TYPES.payment).map(message => message.first);
  await until(() => payments(before).length && payments(later).length);
  assert.deepEqual(payments(before), [1]); // form 1: Ana's first payment, with her keys
  assert.deepEqual(payments(later), [1]);
  assert.equal(a.queue.bridgeItems.size, 1);
});

// End to end in a node: after a resume voids a batch, its old bytes can't come back,
// neither through the queue nor in a block. The true lock, signed again in the new epoch, goes in.
test('N07 a voided batch re-sent after the resume is refused by the queue and in a block', async () => {
  const chain = new Chain({ network: net, store: memoryStore() });
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mineMany(chain, 3);
  const thief = await release(net, 0, [entry('thief', 500_000n * N)]);
  queue.add(thief);
  mine(chain, { payments: queue.pick().map(item => item.bytes) });
  mine(chain, { payments: [await control(net, PAUSE, 0)] });
  mine(chain, { payments: [await control(net, RESUME, 1, { voidFrom: 0n })] });
  assert.equal(chain.bridge.next, 0n);
  assert.equal(chain.bridge.voided, 500_000n * N);
  assert.throws(() => queue.add(thief), error => error instanceof Refused && !error.cheat && /epoch/.test(error.message));
  assert.throws(() => mine(chain, { payments: [thief] }), error => error instanceof Refused && /epoch/.test(error.message));
  mineMany(chain, 40);
  assert.equal(balance(chain, who('thief')), 0n);
  queue.add(await release(net, 0, [entry('alice', 500n * N)], { epoch: 2 }));
  mine(chain, { payments: queue.pick().map(item => item.bytes) });
  mineMany(chain, 3);
  assert.equal(balance(chain, who('alice')), 500n * N);
});

test('N08 (1.2.0) a bridge that starts paused: no release goes in a block until the opening resume, which sets the first lock; a reorg undoes it', async () => {
  const late = testNetwork(testBridge({ from: 3, wait: 3, startPaused: true, firstLock: 10n }));
  const chain = new Chain({ network: late, store: memoryStore() });
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mineMany(chain, 4);
  assert.deepEqual([chain.bridge.paused, chain.bridge.next], [true, 10n]);
  // While paused, the queue refuses a release, and a block holding one is invalid.
  const early = await release(late, 10, two);
  assert.throws(() => queue.add(early), error => error instanceof Refused && /paused/.test(error.message));
  assert.throws(() => mine(chain, { payments: [early] }), error => error instanceof Refused && /paused/.test(error.message));
  assert.equal(chain.tip.height, 4);
  const fork = chain.tip;
  // The opening resume, signed by 5 of the 7 test signers, starts releases at lock 12.
  queue.add(await control(late, RESUME, 0, { voidFrom: 12n }));
  mine(chain, { payments: queue.pick().map(item => item.bytes) });
  assert.deepEqual([chain.bridge.paused, chain.bridge.next, chain.bridge.credited, chain.bridge.controls], [false, 12n, 12n, 1]);
  queue.add(await release(late, 12, two, { epoch: 1 }));
  mine(chain, { payments: queue.pick().map(item => item.bytes) });
  mineMany(chain, 3);
  assert.equal(balance(chain, who('alice')), 500n * N);
  assert.equal(chain.bridge.credited, 14n);
  // A longer branch from before the opening undoes the payout, the release and the opening itself.
  let parent = fork;
  for (let i = 0; i < 7; i++) parent = chain.add(makeBlock(chain, { parent, miner: person('other').address }));
  assert.equal(chain.tip, parent);
  assert.deepEqual([chain.bridge.paused, chain.bridge.next, chain.bridge.credited, chain.bridge.controls], [true, 10n, 10n, 0]);
  assert.equal(balance(chain, who('alice')), 0n);
  // The opening resume and the release go back to the queue, in that order, and fit in one block on the new branch.
  const back = queue.pick().map(item => item.bytes);
  assert.equal(back.length, 2);
  mine(chain, { payments: back });
  assert.deepEqual([chain.bridge.paused, chain.bridge.next, chain.bridge.controls], [false, 14n, 1]);
  mineMany(chain, 3);
  assert.equal(balance(chain, who('alice')), 500n * N, 'paid once, on the new branch');
  assert.equal(chain.bridge.claimed, 550n * N);
});

test('(1.2.7) a bridge item that fails the free checks costs no signature budget', async () => {
  const chain = new Chain({ network: net, store: memoryStore() });
  mineMany(chain, 3);
  const queue = new Queue(chain);
  let charged = 0;
  const beforeCheck = () => { charged++; };
  const early = await release(net, 5, two); // not the next lock
  assert.throws(() => queue.add(early, { beforeCheck }), /next lock/);
  assert.equal(charged, 0);
  const good = await release(net, 0, two);
  const none = () => { throw new Refused('Too many payments to check at the moment.'); };
  assert.throws(() => queue.add(good, { beforeCheck: none }), /Too many/);
  assert.equal(queue.bridgeItems.size, 0);
  queue.add(good, { beforeCheck });
  assert.equal(charged, 1);
  assert.equal(queue.bridgeItems.size, 1);
});
