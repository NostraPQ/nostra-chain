// Two honest nodes around a key change, over a connection as slow as the internet. A key change makes payments valid on one side
// of a block and invalid on the other, so an honest node passes on payments that the other one can't accept yet, or any more.
// Neither node may ban, let go or refuse the other for that. The nodes are real; only the connection between them is slowed down.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { startNode } from '../node.js';
import { changeKeys, freePort, makeBlock, network, pay, payShort, person, until } from './helpers.js';

const DELAY = 40; // ms, each way
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const names = ['a', 'b', 'c'].map(person), shop = person('z'), next = [0, 1, 2].map(i => person(String.fromCharCode(210 + i)));
// A signature takes about a second, so everything is signed once, before any node runs, and used by all tests. Counter 0 stores each
// account's keys on the chain, counter 1 changes them.
const EACH = 8; // payments per account: 24 in all, more than the 20 that a node lets pass in an hour
const opening = names.map(who => pay(who, shop)), changes = names.map((who, i) => changeKeys(who, next[i], { nonce: 1n }));
const sign = make => names.flatMap((who, i) => Array.from({ length: EACH }, (_, k) => make(who, i, BigInt(k))));
const withNewKeys = sign((who, i, k) => payShort(who, shop, { keys: next[i].keys, nonce: 2n + k }));
const withOldKeys = sign((who, i, k) => payShort(who, shop, { nonce: 1n + k }));

// `giver` passes payments on to `taker`. Both have the same chain, and three accounts with coins and stored keys.
async function pair(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const ports = { giver: await freePort(), taker: await freePort() };
  const open = name => startNode({ network, folder: join(root, name), port: ports[name], links: 'off', find: false, banLoopback: true, log: () => {} });
  const giver = await open('giver'), taker = await open('taker'), sockets = new Set();
  const both = block => { giver.chain.add(block); taker.chain.add(block); };
  for (let i = 0; i < 9; i++) both(makeBlock(giver.chain, { miner: names[i % 3].address }));
  for (let i = 0; i < 25; i++) both(makeBlock(giver.chain));
  both(makeBlock(giver.chain, { payments: opening }));
  const slow = createServer(one => {
    const two = connect(ports.taker, '127.0.0.1');
    for (const [from, to] of [[one, two], [two, one]]) {
      sockets.add(from);
      from.on('data', part => setTimeout(() => to.writable && to.write(part), DELAY)).on('close', () => setTimeout(() => to.destroy(), DELAY)).on('error', () => {});
    }
  });
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    slow.close();
    await giver.close();
    await taker.close();
    rmSync(root, { recursive: true, force: true });
  });
  const meet = async () => {
    giver.peers.dial(`127.0.0.1:${slow.address().port}`);
    await until(() => giver.peers.count && taker.peers.count);
    for (const node of [giver, taker]) node.chain.alone = false; // caught up: a node that isn't passes nothing on
  };
  const welcome = () => {
    assert.equal(taker.peers.banned('127.0.0.1'), false, 'an honest node was banned');
    assert.ok(!((taker.peers.cooling?.get('127.0.0.1') ?? 0) > Date.now()), 'an honest node is refused for a while');
    assert.equal(taker.peers.count, 1, 'an honest node was let go');
    assert.equal(sockets.size, 2, 'an honest node was let go and came back'); // one connection has two ends, and none was opened after it
  };
  return { giver, taker, meet, welcome };
}

// Gives `list` to `node` as fast as it takes them, the way someone close to it would. Returns how many it took.
async function give(node, list) {
  let took = 0;
  for (const payment of list) {
    try { node.submit(payment); took++; } catch { /* not valid here any more */ }
    await new Promise(resolve => setImmediate(resolve));
  }
  return took;
}
const sameTip = (one, two) => until(() => one.chain.tip.id === two.chain.tip.id, 10);

// On a busy computer the block can come before enough of the payments. Then the race didn't happen, and the whole set-up is made again.
// Only that is tried again: a lost, refused or banned node fails the test at once, whether the race happened or not.
const TRIES = 5;
test('an honest node that has a key change first stays connected', async t => {
  const counts = [];
  while (counts.length < TRIES) {
    const { giver, taker, meet, welcome } = await pair(t);
    await meet();
    let early = 0; // payments that came before the block: without enough of them this test would prove nothing
    const { submit } = taker.peers;
    taker.peers.submit = (...given) => { if (taker.chain.tip.id !== giver.chain.tip.id) early++; return submit(...given); };
    giver.chain.add(makeBlock(giver.chain, { payments: changes }));
    assert.equal(await give(giver, withNewKeys), 24);
    await until(() => early > 20 || !taker.peers.count, 5).catch(() => {});
    await pause(6 * DELAY);
    welcome();
    await sameTip(giver, taker);
    welcome();
    if (early > 20) return;
    counts.push(early);
  }
  assert.fail(`only ${counts.join(', ')} payments came before the block: the race didn't happen in ${TRIES} tries`);
});

test('an honest node one block behind a key change stays connected', async t => {
  const { giver, taker, meet, welcome } = await pair(t);
  await meet();
  taker.chain.add(makeBlock(taker.chain, { payments: changes }));
  assert.ok(await give(giver, withOldKeys) > 20, 'the giver had the block already: the race didn\'t happen');
  await pause(6 * DELAY);
  welcome();
  await sameTip(giver, taker);
  welcome();
});

test('two blocks at one height, the key change in one of them: honest nodes stay connected, and are never banned', async t => {
  const { giver, taker, meet, welcome } = await pair(t);
  await meet();
  const [mine, theirs] = [makeBlock(giver.chain, { payments: changes }), makeBlock(taker.chain)];
  giver.chain.add(mine);
  taker.chain.add(theirs);
  await pause(6 * DELAY);
  assert.notEqual(giver.chain.tip.id, taker.chain.tip.id);
  assert.equal(giver.chain.tip.work, taker.chain.tip.work);
  // A few payments that fail here, three from each account, never cost the connection.
  const few = withNewKeys.filter((_, i) => i % EACH < 3), more = withNewKeys.filter(payment => !few.includes(payment));
  assert.equal(await give(giver, few), 9);
  await pause(6 * DELAY);
  welcome();
  // Many look like a flood from here: the node may close the connection then, but an honest one is not banned for them.
  assert.equal(await give(giver, more), 15);
  await pause(6 * DELAY);
  assert.equal(taker.peers.banned('127.0.0.1'), false, 'an honest node was banned');
});

test('a node that floods with forged payments at our own tip costs few signature checks', async t => {
  const { giver, taker, meet } = await pair(t);
  const [real] = withOldKeys;
  await meet();
  const before = taker.queue.checks;
  // Straight from one node to the other: an honest node never passes these on.
  for (let i = 1; i <= 100; i++) {
    const bytes = Uint8Array.from(real);
    bytes[bytes.length - 20] ^= i;
    giver.peers.sharePayment({ bytes });
  }
  await pause(3000);
  const checks = taker.queue.checks - before;
  assert.ok(checks > 0 && checks <= 45, `${checks} signature checks for one flooding node`);
});
