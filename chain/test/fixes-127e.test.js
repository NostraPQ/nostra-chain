// 1.2.7, the fifth round: small fixes in the wallet, the alarm and the screen. Ports are free ones the system picks.
import { HOME } from './home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { exportBackup } from '../backup.js';
import { toHex } from '../bytes.js';
import { check } from '../check.js';
import { statusLine } from '../cli.js';
import { startNode } from '../node.js';
import { createKeys, decodePayment, keysAddress } from '../payment.js';
import { TYPES } from '../peers.js';
import { NETWORKS, REWARD_WAIT } from '../rules.js';
import { startScreen } from '../screen.js';
import { saveWallet } from '../wallet-file.js';
import { freePort, mineMany, newChain, pay, person } from './helpers.js';

const [ana, ben] = ['ana', 'bob'].map(person), CHAIN = join(import.meta.dirname, '..'), PASSWORD = 'only for this test 123';
const temp = t => { const folder = mkdtempSync(join(import.meta.dirname, '.tmp-')); t.after(() => rmSync(folder, { recursive: true, force: true })); return folder; };
const envIn = folder => ({ PATH: process.env.PATH, HOME, USERPROFILE: HOME, NO_COLOR: '1', NOSTRA_LAUNCHER: '1', NOSTRA_WALLET: join(folder, 'wallet.json'), NOSTRA_WALLETS: join(folder, 'wallets'), NOSTRA_PASSWORD: PASSWORD });
const run = (env, words, before = []) => new Promise(done => execFile(process.execPath, [...before, join(CHAIN, 'wallet.js'), ...words], { env, timeout: 60_000 }, (error, out, err) => done({ code: error ? error.code : 0, out, err })));
// A made-up node: `answer` gives what it says to a path, or undefined for a 404.
async function serve(t, answer) {
  const server = createServer((request, response) => {
    const got = answer(request.url.replace(/^\/api\//, '').replace(/\?.*/, ''));
    if (got === null) return; // no answer at all
    response.writeHead(got === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(got ?? { error: 'no' }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done)); t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

// --- Which wallet a printed command is about -------------------------------------------------------------------------

test('(1.2.7) the command for the 24 words names the main wallet when another one is the default', async t => {
  const env = envIn(temp(t)), make = async (...words) => (await run(env, ['new', '--json', ...words])).err;
  assert.match(await make('--name', 'savings'), /export-backup --words --wallet savings$/m);
  assert.equal((await run(env, ['use', 'savings'])).code, 0);
  assert.match(await make(), /export-backup --words --wallet main$/m);
  const one = envIn(temp(t));
  assert.match((await run(one, ['new', '--json'])).err, /export-backup --words$/m, 'the only wallet needs no name');
});

// --- A program in a terminal, as far as it can tell -------------------------------------------------------------------------

function inTerminal(t, program, words, env, stdin = false) {
  const file = join(CHAIN, program), code = `for (const s of [${stdin ? 'process.stdin, ' : ''}process.stdout]) Object.defineProperty(s, 'isTTY', { value: true });
    process.argv = [process.argv[0], ...${JSON.stringify([file, ...words])}]; await import(${JSON.stringify(file)});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...env, TERM: 'xterm' } });
  t.after(() => child.kill('SIGKILL'));
  const seen = { child, out: '', over: new Promise(done => child.once('close', done)) };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { seen.out += chunk; });
  seen.until = async what => { for (const end = Date.now() + 20_000; !what.test(seen.out); await new Promise(done => setTimeout(done, 5))) if (Date.now() > end || child.exitCode !== null) throw new Error(`Never came: ${what}\n${seen.out}`); };
  return seen;
}

test('(1.2.7) ... and so does the offer to mine, when it says how to check a wallet\'s address', async t => {
  const folder = temp(t), env = envIn(folder);
  await run(env, ['new', '--json']); await run(env, ['new', '--json', '--name', 'savings']);
  const other = join(folder, 'home'); fs.mkdirSync(other); // a user who never opened them
  const seen = inTerminal(t, 'start-node.js', ['--network', 'instant', '--plain', '--folder', join(folder, 'node'), '--port', String(await freePort()), '--api', String(await freePort())],
    { ...env, HOME: other, USERPROFILE: other, NOSTRA_COMMAND: 'mine' }, true);
  await seen.until(/\[Y\/n\]/);
  assert.match(seen.out, /To check it: nostra wallet receive --wallet main$/m);
});

// --- A refused branch that grows ---------------------------------------------------------------------------------------

const looked = (now, refused, options) => check({ url: 'x', now, ...options, get: async url => (url.endsWith('/status') ? { network: 'n', synced: true, peers: 3, height: 10 }
  : { since: 1, limit: 6, now, tipSince: now, tip: { height: 10, time: now }, reorgs: [], refused }) });

test('(1.2.7) a refused branch that keeps growing is said once, and a new one between two checks isn\'t missed', async () => {
  let now = 1000;
  const chain = newChain({ now: () => now }), root = chain.best[0], ends = {};
  const grow = name => { const parent = ends[name] ?? root, height = parent.height + 1; ends[name] = { id: `${name}${height}`.padEnd(64, '0'), parent, height, work: BigInt(height * 10) }; chain.noteRefused(ends[name]); };
  grow('a');
  let last = {};
  const look = async () => { const result = await looked(now, [...chain.refused.values()], { seen: last.seen, told: last.told, at: last.at }); last = { ...result, at: now }; return result.problems.length; };
  const said = [];
  for (let i = 0; i < 5; i++) {
    now += 5; said.push(await look());
    now += 55; grow('a');
    if (i === 2) grow('b'); // a second branch, first seen between two checks
  }
  assert.deepEqual(said, [1, 0, 0, 1, 0]);
});

test('(1.2.7) ... also after the clock was set back, and an older node\'s list, without `first`, works as before', async () => {
  const branch = { first: 5000, time: 5000, from: 3, depth: 4 }; // from while the clock was ahead
  const one = await looked(2000, [branch], { seen: 1900 });
  assert.equal(one.problems.length, 1);
  const two = await looked(2060, [{ ...branch, time: 2050, depth: 5 }], { seen: one.seen, told: one.told });
  assert.equal(two.problems.length, 0, 'it grew, and was said');
  const old = { time: 1950, from: 3, depth: 4 };
  assert.equal((await looked(2000, [old], { seen: 1900 })).problems.length, 1);
  assert.equal((await looked(2060, [old], { seen: 2000 })).problems.length, 0);
  assert.match((await looked(2000, [{ ...old, first: 'x' }], { seen: 1900 })).problems[0], /isn't written the way/);
});

// --- Loading, with no other node ------------------------------------------------------------------------------------------

test('(1.2.7) a node that is still loading the chain says so with no other node too, and still waits for a node first', async t => {
  const logs = [], api = await freePort();
  const node = await startNode({ network: { ...NETWORKS.instant, pauseAlone: true }, folder: temp(t), port: await freePort(), api, peers: [], links: 'off', log: line => logs.push(line) });
  t.after(() => node.close());
  const status = async () => (await fetch(`http://127.0.0.1:${api}/api/status`)).json();
  let now = await status();
  assert.deepEqual([now.peers, now.miningPaused, now.loading], [0, true, true]);
  assert.equal(node.paused(), 'peers', 'the reason stays');
  node.chain.alone = false; now = await status();
  assert.deepEqual([now.miningPaused, now.loading], [true, false], 'cut off a moment ago, with the whole chain');
});

test('(1.2.7) ... and the words of the screen and the status line for a miner with no other node stay', async t => {
  const mining = { address: ana.address, hashrate: 5, average: 5, history: [], threads: 1, blocks: 0, thisNode: 0, earned: '0', spendable: '0', nextUnlock: null };
  const status = { network: 'n', height: 0, tip: 't', difficulty: '1', peers: 0, synced: false, miningPaused: true, loading: true, waiting: 0, uptime: 600, sync: { work: '1', best: '1' }, mining };
  const port = await serve(t, path => ({ status, network: { id: 'n', version: '1', blockTime: '60 s' }, stats: { power: 0 } })[path]);
  const frame = async () => (await startScreen({ port, frame: 100 })).text.replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(await frame(), /Mining paused {2}no other node to talk to/);
  assert.match(statusLine(status), /mining paused, no peers/);
  status.peers = 2; // the other words are for a node that has others
  assert.match(await frame(), /Loading the chain/); assert.match(statusLine(status), /loading the chain/);
});

// --- The terminal after Ctrl+C -----------------------------------------------------------------------------------------------

// Whether the program left the terminal as it found it: the normal screen, with a cursor.
const restored = out => out.lastIndexOf('\x1b[?1049h') <= out.lastIndexOf('\x1b[?1049l') && out.lastIndexOf('\x1b[?25l') <= out.lastIndexOf('\x1b[?25h');

test('(1.2.7) Ctrl+C or TERM while the node starts leaves the terminal as it was', { timeout: 60_000 }, async t => {
  const folder = temp(t), ports = async () => ['--port', String(await freePort()), '--api', String(await freePort())];
  for (const [signal, when] of [['SIGINT', /Opening the chain/], ['SIGTERM', /Opening the chain/], ['SIGINT', /\x1b\[\?1049h/], ['SIGTERM', /\x1b\[\?1049h/]]) {
    const seen = inTerminal(t, 'start-node.js', ['--network', 'local', '--folder', join(folder, 'node'), ...await ports()], envIn(folder));
    await seen.until(when); seen.child.kill(signal); await seen.over;
    assert.ok(restored(seen.out), `${signal} at ${when}: ${JSON.stringify(seen.out.slice(-200))}`);
    if (when.source.includes('1049h')) { assert.match(seen.out, /Stopped\. The chain is saved/); assert.equal(seen.child.exitCode, 0); assert.ok(!readdirSync(join(folder, 'node')).includes('lock'), 'the node was closed'); }
  }
  // The later, orderly stop.
  const seen = inTerminal(t, 'start-node.js', ['--network', 'local', '--folder', join(folder, 'node'), ...await ports()], envIn(folder));
  await seen.until(/LOG/); await new Promise(done => setTimeout(done, 500)); seen.child.kill('SIGINT'); await seen.over;
  assert.ok(restored(seen.out)); assert.match(seen.out, /\x1b\[\?1049l[^]*Stopped\. The chain is saved/);
});

test('(1.2.7) ... and so does nostra watch, while the node hasn\'t answered yet', async t => {
  const port = await serve(t, () => null), seen = inTerminal(t, 'watch.js', ['--api', String(port)], envIn(temp(t)));
  await seen.until(/\x1b\[\?1049h/); seen.child.kill('SIGINT'); await seen.over;
  assert.ok(restored(seen.out));
});

// --- A payment, by the word of a node that isn't synced --------------------------------------------------------------------------

test('(1.2.7) tx says when the node isn\'t synced, and calls nothing settled then', async t => {
  const key = NETWORKS.mainnet ? 'mainnet' : 'rehearsal', network = NETWORKS[key], payment = decodePayment(pay(ana, ben, { on: network }), network), { id } = payment;
  const status = { network: network.name, height: 9000, tip: 't', peers: 3, synced: false, catchingUp: true };
  const seen = { id, kind: 'payment', height: 8000, confirmations: 1001, time: 1_800_000_000 };
  const port = await serve(t, path => ({ status, [`payments/${id}`]: seen, [`signed/${id}`]: { payment: toHex(payment.bytes) } })[path]);
  const env = envIn(temp(t)), tx = (...more) => run(env, ['tx', id, '--network', key, '--api', String(port), ...more]);
  const old = JSON.parse((await tx('--json')).out);
  assert.deepEqual([old.synced, old.settled, old.settledAt, old.status], [false, false, 100, 'confirmed']);
  const shown = (await tx()).out;
  assert.match(shown, /This node is still catching up \(block 9,000\), so these numbers are old\./); assert.doesNotMatch(shown, /settled/);
  Object.assign(status, { synced: true, catchingUp: false });
  const good = JSON.parse((await tx('--json')).out);
  assert.deepEqual([good.synced, good.settled], [true, true]);
  const well = (await tx()).out;
  assert.match(well, /1,001 confirmations, settled/); assert.doesNotMatch(well, /catching up/);
});

// --- A wallet file that survives a power cut --------------------------------------------------------------------------------------

test('(1.2.7) a wallet file is on the disk before it takes the old one\'s place, and its folder after', t => {
  const folder = temp(t), file = join(folder, 'wallet.json'), steps = [], names = new Map(), real = { ...fs };
  writeFileSync(file, 'old', { mode: 0o600 });
  let windows = false;
  t.mock.method(fs, 'openSync', (path, ...more) => {
    if (windows && path === folder) throw Object.assign(new Error('no'), { code: 'EPERM' });
    const open = real.openSync(path, ...more); names.set(open, path); return open;
  });
  t.mock.method(fs, 'fsyncSync', open => { steps.push(['on disk', names.get(open), names.get(open) === folder ? '' : readFileSync(names.get(open), 'utf8')]); real.fsyncSync(open); });
  t.mock.method(fs, 'renameSync', (from, to) => { steps.push(['rename', from]); real.renameSync(from, to); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const text = saveWallet(file, { a: 1 });
  assert.deepEqual(steps, [['on disk', `${file}.new`, text], ['rename', `${file}.new`], ['on disk', folder, '']]);
  assert.equal(readFileSync(file, 'utf8'), text);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  windows = true; // a folder can't be opened there
  assert.equal(saveWallet(file, { a: 2 }), readFileSync(file, 'utf8'));
  assert.deepEqual(readdirSync(folder), ['wallet.json']);
});

// --- A height that is far too low ---------------------------------------------------------------------------------------------------

test('(1.2.7) nothing is signed for a node whose height is below the newest checkpoint', async t => {
  const env = envIn(temp(t)); await run(env, ['new', '--json']);
  const network = NETWORKS.testnet, newest = Math.max(...Object.keys(network.checkpoints).map(Number));
  const status = { network: network.name, height: 0, tip: 't', peers: 3, synced: true, catchingUp: false };
  const account = { balance: '0', spendable: '0', nonce: '0', nextNonce: '0', keysStored: false, generation: 0, payments: [], count: 0 };
  const port = await serve(t, path => (path === 'status' ? status : path.startsWith('accounts/') ? account : undefined));
  const send = (command = ['send', ben.address, '1', '--yes']) => run(env, [...command, '--network', 'testnet', '--api', String(port)]);
  for (const height of [0, 100, newest - 1]) {
    status.height = height;
    for (const command of [undefined, ['change-keys', '--yes']]) assert.match((await send(command)).err, /but it was at block 3,350 already when this version was made\. Nothing was signed\./, `${height}`);
  }
  // Every height an honest node can have gets past it, however slow the chain is.
  for (const height of [newest, newest + 1]) { status.height = height; assert.match((await send()).err, /Not enough N/, `${height}`); }
});

// --- The keys in memory ---------------------------------------------------------------------------------------------------------------------

test('(1.2.7) the signing keys are wiped after send and after change-keys', { timeout: 120_000 }, async t => {
  // Counts the ML-DSA-65 secret keys (4,032 bytes) that were there and are zeroed.
  const count = `const { fill } = Uint8Array.prototype; let wiped = 0;
    Uint8Array.prototype.fill = function (value, ...more) { if (this.length === 4032 && value === 0 && !more.length && this.some(Boolean)) wiped++; return fill.call(this, value, ...more); };
    process.on('exit', () => process.stderr.write('wiped ' + wiped + '\\n'));`;
  for (const old of [false, true]) {
    const folder = temp(t), env = envIn(folder), file = env.NOSTRA_WALLET, api = await freePort();
    const node = await startNode({ network: { ...NETWORKS.instant }, folder: join(folder, 'node'), port: await freePort(), api }); t.after(() => node.close());
    if (old) { const keys = createKeys(); writeFileSync(file, JSON.stringify({ address: keysAddress(keys), backup: JSON.parse(await exportBackup(keys, PASSWORD)) })); }
    else await run(env, ['new', '--json']);
    const { address } = JSON.parse(readFileSync(file, 'utf8'));
    mineMany(node.chain, 3, { miner: address }); mineMany(node.chain, REWARD_WAIT + 1);
    const wiped = async words => {
      const done = await run(env, [...words, '--network', 'instant', '--api', String(api)], ['--import', `data:text/javascript,${encodeURIComponent(count)}`]);
      assert.equal(done.code, 0, done.err); return Number(/wiped (\d+)/.exec(done.err)[1]);
    };
    // Opens the file and signs nothing: what checking its address wipes by itself. From 1.2.8 export-backup also wipes the keys it
    // opened only to check the password (1 more), which send and change-keys don't open.
    const before = (await wiped(['export-backup', join(folder, 'copy.json')])) - 1;
    assert.equal(await wiped(['send', ben.address, '1', '--yes', '--no-wait']), before + 1, 'the keys that signed');
    assert.equal(node.queue.size, 1);
    mineMany(node.chain, 1, { payments: node.queue.pick().map(p => p.bytes) });
    assert.equal(await wiped(['change-keys', '--yes']), before + 2, 'and with a key change the new ones too');
    mineMany(node.chain, 1, { payments: node.queue.pick().map(p => p.bytes) });
    assert.equal(node.chain.account(address).generation, 1, 'the change was signed before that');
    assert.equal((await run(env, ['send', ben.address, '2', '--yes', '--no-wait', '--network', 'instant', '--api', String(api)])).code, 0, 'and the new keys sign');
    assert.equal(node.queue.size, 1);
  }
});

// --- A block that arrives while the node stops ---------------------------------------------------------------------------

test('(1.2.7) a block that had arrived when the node stopped is not saved after its file is closed', { timeout: 30_000 }, async t => {
  const port = await freePort(), start = options => startNode({ network: NETWORKS.instant, folder: temp(t), peers: [], retry: 200, log: () => {}, ...options });
  const full = await start({ port }); t.after(() => full.close());
  mineMany(full.chain, 5);
  const node = await start({ port: await freePort(), links: 'off' }), { peers } = node, handle = peers.handle; // plain messages: easy to recognise
  t.after(() => node.close());
  const append = node.chain.store.append, late = [];
  let stopped = false;
  node.chain.store.append = bytes => { if (stopped) late.push(bytes.length); else return append(bytes); };
  const seen = new Promise(done => {
    peers.handle = async function (peer, type, body) {
      if (type !== TYPES.block || stopped) return handle.call(this, peer, type, body);
      await node.close(); // the node stops while this block is in hand
      stopped = true;
      try { return await handle.call(this, peer, type, body); } finally { setImmediate(done); }
    };
  });
  peers.dial(`127.0.0.1:${port}`);
  await seen;
  assert.deepEqual(late, []);
  assert.equal(node.chain.tip.height, 0);
  await node.close(); // a second close does nothing
});
