import './home.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { help, guide, kindOf, addressFrom, banner, noMiningHint, statusLine, syncLeft } from '../cli.js';
import { NODE_OPTIONS, readOptions } from '../options.js';
import { DEFAULT_NETWORK, mainnetLike, NETWORKS } from '../rules.js';
const HELP = help(NETWORKS[DEFAULT_NETWORK], DEFAULT_NETWORK);
// A stand-in for mainnet's entry, with another start time.
const MAIN = mainnetLike('Nostra', 'nostra-mainnet-1', NETWORKS.rehearsal.startTime, { seeds: ['seed1.nostra.sh:4200', 'seed2.nostra.sh:4200'], test: false, coin: 'N' });

// Other projects' names the copy must never use. Only their SHA-256 hashes are kept, so this public file doesn't
// spell them either. Each entry: the name's length in letters, and the hash of the name in lower case.
const BANNED_NAMES = [[7, '4810da9cba9a8d595cea669554afaf78af4b4cd045f6547af01fef68462d371e']];
const namesAnother = text => (text.toLowerCase().match(/[a-z]+/g) ?? []).some(word => BANNED_NAMES.some(([n, hash]) => {
  for (let i = 0; i + n <= word.length; i++) if (createHash('sha256').update(word.slice(i, i + n)).digest('hex') === hash) return true;
  return false;
}));

const start = join(import.meta.dirname, '..', 'start.js');
const run = (...args) => spawnSync(process.execPath, [start, ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, NO_COLOR: '1' } });

test('--help lists the commands and names the network', () => {
  const r = run('--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /nostra mine/);
  assert.match(r.stdout, /for the Nostra mainnet\./);
  assert.ok(!r.stdout.includes('—'));
});
test('an unknown option gets a clear message and exit 1', () => {
  const r = run('--bogus');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /doesn't know the option --bogus/);
});
test('a missing value names the option', () => {
  assert.throws(() => readOptions(NODE_OPTIONS, ['--threads'], 'nostra mine'), /--threads needs a value/);
});
test('banner and status line carry the facts', () => {
  const text = banner({ network: { name: 'Nostra testnet' }, version: '0.3.2', address: '0xabc', threads: 2, port: 1, api: 2, folder: '/x', public: false });
  assert.match(text, /test network/);
  assert.match(text, /2 threads/);
  assert.ok(!/Announces/.test(text));
  const announcing = banner({ network: { name: 'Nostra testnet' }, version: '0.3.4', reward: `0x${'ab'.repeat(32)}`, threads: 2, port: 1, api: 2, folder: '/x', public: true });
  assert.match(announcing, /Announces 0x(ab){32}/);
  for (const row of announcing.split('\n')) assert.ok(row.length <= 80, row);
  const line = statusLine({ height: 1204, peers: 1, uptime: 75, synced: true, mining: { hashrate: 1500, thisNode: 3, earned: '3000000000' } });
  assert.match(line, /#1,204  synced  peers 1/);
  assert.match(line, /1\.5 kH\/s/);
  assert.match(line, /found 3  earned 30 N/);
  assert.match(line, /up 1m15s/);
  assert.ok(line.length <= 80, line);
  const syncing = statusLine({ height: 29, peers: 1, uptime: 15, synced: false, sync: { work: '25', best: '100' }, mining: { hashrate: 86, thisNode: 0 } });
  assert.match(syncing, /syncing 25%/);
  // While syncing, blocks mined on the old tip are soon dropped: no found or earned count until synced
  const early = statusLine({ height: 5, peers: 5, uptime: 30, synced: false, sync: { work: '1', best: '1000' }, mining: { hashrate: 86, thisNode: 5, earned: '44591000000' } });
  assert.match(early, /86 H\/s  found: once synced  up 30s/);
  assert.doesNotMatch(early, /earned|found 5/);
  assert.ok(early.length <= 80, early);
  // A node alone (no peers, so not called synced) still counts what it mines
  assert.match(statusLine({ height: 9, peers: 0, synced: false, mining: { hashrate: 86, thisNode: 2, earned: '2000000000' } }), /found 2  earned 20 N/);
  assert.match(statusLine({ height: 84, peers: 1, synced: false, sync: { work: '4', best: '1000' } }), /syncing 0\.4%/);
  assert.match(statusLine({ height: 0, peers: 0, miningPaused: true }), /#0  no peers yet  peers 0/);
  for (const row of text.split('\n')) assert.ok(row.length <= 80, row);
});
test('help text has no em dash or emoji', () => {
  assert.ok(!/[—\u{1F300}-\u{1FAFF}]/u.test(HELP));
});

test('the words follow the network: testnet, rehearsal and mainnet each say what they are', () => {
  assert.equal(DEFAULT_NETWORK, 'mainnet'); // this release's default
  assert.deepEqual([kindOf(NETWORKS.testnet), kindOf(NETWORKS.local), kindOf(NETWORKS.rehearsal), kindOf(MAIN)], ['test', 'test', 'rehearsal', 'main']);
  const test = help(NETWORKS.testnet, 'testnet');
  assert.match(test, /for the Nostra testnet \(testnet software\)/);
  assert.match(test, /mine testnet N to an address/);
  assert.match(test, /open port 4300\)/);
  assert.match(test, /default: nostra\.sh:4300\)/);
  assert.match(test, /--reward <0x\.\.\.>/);
  const main = help(MAIN, 'mainnet');
  assert.match(main, /for the Nostra mainnet\./);
  assert.match(main, /nostra update           update to the newest release \(--check: only say if\n/); // from 1.2.1
  assert.match(main, /mine N to an address/);
  assert.match(main, /open port 4200\)/);
  assert.match(main, /default 4210\)/);
  assert.match(main, /default: the network's seed nodes\)/);
  assert.match(main, /mainnet \(default\), testnet, or local\n/);
  assert.ok(!/testnet N|test network/.test(main), 'no testnet words on mainnet');
  assert.match(main, /--reward <0x\.\.\.>        on the testnet: announce/); // from 1.2.5: every option is in the help
  const rehearsal = help(NETWORKS.rehearsal, 'rehearsal');
  assert.match(rehearsal, /for the Nostra mainnet rehearsal \(test coins\)/);
  assert.match(rehearsal, /mine rehearsal N/);
  for (const text of [main, rehearsal]) for (const line of text.split('\n')) assert.ok(line.length <= 80, line);
  const shown = network => banner({ network, version: '9.9.9', port: network.port, api: network.api, folder: '/x' });
  assert.match(shown(NETWORKS.testnet), /nostra-testnet-1 \(test network\)/);
  assert.match(shown(NETWORKS.rehearsal), /nostra-rehearsal-1 \(rehearsal: test coins, not the mainnet\)/);
  assert.ok(!/\(/.test(shown(MAIN).split('\n').find(line => /Network/.test(line))), 'the mainnet banner has no note in brackets');
  assert.match(guide(NETWORKS.testnet), /a wallet for your testnet N/);
  assert.match(guide(MAIN), /a wallet for your N\./);
  assert.match(guide(MAIN), /These coins are real/);
});

const tool = (file, args, env = {}) => spawnSync(process.execPath, [join(import.meta.dirname, '..', file), ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, NO_COLOR: '1', ...env } });
const noTrace = r => assert.ok(!/\n\s+at |node:internal|ERR_PARSE_ARGS/.test(r.stdout + r.stderr), r.stderr);

test('help fits 80 columns', () => {
  for (const line of HELP.split('\n')) assert.ok(line.length <= 80, line);
});
test('an address after the options is read as the address to mine to', () => {
  const r = run('--threads', '1', '0xdeadbeef');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /address .*isn't right/);
  assert.ok(!/Unexpected argument/.test(r.stderr));
  noTrace(r);
});
test('nostra node with an address says it does not mine', () => {
  const r = tool('start.js', ['0x' + 'a'.repeat(64)], { NOSTRA_COMMAND: 'node' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /doesn't mine/);
});
test('a wrong time after --count-from, or --count-from alone, gets a clear message', () => {
  for (const time of ['tomorrow', '2026-12-10', '2026-12-10T05:00:00', '2026-13-40T05:00:00Z', '1797000000']) {
    const r = run('--network', 'local', '--count-nodes', '--count-from', time);
    assert.equal(r.status, 1, time);
    assert.match(r.stderr, /after --count-from isn't right\. Write it like 2026-12-10T05:00:00Z\./);
    noTrace(r);
  }
  const r = run('--network', 'local', '--count-from', '2026-12-10T05:00:00Z');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /only works together with --count-nodes/);
  noTrace(r);
});
test('a wrong address after --reward gets a clear message', () => {
  const r = run('--network', 'local', '--reward', '0xdeadbeef');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /after --reward isn't right/);
  noTrace(r);
  assert.match(help(NETWORKS.testnet, 'testnet'), /--reward <0x\.\.\.>/);
});
test('two addresses or a stray word get a clear message', () => {
  assert.throws(() => addressFrom(['0x1', '0x2']), /one address/);
  assert.throws(() => addressFrom(['hello']), /doesn't know "hello"/);
  assert.equal(addressFrom([], { mine: '0xabc' }), '0xabc');
});
test('wallet and watch take --help and explain a wrong option without a stack trace', () => {
  for (const file of ['wallet.js', 'watch.js']) {
    const help = tool(file, ['--help'], { NOSTRA_WALLET: '/nonexistent/wallet.json' });
    assert.equal(help.status, 0, file);
    noTrace(help);
    const bad = tool(file, ['--bogus']);
    assert.equal(bad.status, 1, file);
    assert.match(bad.stderr, /doesn't know the option --bogus/);
    noTrace(bad);
  }
});
test('the copy follows the house rules', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const root = join(import.meta.dirname, '..', '..');
  const { existsSync } = await import('node:fs');
  // In the release the launchers and the main README sit one folder up. A checkout with only chain/ has none there.
  const files = [...['README.md', 'nostra', 'nostra.cmd'].filter(f => existsSync(join(root, f))), 'chain/README.md', ...readdirSync(join(root, 'chain')).filter(f => f.endsWith('.js')).map(f => `chain/${f}`)];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.ok(!text.includes('—'), `em dash in ${file}`);
    assert.ok(!/no value|worth nothing|worthless/i.test(text), `banned phrase in ${file}`);
    assert.ok(!namesAnother(text), `another project's name in ${file}`);
  }
});

test('nostra mine with no address and no terminal says why it does not mine', () => {
  assert.match(noMiningHint(false), /no wallet\. Run nostra wallet new, then nostra mine/);
  assert.match(noMiningHint(true), /no terminal .*nostra mine 0x\.\.\./);
  for (const text of [noMiningHint(false), noMiningHint(true)]) assert.ok(text.length <= 160 && !text.includes('—'), text);
});
test('the hint shows when nostra mine runs without a terminal, and not for a plain node', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { freePort } = await import('./helpers.js');
  const dir = mkdtempSync(join(tmpdir(), 'nostra-hint-'));
  const startUntil = async command => {
    const [port, api] = [await freePort(), await freePort()];
    const child = spawn(process.execPath, [start, '--network', 'local', '--port', String(port), '--api', String(api), '--folder', join(dir, `data-${port}`), '--plain'],
      { env: { ...process.env, NO_COLOR: '1', NOSTRA_COMMAND: command, NOSTRA_WALLET: join(dir, 'none.json') }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    // The hint comes before the node opens; "API" is in the start lines that follow it.
    for (let waited = 0; waited < 15000 && !/Not mining|API/.test(out); waited += 100) await new Promise(r => setTimeout(r, 100));
    child.kill('SIGINT');
    await new Promise(r => child.once('exit', r));
    return out;
  };
  try {
    const mine = await startUntil('mine');
    assert.match(mine, /Not mining: no address was given and there is no wallet\. Run nostra wallet new/);
    const plain = await startUntil('');
    assert.ok(!/Not mining/.test(plain), plain);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('(1.2.2) while loading or syncing, the line says block X of Y and about how many minutes are left, under 80 columns', () => {
  const loading = { height: 2337, peers: 6, uptime: 77, synced: false, miningPaused: true, loading: true, sync: { work: '25', best: '100', height: 6889, pace: 330 }, mining: { hashrate: 0, thisNode: 0 } };
  assert.equal(syncLeft(loading), 'block 2,337 of 6,889, about 14 min left');
  const line = statusLine(loading);
  assert.match(line, /loading the chain: block 2,337 of 6,889, about 14 min left  peers 6/);
  assert.ok(line.length <= 80, line);
  const big = statusLine({ ...loading, height: 123456, sync: { ...loading.sync, height: 999999, pace: 5 } });
  assert.match(big, /about 2,922 h left/);
  assert.ok(big.length <= 80, big);
  // While the height is projected from the newest header's time: "of about Y".
  assert.equal(syncLeft({ height: 1170, sync: { height: 7480, exact: false, pace: 330 } }), 'block 1,170 of about 7,480, about 20 min left');
  const projected = statusLine({ ...loading, height: 1170, sync: { ...loading.sync, height: 7480, exact: false } });
  assert.match(projected, /loading the chain: block 1,170 of about 7,480, about 20 min left/);
  assert.ok(projected.length <= 80, projected);
  // A node that doesn't mine: "syncing: block X of Y".
  assert.match(statusLine({ height: 10, peers: 2, synced: false, sync: { work: '1', best: '9', height: 70, pace: 30 } }), /syncing: block 10 of 70, about 2 min left/);
  // No pace yet: no minutes. Nothing left to fetch: the old words.
  assert.equal(syncLeft({ height: 10, sync: { height: 70, pace: 0 } }), 'block 10 of 70');
  assert.equal(syncLeft({ height: 70, sync: { height: 70, pace: 30 } }), null);
  assert.match(statusLine({ height: 1204, peers: 1, uptime: 75, synced: true, sync: { height: 1204, pace: 1 }, mining: { hashrate: 1500, thisNode: 3, earned: '3000000000' } }), /#1,204  synced/);
});
