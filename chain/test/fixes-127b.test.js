// 1.2.7, the second round of small fixes: the wallet, the node's numbers, and the tools around it. Ports are free ones the system picks.
import './home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { check, pushesFor } from '../check.js';
import { statusLine } from '../cli.js';
import { Faucet } from '../faucet.js';
import { Miner } from '../miner.js';
import { startNode } from '../node.js';
import { NodeLog } from '../nodes.js';
import { oddsOf, oddsWords } from '../odds.js';
import { MIN_FEE, Queue } from '../queue.js';
import { REWARD_WAIT } from '../rules.js';
import { Stats } from '../stats.js';
import { openStore } from '../store.js';
import { servicesOf } from '../update.js';
import { KDF, lockVault, openVault } from '../vault.js';
import { checkedList, openWallet, readWallet } from '../wallet-file.js';
import { walletStore } from '../wallet-store.js';
import { freePort, mine, mineMany, network, newChain, pay, person } from './helpers.js';

const [ana, ben, tap] = ['ana', 'ben', 'tap'].map(person);
const PASSWORD = 'only for this test 123', CHAIN = join(import.meta.dirname, '..'), posix = process.platform !== 'win32';
const root = typeof process.getuid === 'function' && process.getuid() === 0; // root may read everything
const temp = t => { const folder = mkdtempSync(join(import.meta.dirname, '.tmp-')); t.after(() => rmSync(folder, { recursive: true, force: true })); return folder; };
const wait = ms => new Promise(done => setTimeout(done, ms));
// Runs the wallet without a terminal. Gives its exit code and what it said.
const walletIn = folder => (...words) => new Promise(done => execFile(process.execPath, [join(CHAIN, 'wallet.js'), ...words],
  { env: { ...process.env, NOSTRA_WALLETS: '', NOSTRA_API: '', NO_COLOR: '1', NOSTRA_PASSWORD: PASSWORD, NOSTRA_WALLET: join(folder, 'wallet.json'), NOSTRA_LAUNCHER: '1' }, timeout: 60_000 },
  (error, out, err) => done({ code: error ? error.code : 0, out, err })));
const serve = async (t, handle) => {
  const server = createServer((request, response) => {
    const answer = handle(request.url);
    response.writeHead(answer === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(typeof answer === 'string' ? answer : JSON.stringify(answer ?? {}));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
};

// --- The wallet ---------------------------------------------------------------------------------------------------------

test('(1.2.7) a chosen default wallet that is gone is an error, never another wallet in its place', async t => {
  const folder = temp(t), wallet = walletIn(folder), store = walletStore({ mainFile: join(folder, 'wallet.json') });
  assert.equal((await wallet('new')).code, 0);
  assert.equal((await wallet('create', '--name', 'savings')).code, 0);
  assert.equal(store.default(), 'main', 'none chosen: the main one, as before');
  assert.equal((await wallet('use', 'savings')).code, 0);
  rmSync(join(folder, 'wallets', 'savings.json'));
  assert.throws(() => store.default(), /default wallet is “savings”, but its file isn't there/);
  const said = await wallet('address');
  assert.equal(said.code, 1); assert.equal(said.out, ''); assert.match(said.err, /“savings”.*nostra wallet use <name>/s);
  // What names a wallet works, and so does choosing again.
  assert.equal((await wallet('address', '--wallet', 'main')).code, 0);
  assert.equal(JSON.parse((await wallet('list', '--json')).out).default, null);
  assert.equal((await wallet('help')).code, 0);
  assert.equal((await wallet('use', 'main')).code, 0);
  assert.equal((await wallet('address')).code, 0);
  writeFileSync(join(folder, 'wallets', 'default'), '');
  assert.throws(() => store.default(), /damaged/);
});

test('(1.2.7) two choices that don\'t go together are refused, not left out', async t => {
  const folder = temp(t), wallet = walletIn(folder);
  await wallet('new'); await wallet('create', '--name', 'savings');
  const used = await wallet('use', 'savings', '--file', join(folder, 'wallet.json'));
  assert.equal(used.code, 1); assert.match(used.err, /without --file/);
  assert.equal(existsSync(join(folder, 'wallets', 'default')), false, 'the default stayed');
  for (const words of [['create', '--name', 'a', '--wallet', 'b'], ['new', '--file', join(folder, 'x.json'), '--name', 'a']]) {
    const r = await wallet(...words);
    assert.equal(r.code, 1, words.join(' ')); assert.match(r.err, /--name/);
  }
  assert.deepEqual(readdirSync(join(folder, 'wallets')), ['savings.json']); assert.equal(existsSync(join(folder, 'x.json')), false);
});

test('(1.2.7) export-backup --words with a file name is refused, and the words are not shown', async t => {
  const folder = temp(t), wallet = walletIn(folder);
  await wallet('new');
  const words = await wallet('export-backup', '--words', join(folder, 'copy.json'));
  assert.equal(words.code, 1); assert.match(words.err, /writes no file/); assert.equal(words.out, '');
});

test('(1.2.7) a file name that could draw over the payment panel is refused', { skip: !posix && 'no such names here' }, async t => {
  const folder = temp(t), wallet = walletIn(folder);
  await wallet('new');
  for (const name of ['a\n  To   0x00.json', 'a\u001b[8m.json', 'a\u202e.json']) {
    writeFileSync(join(folder, name), readFileSync(join(folder, 'wallet.json')));
    const r = await wallet('address', '--file', join(folder, name));
    assert.equal(r.code, 1); assert.match(r.err, /can't be shown/); assert.doesNotMatch(r.err, /\u001b|\u202e/);
  }
});

test('(1.2.7) a payment link that was cut in the middle of a word is refused, and one with a note is read', async t => {
  const folder = temp(t), wallet = walletIn(folder), closed = String(await freePort());
  await wallet('new');
  for (const cut of ['?amount=1.5&net', '?amount=1.5&netwo=testnet', '?amount=1.5&n=1']) {
    const r = await wallet('send', `nostra:${ben.address}${cut}`, '--yes', '--api', closed);
    assert.equal(r.code, 1); assert.match(r.err, /cut off on its way here.*Nothing was sent/s, cut);
  }
  for (const whole of ['?amount=1.5', '?amount=1.5&note=Lunch']) assert.match((await wallet('send', `nostra:${ben.address}${whole}`, '--yes', '--api', closed)).err, /No node answers/, whole);
});

test('(1.2.7) the file that was opened is the one that is marked as checked, not the one that lies there afterwards', async t => {
  const folder = temp(t), wallet = walletIn(folder), file = join(folder, 'wallet.json');
  await wallet('new');
  const other = Buffer.from(JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), address: `0x${'ab'.repeat(32)}` }));
  const opening = openWallet(file, 0, PASSWORD); // reads the file at once, and works on the password after that
  writeFileSync(file, other);
  await opening;
  assert.equal(readFileSync(checkedList(), 'utf8').includes(createHash('sha256').update(other).digest('hex')), false);
});

test('(1.2.7) a wallet file without a real address is refused before anything of it is shown', t => {
  const file = join(temp(t), 'wallet.json');
  for (const wrong of ['null', '{}', '[]', '{"address":"\\u001b[8m"}', `{"address":["0x${'a'.repeat(64)}"]}`]) {
    writeFileSync(file, wrong);
    assert.throws(() => readWallet(file), /isn't a Nostra wallet file/, wrong);
  }
});

test('(1.2.7) a wallet file whose lock needs more memory than this version uses says so in words', async () => {
  const address = `0x${'a'.repeat(64)}`, vault = await lockVault({ address, secret: { kind: 'phrase', entropy: new Uint8Array(32), generation: 0 }, password: PASSWORD, params: { ...KDF, N: 2 ** 14 } });
  for (const kdf of [{ N: 2 ** 19 }, { N: 2 ** 20, r: 16 }, { N: 2 ** 18, r: 16 }]) await assert.rejects(openVault({ ...vault, kdf: { ...vault.kdf, ...kdf } }, PASSWORD), /needs more memory than this version uses/);
  await assert.rejects(openVault({ ...vault, kdf: { ...vault.kdf, N: 2 ** 18 } }, PASSWORD), /The password is wrong/, 'one below the limit is still tried');
  assert.equal((await openVault(vault, PASSWORD)).generation, 0);
});

test('(1.2.7) the history says how many payments there are, waiting ones too', async t => {
  const folder = temp(t), wallet = walletIn(folder);
  await wallet('new');
  const { address } = JSON.parse(readFileSync(join(folder, 'wallet.json'), 'utf8'));
  const payments = Array.from({ length: 25 }, (_, i) => ({ id: String(i).padStart(64, '0'), kind: 'payment', from: ben.address, to: address, amount: '5', fee: '1', nonce: String(i), height: i < 5 ? null : 100 - i, time: NOW, confirmations: 1 }));
  const port = await serve(t, url => (url === '/api/status' ? { network: network.name, height: 100, synced: true, peers: 2 } : url.startsWith('/api/accounts/') ? { address, balance: '9', spendable: '9', nonce: '0', nextNonce: '0', keysStored: false, generation: 0, count: 20, payments } : undefined));
  const said = await wallet('history', '--network', 'instant', '--api', String(port));
  assert.equal(said.code, 0, said.err); assert.match(said.out, /20 of 25 payments\. --all shows every one/);
});

test('(1.2.7) the offer to mine names the default wallet, not always the main one', async t => {
  const folder = temp(t), wallet = walletIn(folder);
  await wallet('new'); await wallet('create', '--name', 'savings'); await wallet('use', 'savings');
  const { address } = JSON.parse(readFileSync(join(folder, 'wallets', 'savings.json'), 'utf8'));
  // A terminal as far as start-node.js can tell; the question is read and the program ends there.
  const start = join(CHAIN, 'start-node.js'), typed = ['--network', 'instant', '--plain', '--folder', join(folder, 'node'), '--port', String(await freePort()), '--api', String(await freePort())];
  const code = `for (const s of [process.stdin, process.stdout]) Object.defineProperty(s, 'isTTY', { value: true });
    process.argv = [process.argv[0], ...${JSON.stringify([start, ...typed])}]; await import(${JSON.stringify(start)});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, NOSTRA_WALLETS: '', NOSTRA_NO_OFFER: '', NOSTRA_LAUNCHER: '1', NOSTRA_COMMAND: 'mine', NOSTRA_WALLET: join(folder, 'wallet.json'), NO_COLOR: '1' } });
  let said = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { said += chunk; });
  for (const end = Date.now() + 20_000; !/\[Y\/n\]/.test(said) && child.exitCode === null && Date.now() < end;) await wait(50);
  child.kill('SIGKILL');
  assert.ok(said.includes(`Mine to your wallet “savings”, ${address.slice(0, 10)}…${address.slice(-4)}? [Y/n]`), said);
});

// --- The queue and the faucet -------------------------------------------------------------------------------------------

test('(1.2.7) held payments are counted together against what their sender can spend', () => {
  const chain = newChain(), queue = new Queue(chain);
  mine(chain, { miner: ana.address }); mineMany(chain, REWARD_WAIT);
  const most = chain.account(ana.address).spendable - MIN_FEE;
  const held = (nonce, amount) => { let error; try { queue.add(pay(ana, ben, { nonce, amount, fee: MIN_FEE })); } catch (e) { error = e; } return Boolean(error?.held); };
  assert.equal(held(1n, most / 2n), true, 'one that fits is held, as before');
  assert.equal(held(1n, most / 2n), true, 'and so is the very same one again');
  assert.equal(held(2n, most), false, 'a second one that takes the whole balance again is not');
  assert.equal(held(2n, most / 4n), true);
  assert.equal(queue.heldCount, 2);
  queue.add(pay(ana, ben, { nonce: 0n, amount: 100n, fee: MIN_FEE })); // the missing one: both follow
  assert.deepEqual([queue.size, queue.heldCount], [3, 0]);
  assert.equal(held(4n, most / 2n), false, 'waiting ones count too');
});

test('(1.2.7) a gift the queue holds counts for the day: it is paid by itself, so the same address gets no second one', async () => {
  const chain = newChain(), queue = new Queue(chain);
  mineMany(chain, 3, { miner: tap.address }); mineMany(chain, REWARD_WAIT);
  let held = true;
  const submit = bytes => { if (held) throw Object.assign(new Error('It is held for up to 10 minutes.'), { held }); return queue.add(bytes); };
  const faucet = new Faucet({ chain, queue, submit, keys: tap.keys });
  await assert.rejects(faucet.give(ana.address, '1.1.1.1'), /held/);
  held = false;
  await assert.rejects(faucet.give(ana.address, '1.1.1.1'), /already had/);
  assert.equal((await faucet.give(ben.address, '1.1.1.1')).id.length, 64, 'someone else is served');
});

// --- The node's numbers -------------------------------------------------------------------------------------------------

// Ana mines the first block and spends all she has. The last block's `count` is as with two bridge items beside its one payment.
function story() {
  const chain = newChain();
  let time = network.startTime + 100;
  const next = options => mine(chain, { time: (time += 60), ...options });
  next({ miner: ana.address });
  for (let i = 0; i < REWARD_WAIT; i++) next({ miner: ben.address });
  next({ miner: ben.address, payments: [pay(ana, ben, { amount: chain.account(ana.address).spendable - MIN_FEE, fee: MIN_FEE })] });
  chain.best.at(-1).count = 3;
  return { chain, stats: new Stats(chain) };
}
test('(1.2.7) a block\'s bridge items are not counted as payments', () => {
  const { stats } = story(), summary = stats.summary();
  assert.equal(summary.day.payments, 1);
  assert.equal(summary.dots.payments.at(-1), 1);
  assert.equal(stats.charts('all').points.reduce((sum, { payments }) => sum + payments, 0), 1);
});
test('(1.2.7) the charts start at the first block, which had no wait', () => {
  const { chain, stats } = story(), { points, waits } = stats.charts('all');
  assert.equal(points.reduce((sum, { blocks }) => sum + blocks, 0), chain.tip.height);
  assert.equal(waits.reduce((a, b) => a + b, 0), chain.tip.height - 1);
  assert.equal(points[0].miners, 1);
});
test('(1.2.7) only addresses that hold something are counted as holders', () => {
  const { chain, stats } = story();
  assert.equal(chain.account(ana.address).balance, 0n);
  assert.deepEqual([stats.accounts(0, 10).holders, stats.summary().accounts], [1, 1]);
  // The list stays whole: the block checker compares every account the chain has, the empty ones too.
  assert.deepEqual([stats.accounts(0, 10).total, stats.accounts(0, 10).accounts.map(one => one.address)], [2, [ben.address, ana.address]]);
});

test('(1.2.7) the API counts payments only, and an address it can\'t read is a 400', async t => {
  const api = await freePort(), node = await startNode({ network, folder: join(temp(t), 'node'), port: await freePort(), api });
  t.after(() => node.close());
  mine(node.chain); node.chain.best.at(-1).count = 2;
  const ask = path => fetch(`http://127.0.0.1:${api}${path}`);
  assert.equal((await (await ask('/api/blocks')).json())[0].payments, 0);
  assert.equal((await ask('//')).status, 400);
});

test('(1.2.7) the odds never say 60 minutes or 24.0 hours, and seconds are seconds', () => {
  const words = seconds => oddsWords(oddsOf({ speed: 1, difficulty: seconds, reward: 1n })).wait;
  assert.deepEqual([0.2, 1, 2.04, 59.4, 59.6, 89, 91, 3569, 3571, 3600, 86_000, 86_399, 86_400].map(words),
    ['1 second', '1 second', '2 seconds', '59 seconds', '1 minute', '1 minute', '2 minutes', '59 minutes', '1.0 hour', '1.0 hour', '23.9 hours', '1.0 day', '1.0 day']);
});
test('(1.2.7) a speed never says 1000 H/s', () => {
  const line = hashrate => statusLine({ height: 5, peers: 1, synced: true, mining: { hashrate, thisNode: 0 } });
  assert.match(line(999.7), /1\.0 kH\/s/); assert.match(line(999), / 999 H\/s/); assert.match(line(9960), / 10 kH\/s/);
});

test('(1.2.7) reading the status often leaves no pile of samples', () => {
  const miner = { samples: [[Date.now() - 5000, 0n]], tries: new BigInt64Array(new SharedArrayBuffer(8)) };
  for (let i = 0; i < 500; i++) { Atomics.add(miner.tries, 0, 10n); Miner.prototype.hashrate.call(miner); }
  assert.ok(miner.samples.length <= 4, String(miner.samples.length));
  assert.ok(Math.abs(Miner.prototype.hashrate.call(miner) - 1000) < 60, 'and the speed is right');
});

test('(1.2.7) a node count from before --count-from is another season\'s, and this season\'s own lines stay', t => {
  const file = join(temp(t), 'nodes.json'), from = 1_800_000_000, said = [];
  const line = firstSeen => ({ firstSeen, lastSeen: from + 100, seconds: 300_000, longest: 9, version: '1.2.6', qualifiedAt: firstSeen + 50 });
  const before = JSON.stringify({ version: 1, updated: from, needed: 5, nodes: { [ana.address]: line(from - 500), [ben.address]: line(from) } });
  writeFileSync(file, before);
  const open = options => new NodeLog({ peers: { counted: () => new Map(), unnamed: 0 }, file, log: text => said.push(text), now: () => (from + 200) * 1000, ...options });
  assert.equal(open({}).view().total, 2, 'without a start all count, as before');
  const log = open({ from: from * 1000 });
  assert.deepEqual(log.view().nodes.map(row => row.address), [ben.address]);
  assert.equal(readFileSync(`${file}.before-${from}`, 'utf8'), before, 'the old file is kept');
  assert.equal(said.length, 1); assert.match(said[0], /^1 address in the node count was counted before/);
  log.close();
  assert.equal(open({ from: from * 1000 }).view().total, 1); assert.equal(said.length, 1, 'and a restart changes nothing');
});

// --- The folder's lock --------------------------------------------------------------------------------------------------

test('(1.2.7) the folder\'s lock: a half-written one is not free, and one without a process number doesn\'t block for good', t => {
  const folder = temp(t), lock = join(folder, 'lock'), long = new Date(Date.now() - 60_000);
  for (const left of ['', '-1', 'x', '999999999']) { writeFileSync(lock, left); utimesSync(lock, long, long); openStore(folder).close(); assert.equal(existsSync(lock), false, left); }
  writeFileSync(lock, ''); // another node has made it this moment, and writes its number next
  assert.throws(() => openStore(folder), /just starting/);
  assert.deepEqual(readdirSync(folder).sort(), ['blocks.dat', 'lock']);
});
test('(1.2.7) a node that closes takes only its own lock with it', t => {
  const folder = temp(t), lock = join(folder, 'lock'), store = openStore(folder);
  assert.equal(readFileSync(lock, 'utf8'), String(process.pid));
  writeFileSync(lock, String(process.ppid)); // someone deleted it by hand, and another node took the folder
  store.close();
  assert.equal(existsSync(lock), true);
});

test('(1.2.7) a node stopped while it cleared an old lock doesn\'t keep the next one out', t => {
  const folder = temp(t), lock = join(folder, 'lock'), clearing = `${lock}.clearing`, nine = new Date(Date.now() - 9_000);
  writeFileSync(lock, '999999999'); writeFileSync(clearing, '999999999'); // its number: that node is gone, so it goes at once
  let began = Date.now(); openStore(folder).close();
  assert.ok(Date.now() - began < 1000); assert.deepEqual(readdirSync(folder).sort(), ['blocks.dat']);
  writeFileSync(lock, '999999999'); writeFileSync(clearing, ''); utimesSync(clearing, nine, nine); // an older version's: it goes when 10 s old
  began = Date.now(); openStore(folder).close();
  assert.ok(Date.now() - began >= 900); assert.deepEqual(readdirSync(folder).sort(), ['blocks.dat']);
  writeFileSync(lock, '999999999'); writeFileSync(clearing, String(process.pid)); // a node that is clearing it right now
  assert.throws(() => openStore(folder), /can't be cleared/);
});

test('(1.2.7) of many nodes that start at the same moment on a lock left behind, one gets the folder', async t => {
  const folder = temp(t), start = Date.now() + 1500;
  writeFileSync(join(folder, 'lock'), '999999999');
  const code = `const { openStore } = await import(${JSON.stringify(join(CHAIN, 'store.js'))}); while (Date.now() < ${start});
    try { openStore(${JSON.stringify(folder)}); console.log('mine'); setTimeout(() => {}, 2500); } catch (error) { console.log(error.message.split(' ')[0]); }`;
  const runs = await Promise.all(Array.from({ length: 6 }, () => new Promise(done => execFile(process.execPath, ['--input-type=module', '-e', code], { timeout: 20_000 }, (error, out) => done(out.trim())))));
  assert.equal(runs.filter(out => out === 'mine').length, 1, runs.join(', '));
  assert.equal(runs.filter(out => out === 'Another').length, 5, runs.join(', '));
});

// --- check.js -----------------------------------------------------------------------------------------------------------

const NOW = 1_800_000_000;
const looked = (watch, options = {}, status = {}) => check({ url: 'node', now: NOW, get: async address => {
  if (address === 'node/status') return { network: 'n', genesis: 'g', height: 500, peers: 3, synced: true, ...status };
  if (address === 'node/reorgs') return typeof watch !== 'object' || Array.isArray(watch) ? watch : { since: NOW - 9000, limit: 6, now: NOW, tip: { height: 500, time: NOW - 60 }, reorgs: [], refused: [], ...watch };
  throw new Error('no answer');
}, ...options });

test('(1.2.7) after the node\'s clock ran ahead once, check.js still says each chain change, and says it once', async () => {
  const ahead = await looked({ now: NOW + 86_400 });
  const real = { time: NOW + 100, depth: 3, from: 496 }, future = { time: NOW + 86_000, depth: 2, from: 480 }; // the second from while the clock was ahead
  assert.equal((await looked({ now: NOW + 300, reorgs: [real] }, { seen: ahead.seen })).problems.length, 1, 'also with a state file from before, which has no time of ours');
  const next = await looked({ now: NOW + 300, reorgs: [future, real] }, { seen: ahead.seen, at: NOW });
  assert.equal(next.problems.length, 2, next.problems.join('\n')); assert.match(next.notes[0], /clock was set back/);
  const after = await looked({ now: NOW + 600, reorgs: [future, real] }, { seen: next.seen, at: NOW + 300, told: next.told });
  assert.deepEqual(after.problems, []);
});

test('(1.2.7) a malformed answer is a problem check.js names, next to the others it found', async () => {
  for (const watch of [{ reorgs: {} }, { refused: null }, { reorgs: [null] }, { reorgs: [{ time: 'x', depth: 3, from: 1 }] }, { refused: [{ time: 1e300, depth: 9, from: 1 }] }, { tip: 'x' }, { tip: null }, 'text', 7, []]) {
    const { problems, seen } = await looked(watch, { seen: NOW - 400 }, { synced: false });
    assert.equal(problems.length, 2, JSON.stringify(watch)); assert.match(problems[0], /hasn't caught up/); assert.match(problems[1], /isn't written the way/);
    assert.equal(seen, NOW - 400, 'the changes of this window are looked at next time');
  }
  assert.match((await looked({}, {}, { height: 'x' })).problems[0], /no block height/);
});

test('(1.2.7) check.js says one minute and one block', async () => {
  assert.match((await looked({ tip: { height: 500, time: NOW - 60 } }, { late: 1 })).problems[0], /^No block for 1 minute\. /);
  assert.match((await looked({ reorgs: [{ time: NOW, depth: 1, from: 499 }] }, { depth: 1 })).problems[0], /^The chain changed: 1 block from/);
  assert.match(pushesFor({ details: [] }, { since: NOW - 60, last: NOW, kinds: [] }, { now: NOW }).pushes[0].text, /It lasted 1 minute\.$/);
});
test('(1.2.7) check.js says when two nodes couldn\'t be compared', async () => {
  const get = async address => { if (address.endsWith('/status')) return { network: 'n', genesis: 'g', height: 500, peers: 1, synced: true }; throw new Error('404'); };
  assert.ok((await check({ url: 'node', compare: 'other', now: NOW, get })).problems.some(line => /couldn't be compared.*block 490/.test(line)));
});
test('(1.2.7) check.js doesn\'t read an answer without an end', async t => {
  const port = await serve(t, () => `{"network":"n","synced":true,"peers":3,"height":1,"pad":"${'x'.repeat(6_000_000)}"}`);
  assert.match((await check({ url: `http://127.0.0.1:${port}/api` })).problems[0], /doesn't answer/);
});

// --- The live screen ----------------------------------------------------------------------------------------------------

const block = height => ({ height, id: String(height).padStart(64, '0'), time: NOW + height, miner: ana.address, payments: 0, size: 200, took: 60 });
const nodeSays = height => ({ status: { network: 'nostra-test', height, tip: block(height).id, peers: 2, synced: true, difficulty: '1000', uptime: 90, mining: null, sync: { work: '1', best: '1' } },
  network: { id: 'nostra-test', version: '1', blockTime: 'About 60 seconds' }, stats: { power: 1 }, 'blocks?limit=40': Array.from({ length: Math.min(40, height) }, (_, i) => block(height - i)) });
const watching = (port, more, live = true) => {
  const code = `${live ? 'Object.assign(process.stdout, { isTTY: true, columns: 110, rows: 50 });' : ''}
    const { startScreen } = await import(${JSON.stringify(join(CHAIN, 'screen.js'))}); await startScreen({ port: ${port}, plain: ${!live} }); setTimeout(() => process.exit(0), ${more});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, NO_COLOR: '1' } });
  let said = '';
  child.stdout.on('data', chunk => { said += chunk; });
  return { text: () => said, ended: new Promise(done => child.once('close', () => done(said))) };
};
const shows = async (screen, what) => { for (const end = Date.now() + 10_000; !what.test(screen.text()) && Date.now() < end;) await wait(50); assert.match(screen.text(), what); };

test('(1.2.7) the live screen says that a node stopped answering, instead of its last "synced"', async t => {
  let up = true;
  const port = await serve(t, url => (up ? nodeSays(10)[url.slice(5)] : undefined));
  const screen = watching(port, 3500);
  await shows(screen, /NODE .*● synced/);
  up = false;
  const at = screen.text().length;
  assert.match((await screen.ended).slice(at), /NODE .*✕ no answer, old numbers/);
});

test('(1.2.7) nostra watch names a program that isn\'t a node, and one part that fails is not a silent node', async t => {
  const other = await serve(t, () => ({ hello: 'there' })), part = await serve(t, url => (url === '/api/stats' ? undefined : nodeSays(10)[url.slice(5)]));
  const frame = port => new Promise(done => execFile(process.execPath, [join(CHAIN, 'watch.js'), '--api', String(port), '--frame', '110'], { env: { ...process.env, NO_COLOR: '1' }, timeout: 20_000 }, (error, out, err) => done(out + err)));
  assert.match(await frame(other), /isn't a Nostra node/);
  assert.match(await frame(part), /NODE .*● synced/);
});

test('(1.2.7) many blocks at once are not a switch to another chain, and a switch still is', async t => {
  let height = 10, other = false;
  const port = await serve(t, url => {
    const answers = nodeSays(height);
    if (other) {
      for (const one of answers['blocks?limit=40']) if (one.height > 95) one.id = one.id.replace(/^0/, 'f');
      answers.status.tip = answers['blocks?limit=40'][0].id;
    }
    return answers[url.slice(5)];
  });
  const screen = watching(port, 6500, false);
  await shows(screen, /block 10 /);
  height = 100;
  await shows(screen, /#100 /);
  assert.doesNotMatch(screen.text(), /Switched/);
  other = true;
  assert.match(await screen.ended, /Switched to the network's heavier chain/);
});

// --- The tools ----------------------------------------------------------------------------------------------------------

test('(1.2.7) save-copy.sh takes an unfinished copy with it when it fails, and clears old ones', { skip: (!posix || root) && 'needs a file it may not read' }, t => {
  const folder = temp(t), from = join(folder, 'blocks'), to = join(folder, 'copies'), run = () => spawnSync('sh', [join(CHAIN, 'save-copy.sh'), from, to], { encoding: 'utf8', timeout: 20_000 });
  mkdirSync(from); mkdirSync(to);
  writeFileSync(join(from, 'blocks.dat'), 'blocks'); writeFileSync(join(from, 'refused.json'), '{}');
  chmodSync(join(from, 'refused.json'), 0);
  assert.notEqual(run().status, 0);
  assert.deepEqual(readdirSync(to), []);
  chmodSync(join(from, 'refused.json'), 0o600);
  const [old, running] = ['nostra-2026-01-01-000000.part', 'nostra-2026-01-02-000000.part'].map(name => join(to, name)), days = new Date(Date.now() - 3 * 86_400_000);
  mkdirSync(old); utimesSync(old, days, days); mkdirSync(running);
  const r = run();
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^Saved /);
  const left = readdirSync(to).sort();
  assert.equal(left.length, 2, left.join(', ')); assert.ok(left.includes('nostra-2026-01-02-000000.part'), 'one from a moment ago may still be at work');
  assert.deepEqual(readdirSync(join(to, left.find(name => !name.endsWith('.part')))).sort(), ['SHA256SUMS', 'blocks.dat.gz', 'refused.json']);
});

test('(1.2.7) a folder of services that can\'t be read doesn\'t end an update that is done', t => {
  const unreadable = join(temp(t), 'system');
  writeFileSync(unreadable, '');
  assert.deepEqual(servicesOf('/nowhere', unreadable), []);
});
