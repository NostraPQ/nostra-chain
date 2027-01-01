// 1.2.7, the fourth round: what the reports of 25 December found. Ports are free ones the system picks.
import { HOME } from './home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { exportBackup } from '../backup.js';
import { check, pushesFor } from '../check.js';
import { workOf } from '../difficulty.js';
import { startNode } from '../node.js';
import { createKeys, keysAddress } from '../payment.js';
import { isLocal, Peers, TYPES } from '../peers.js';
import { MIN_FEE, Queue } from '../queue.js';
import { COIN, NETWORKS, REWARD_WAIT } from '../rules.js';
import { freePort, mine, mineMany, newChain, pay, payShort, person, until } from './helpers.js';

const [ana, ben, cat] = ['ana', 'bob', 'cat'].map(person), CHAIN = join(import.meta.dirname, '..'), PASSWORD = 'only for this test 123';
const temp = t => { const folder = mkdtempSync(join(import.meta.dirname, '.tmp-')); t.after(() => rmSync(folder, { recursive: true, force: true })); return folder; };
const run = (program, words, env = {}) => new Promise(done => execFile(process.execPath, [join(CHAIN, program), ...words],
  { env: { PATH: process.env.PATH, HOME, USERPROFILE: HOME, NO_COLOR: '1', NOSTRA_LAUNCHER: '1', ...env }, timeout: 60_000 }, (error, out, err) => done({ code: error ? error.code : 0, out, err })));

// --- The alarm ----------------------------------------------------------------------------------------------------------

const NOW = 1_800_000_000, OLD = NOW - 3 * 3600;
const answers = { status: { network: 'nostra-instant', synced: true, peers: 5, height: 100 }, reorgs: { now: NOW, tip: { height: 100, time: OLD }, tipSince: OLD, since: OLD, limit: 30, reorgs: [], refused: [] }, blocks: [{ height: 100, time: NOW - 60 }] };
const look = (change = {}, options = {}) => check({ url: 'x', now: NOW, seen: NOW - 300, get: async url => {
  const got = { ...answers, ...change }[/x\/(\w+)/.exec(url)[1]];
  if (typeof got === 'string') throw new Error(got);
  return got;
}, ...options });
const open = { since: OLD, last: NOW - 600, kinds: ['late'] };

test('(1.2.7) a list of chain changes that doesn\'t answer never gives "all fine again"', async () => {
  const quiet = await look({ reorgs: 'timeout' }); // the newest block is known, and new
  assert.deepEqual(quiet.problems, []);
  assert.deepEqual(pushesFor(quiet, open, { now: NOW }), { pushes: [], alarm: open }, 'the alarm stays open, without a push');
  assert.deepEqual(pushesFor(quiet, null, { now: NOW }), { pushes: [], alarm: null }, 'and none begins');
  const blind = await look({ reorgs: '500', blocks: 'timeout' });
  assert.match(blind.problems.join(), /neither its list of chain changes nor its newest block/);
  assert.equal(blind.seen, NOW - 300);
  assert.ok(pushesFor(blind, open, { now: NOW }).alarm);
  // The next full answer ends it, and a version without the list (404) is what it was.
  const well = { ...answers.reorgs, tip: { height: 100, time: NOW - 60 }, tipSince: NOW - 60 };
  for (const reorgs of [well, '404']) assert.match(pushesFor(await look({ reorgs }), open, { now: NOW }).pushes[0].title, /all fine again/);
  assert.equal((await look({ reorgs: [], blocks: 'timeout' })).problems.length, 1, 'a malformed list is one problem, not two');
});

test('(1.2.7) check.js itself says "all fine" only when it could look at everything', async t => {
  let list = 500;
  const now = Math.floor(Date.now() / 1000), server = createServer((request, response) => {
    const path = request.url.replace(/^\/api\/|\?.*/g, ''), tip = { height: 100, time: now };
    const got = path === 'status' ? answers.status : path === 'reorgs' ? list : [tip];
    response.writeHead(typeof got === 'number' ? got : 200, { 'content-type': 'application/json' }).end(JSON.stringify(got));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done)); t.after(() => { server.closeAllConnections(); server.close(); });
  const at = ['--url', `http://127.0.0.1:${server.address().port}/api`];
  const unsure = await run('check.js', at);
  assert.equal(unsure.code, 0, unsure.out + unsure.err); assert.match(unsure.out, /not everything could be checked/); assert.doesNotMatch(unsure.out, /All fine/);
  list = { now, tip: { height: 100, time: now }, since: now, limit: 6, reorgs: [], refused: [] };
  assert.match((await run('check.js', at)).out, /^All fine: /m);
});

// --- The queue and the other nodes --------------------------------------------------------------------------------------

function setUp(options) {
  const chain = newChain(), queue = new Queue(chain, options);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  for (const who of [ana, ben]) mine(chain, { miner: who.address });
  mineMany(chain, REWARD_WAIT);
  return { chain, queue };
}
const mineQueue = (chain, queue) => mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
const peersFor = (chain, queue) => { const peers = new Peers({ chain, queue, submit() {}, port: 0, log() {} }); chain.alone = false; return peers; };
const socket = () => ({ writes: [], writableLength: 0, write(bytes) { this.writes.push(bytes); }, destroy() { this.destroyed = true; }, on() {}, remoteAddress: '192.0.2.1' });

test('(1.2.7) every waiting payment, in an order that can go in: more than one block of them too', () => {
  const { queue } = setUp({ fill: 16_000 }); // room for one payment
  for (const [who, nonce, times] of [[ana, 0n, 1n], [ana, 1n, 9n], [ben, 0n, 3n], [ben, 1n, 2n]]) queue.add(pay(who, cat, { nonce, fee: MIN_FEE * times }));
  assert.equal(queue.pick().length, 1);
  assert.deepEqual(queue.all().map(p => [p.from === ana.address ? 'ana' : 'ben', p.nonce]), [['ben', 0n], ['ben', 1n], ['ana', 0n], ['ana', 1n]]);
  // The same order as a block with room for all of them.
  const wide = setUp().queue;
  for (const p of queue.all()) wide.add(p.bytes);
  assert.deepEqual(wide.pick().map(p => p.id), queue.all().map(p => p.id));
});

test('(1.2.7) a new node hears of all of them, step by step, and one that was cut off passes all of them on', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chain, queue } = setUp({ fill: 16_000 }), peers = peersFor(chain, queue);
  const list = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, bytes: new Uint8Array(10_000).fill(1) })), gone = new Set();
  Object.assign(queue, { all: () => list, pick: () => list.slice(0, 40), get: id => (gone.has(id) ? undefined : list.find(p => p.id === id)), room: 200_000 });
  const node = () => { const peer = { socket: socket(), level: 0, work: 0n, ready: false }; peers.connections.add(peer); return peer; };
  const sent = peer => peer.socket.writes.filter(bytes => bytes[0] === TYPES.payment).length;
  const fresh = node(); peers.welcome(fresh);
  assert.equal(sent(fresh), 26, '256 KB');
  gone.add('p30'); // in a block meanwhile
  t.mock.timers.tick(20_000); assert.equal(sent(fresh), 46, 'one block\'s worth more');
  t.mock.timers.tick(20_000); assert.equal(sent(fresh), 59, 'and the rest');
  t.mock.timers.tick(100_000); assert.equal(sent(fresh), 59, 'each once');
  // One that doesn't read gets no more.
  const slow = node(); peers.welcome(slow); slow.socket.writableLength = peers.maxUnsent;
  t.mock.timers.tick(100_000); assert.equal(sent(slow), 26); assert.ok(!slow.socket.destroyed);
  // Caught up again.
  peers.connections.clear(); const told = node(); told.ready = true;
  chain.alone = true; peers.watchAlone(); assert.equal(chain.alone, false);
  for (let i = 0; i < 5; i++) t.mock.timers.tick(20_000);
  assert.equal(sent(told), 59);
});

test('(1.2.7) a longer branch with less work doesn\'t hide a heavier one, and the height shown stays the highest', () => {
  const { chain, queue } = setUp(), peers = peersFor(chain, queue), { tip } = chain, block = workOf(chain.nextTarget(tip));
  const shows = (height, work) => ({ ready: true, socket: socket(), sync: { last: { height: tip.height + height, work: tip.work + work } } });
  peers.connections.add(shows(10, 10n * block));
  assert.equal(peers.holding, true);
  peers.connections.add(shows(50, 1n));
  assert.equal(peers.holding, true);
  assert.equal(peers.newestKnown.height, tip.height + 50);
  peers.connections.clear(); peers.connections.add(shows(50, 1n));
  assert.equal(peers.holding, false);
});

test('(1.2.7) addresses behind a provider\'s shared address are local ones', () => {
  for (const host of ['100.64.0.0', '100.64.1.2', '100.99.0.1', '100.100.1.1', '100.119.0.1', '100.127.255.255']) assert.equal(isLocal(host), true, host);
  for (const host of ['100.63.255.255', '100.128.0.0', '100.6.1.1', '100.200.1.1', '101.64.0.1', '1.100.64.1']) assert.equal(isLocal(host), false, host);
});

test('(1.2.7) after a lost block, payments that need an earlier one of that block wait for it', () => {
  const { chain, queue } = setUp(), fork = chain.tip;
  // Ana's first payment carries her keys, her second doesn't. Cat spends what the first one brings, twice.
  mine(chain, { payments: [pay(ana, cat, { amount: 5_000_000n }), payShort(ana, ben, { nonce: 1n }), pay(cat, ben, { amount: 700n }), pay(cat, ben, { nonce: 1n, amount: 800n })] });
  mine(chain, { parent: mine(chain, { parent: fork }) }); // the block is lost
  assert.deepEqual([queue.size, queue.heldCount], [1, 3], 'one waits, three are held');
  mine(chain); // a block without it changes nothing
  assert.deepEqual([queue.size, queue.heldCount], [1, 3]);
  mineQueue(chain, queue);
  assert.deepEqual([queue.size, queue.heldCount], [3, 0], 'they can go in now');
  mineQueue(chain, queue);
  assert.equal(chain.account(cat.address).nonce, 2n); assert.equal(chain.account(ana.address).nonce, 2n);
});

test('(1.2.7) ... also when the second in a line needs coins that come later than those of the first', () => {
  const { chain, queue } = setUp(), fork = chain.tip;
  mine(chain, { payments: [pay(ana, cat, { amount: 1_000_000n }), pay(ben, cat, { amount: 5_000_000n }), pay(cat, ben, { amount: 700n }), pay(cat, ben, { nonce: 1n, amount: 4_000_000n })] });
  const [first, second] = [ana, ben].map((who, i) => pay(who, cat, { amount: i ? 5_000_000n : 1_000_000n }));
  mine(chain, { parent: mine(chain, { parent: fork }) });
  assert.deepEqual([queue.size, queue.heldCount], [2, 2]);
  mine(chain, { payments: [first] }); // only Ana's coins are back: enough for the first of Cat's payments
  assert.deepEqual([queue.size, queue.heldCount], [2, 1]);
  mine(chain, { payments: [second] });
  assert.deepEqual([queue.size, queue.heldCount], [2, 0]);
  mineQueue(chain, queue);
  assert.equal(chain.account(cat.address).nonce, 2n);
});

test('(1.2.7) ... for ten minutes at most, and only after a lost block', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { chain, queue } = setUp(), fork = chain.tip;
  mine(chain, { payments: [pay(ana, cat, { amount: 5_000_000n }), pay(cat, ben, { amount: 700n })] });
  // The branch that wins pays Ana's coins to someone else: Cat never gets any.
  mine(chain, { parent: mine(chain, { parent: fork, payments: [pay(ana, ben, { amount: 5_000_000n })] }) });
  assert.deepEqual([queue.size, queue.heldCount], [0, 1]);
  t.mock.timers.tick(11 * 60_000);
  mine(chain);
  assert.equal(queue.heldCount, 0);
  assert.throws(() => queue.add(pay(cat, ben, { amount: 700n })), error => !error.held);
  assert.equal(queue.heldCount, 0);
});

test('(1.2.7) ... and one whose sender paid again with the same counter goes in once', () => {
  const { chain, queue } = setUp(), fork = chain.tip;
  mine(chain, { payments: [pay(ana, cat, { amount: 5_000_000n }), pay(cat, ben, { amount: 700n })] });
  mine(chain, { parent: mine(chain, { parent: fork }) });
  assert.deepEqual([queue.size, queue.heldCount], [1, 1]);
  // Another payment of Cat with that counter is in the next block, right behind the coins.
  mine(chain, { payments: [pay(ana, cat, { amount: 5_000_000n }), pay(cat, ben, { amount: 900n })] });
  assert.deepEqual([queue.size, queue.heldCount], [0, 0], 'the held one is over');
  assert.equal(chain.account(cat.address).nonce, 1n);
});

// --- The wallet -----------------------------------------------------------------------------------------------------------

// A made-up node with two wallets, main and savings. The payment of 5 from main to savings is mined when `when` says.
async function twoWallets(t, when) {
  const folder = temp(t), A = `0x${'a'.repeat(64)}`, B = `0x${'b'.repeat(64)}`, id = 'c'.repeat(64);
  mkdirSync(join(folder, 'wallets'));
  for (const [file, address] of [['wallet.json', A], [join('wallets', 'savings.json'), B]]) writeFileSync(join(folder, file), JSON.stringify({ type: 'nostra-wallet', address }));
  let height = 100, mined = false, asked = 0;
  const block = () => { mined = true; height++; };
  const p = { id, from: A, to: B, amount: String(5n * COIN), fee: '0', nonce: '0', kind: 'payment', height: null };
  const account = (coins, payments) => ({ balance: String(coins * COIN), spendable: String(coins * COIN), nonce: '0', nextNonce: '0', keysStored: true, generation: 0, payments, count: 0 });
  const server = createServer(async (request, response) => {
    let out;
    if (request.url.includes(B) && when === 'between') await new Promise(done => setTimeout(done, 100));
    if (request.url.endsWith('/status')) { asked++; out = { network: NETWORKS.testnet.name, height, tip: String(height), synced: true, peers: 3 }; }
    else if (request.url.includes('/payments')) { out = { waiting: mined ? [] : [p] }; if (when === 'after the list' && !mined) block(); if (when === 'always') height++; }
    else if (request.url.includes(A)) { out = mined ? account(5n, [{ ...p, height: 101 }]) : account(10n, [p]); if (when === 'between' && !mined) setTimeout(block, 30); }
    else out = mined ? account(5n, [{ ...p, height: 101 }]) : account(0n, []);
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(out));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done)); t.after(() => { server.closeAllConnections(); server.close(); });
  const env = { NOSTRA_WALLET: join(folder, 'wallet.json'), NOSTRA_WALLETS: join(folder, 'wallets') };
  return { asked: () => asked, wallet: (...words) => run('wallet.js', [...words, '--network', 'testnet', '--api', String(server.address().port)], env) };
}

test('(1.2.7) a block that lands while the wallets are read counts no payment twice', async t => {
  for (const when of ['between', 'after the list']) {
    const { wallet } = await twoWallets(t, when), { out } = await wallet('overview', '--json'), { total } = JSON.parse(out);
    assert.deepEqual([total.balance, total.pendingIn, total.pendingOut], ['10', '0', '0'], when);
  }
  // No block: one round, and the payment that waits is shown as before.
  const calm = await twoWallets(t, 'never'), { total } = JSON.parse((await calm.wallet('overview', '--json')).out);
  assert.deepEqual([total.balance, total.pendingIn, total.pendingOut, calm.asked()], ['10', '5', '5', 2]);
});

test('(1.2.7) the balance too, and a chain that moves every time ends with a word about it', async t => {
  const { wallet } = await twoWallets(t, 'after the list'), { out } = await wallet('balance', '--json', '--wallet', 'savings');
  assert.deepEqual([JSON.parse(out).balance, JSON.parse(out).pendingIn], ['5', '0']);
  const busy = await twoWallets(t, 'always'), last = await busy.wallet('overview', '--json');
  assert.equal(last.code, 0); assert.match(last.err, /Run it again in a moment/); assert.equal(busy.asked(), 5);
});

// A real node on the practice network, and a wallet with a few mined blocks.
async function funded(t, { old = false, blocks = 3 } = {}) {
  const folder = temp(t), api = await freePort(), node = await startNode({ network: { ...NETWORKS.instant }, folder: join(folder, 'node'), port: await freePort(), api });
  t.after(() => node.close());
  const file = join(folder, 'wallet.json'), env = { NOSTRA_WALLET: file, NOSTRA_WALLETS: join(folder, 'wallets'), NOSTRA_PASSWORD: PASSWORD };
  const wallet = (words, more = {}) => run('wallet.js', [...words, '--network', 'instant', '--api', String(api)], { ...env, ...more });
  if (old) { const keys = createKeys(); writeFileSync(file, JSON.stringify({ address: keysAddress(keys), backup: JSON.parse(await exportBackup(keys, PASSWORD)) })); }
  else { const made = await run('wallet.js', ['new', '--json', '--network', 'instant'], env); assert.equal(made.code, 0, made.err); }
  const { address } = JSON.parse(readFileSync(file, 'utf8'));
  mineMany(node.chain, blocks, { miner: address }); mineMany(node.chain, REWARD_WAIT + 1);
  return { node, file, env, wallet, address, block: () => mineQueue(node.chain, node.queue), send: (amount, more) => wallet(['send', ben.address, amount, '--yes', '--no-wait'], more) };
}
const NO_PASSWORD = { NOSTRA_PASSWORD: '' }; // a command that gets as far as the password says so

test('(1.2.7) send counts what is on its way out already, before the password', async t => {
  const { node, send, block, address } = await funded(t), spendable = Number(node.chain.account(address).spendable / COIN);
  const first = await send(String(spendable - 10)); assert.equal(first.code, 0, first.err);
  const short = await send('15', NO_PASSWORD);
  assert.equal(short.code, 1); assert.match(short.err, /Not enough N\. This wallet can spend 9\.99\d+ N now.*5\.00\d+ N short\. [\d.]+ N is on its way out already, in 1 payment waiting for a block\. Nothing was sent\./);
  assert.equal(node.queue.size, 1);
  const second = await send('9'); assert.equal(second.code, 0, second.err); // what is left can go, behind the first
  assert.equal(node.queue.size, 2);
  block();
  assert.equal(node.chain.account(address).nonce, 2n);
  assert.doesNotMatch((await send('15', NO_PASSWORD)).err, /on its way out/);
});

test('(1.2.7) change-keys says what the node would refuse before the password, and saves no keys for it', async t => {
  for (const old of [false, true]) {
    const poor = await funded(t, { old, blocks: 0 }), before = readFileSync(poor.file, 'utf8');
    assert.equal((await poor.wallet(['change-keys', '--yes'], NO_PASSWORD)).err.trim(), 'This account doesn\'t have enough coins it can spend.');
    assert.equal(readFileSync(poor.file, 'utf8'), before);
  }
  const { node, file, wallet, send, block, address } = await funded(t, { old: true });
  const first = await send('1'); assert.equal(first.code, 0, first.err);
  const before = readFileSync(file, 'utf8');
  assert.equal((await wallet(['change-keys', '--yes'], NO_PASSWORD)).err.trim(), 'Payments from this account are still waiting. Change keys after the next block.');
  assert.equal(readFileSync(file, 'utf8'), before, 'no unused keys in the file');
  block();
  const change = await wallet(['change-keys', '--yes']); assert.equal(change.code, 0, change.err);
  block();
  assert.equal(node.chain.account(address).generation, 1);
  const next = await send('2'); assert.equal(next.code, 0, next.err); // signed with the new keys
  assert.equal(node.queue.size, 1);
});

test('(1.2.7) the commands it prints name the default wallet when there are others', async t => {
  const { env, send, wallet, block } = await funded(t);
  const one = await send('1');
  assert.match(one.out, /nostra tx [0-9a-f]{10}/); assert.doesNotMatch(one.out, /--wallet/, 'with one wallet nothing changes');
  assert.equal((await run('wallet.js', ['create', '--name', 'savings', '--network', 'instant'], env)).code, 0);
  assert.match((await send('2')).out, /nostra tx [0-9a-f]{10}.* --wallet main/);
  block();
  assert.match((await wallet(['history'])).out, /nostra tx [0-9a-f]{10}.* --wallet main/);
});
