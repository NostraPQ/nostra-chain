// The live screen (watch.js) only reads the API. Here it draws one screen of a node that mines, at 80 columns and wider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startNode } from '../node.js';
import { rewardAt } from '../rules.js';
import { wantsScreen } from '../screen.js';
import { mineMany, network, person, until } from './helpers.js';

const run = promisify(execFile);
const ana = person('ana');
const screen = async (api, ...words) => (await run(process.execPath, [join(import.meta.dirname, '..', 'watch.js'), '--api', String(api), ...words], { env: { ...process.env, NO_COLOR: '1' } })).stdout;

test('the live screen shows the mark, the stats, the miner and the newest blocks, and fits the window', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4304, api: 4319, mine: ana.address });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  await until(() => node.chain.tip.height >= 1);
  await node.miner.close(); // stop mining, so the numbers hold still
  mineMany(node.chain, 2, { miner: ana.address });
  const status = await (await fetch('http://127.0.0.1:4319/api/status')).json();
  assert.equal(status.mining.address, ana.address);
  assert.ok(status.mining.blocks >= 3 && BigInt(status.mining.earned) >= 30n * 10n ** 8n);
  // The blocks its own miner found are marked; the two made here pay the same address but weren't mined by the node.
  assert.ok(status.mining.thisNode >= 1 && status.mining.thisNode === status.mining.blocks - 2);
  assert.ok(Array.isArray(status.mining.history));
  // For the odds (odds.js): the next block's reward, and the closest try of the day (here every try is a block).
  assert.equal(status.mining.reward, String(rewardAt(network, status.height + 1)));
  assert.equal(status.mining.best.day, new Date().toISOString().slice(0, 10));
  assert.ok(status.mining.best.closest >= 100 && status.mining.best.nearMisses === 0, JSON.stringify(status.mining.best));
  const blocks = await (await fetch('http://127.0.0.1:4319/api/blocks?limit=5')).json();
  assert.equal(blocks[0].thisNode, undefined);
  assert.equal(blocks.at(-1).thisNode, true);

  for (const width of [60, 80, 120]) {
    const text = await screen(4319, '--frame', String(width));
    const lines = text.trimEnd().split('\n');
    assert.ok(lines.every(line => [...line].length <= width), `every line fits ${width} columns`);
    assert.match(text, /██████/); // the N
    assert.match(text, /▀▀█▀▀/); // the T of NOSTRA
    assert.match(text, /post-quantum proof of work/);
    assert.match(text, new RegExp(`Height +${node.chain.tip.height}`));
    assert.match(text, /Mining #|Mining paused/);
    assert.match(text, new RegExp(`#${node.chain.tip.height}`)); // the newest block in the chain
    assert.match(text, /0x[0-9a-f]{4}…[0-9a-f]{4}/);
    assert.match(text, /── MINER/);
    assert.match(text, /Hashrate .*avg/);
    assert.match(text, /This node +★ \d+ found/);
    assert.match(text, /Same address +2 /);
    assert.match(text, /same address/); // a block in the chain or log
    assert.match(text, /★ this node/);
    assert.match(text, /Last 30 min +[▁▂▃▄▅▆▇█]+/);
    assert.match(text, /Waiting +0 payments/);
    assert.match(text, /Block every/);
    assert.match(text, /Next 24 h/);
    assert.match(text, /Per day/);
    assert.match(text, /Closest try +a block/); // "today" too, from 80 columns
    assert.match(text, /Near-misses +0 today/);
    assert.match(text, /Spendable/);
    assert.match(text, /── LOG/);
    assert.match(text, /\d\d:\d\d:\d\d +■ #\d+/); // a block line with its time
  }
  // Piped (not a terminal), it prints plain lines.
  const plain = await new Promise(resolve => {
    const child = execFile(process.execPath, [join(import.meta.dirname, '..', 'watch.js'), '--api', '4319'], { env: { ...process.env, NO_COLOR: '1' } });
    let text = '';
    child.stdout.on('data', chunk => {
      text += chunk;
      if (text.split('\n').length > 3) child.kill();
    });
    child.on('exit', () => resolve(text));
  });
  assert.match(plain, /nostra-instant +block \d+/);
  assert.doesNotMatch(plain, /\x1b\[/);
  // start.js draws the screen in a real terminal, and not with --plain. Under systemd the output is the journal, not
  // a terminal, so it gets plain lines; a terminal opened from a systemd session is still a terminal (0.3.2).
  const tty = { isTTY: true };
  assert.equal(wantsScreen({ mine: ana.address }, {}, tty), true);
  assert.equal(wantsScreen({ mine: ana.address, plain: true }, {}, tty), false);
  assert.equal(wantsScreen({}, {}, tty), true); // a node that doesn't mine gets the screen too, without the miner
  assert.equal(wantsScreen({ mine: ana.address }, {}, { isTTY: false }), false);
  assert.equal(wantsScreen({ mine: ana.address }, { INVOCATION_ID: 'x' }, tty), true);
  assert.equal(wantsScreen({ mine: ana.address }, { INVOCATION_ID: 'x' }, { isTTY: false }), false);
  assert.equal(wantsScreen({ mine: ana.address }, { TERM: 'dumb' }, tty), false);
  // A wrong port gets a plain message, not a crash, and exit code 1 (1.2.7).
  await assert.rejects(screen(4399, '--frame', '80'), error => error.code === 1 && /No node answers at 127\.0\.0\.1:4399/.test(error.stdout));
});

test('while a node catches up with its peers, the screen shows how far the sync has come', async t => {
  const { createServer } = await import('node:http');
  const status = {
    network: 'testnet', height: 120, tip: 'ab'.repeat(32), difficulty: '1000', peers: 2, synced: false, miningPaused: false, waiting: 0, uptime: 60,
    sync: { work: '250', best: '1000' }, mining: { address: ana.address, threads: 1, hashrate: 0, average: 0, blocks: 5, thisNode: 5, earned: '44591000000', history: [] },
  };
  const answers = { status, network: { name: 'testnet', blockTime: 'About 120 seconds' }, blocks: [] };
  const server = createServer((request, response) => {
    const key = request.url.replace('/api/', '').split(/[/?]/)[0];
    response.writeHead(key in answers ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answers[key] ?? { error: 'no' }));
  });
  await new Promise(done => server.listen(4398, '127.0.0.1', done));
  t.after(() => server.close());
  const text = await screen(4398, '--frame', '100');
  assert.match(text, /Syncing\s+█+░+\s+25\.0%\s+block 120/);
  assert.doesNotMatch(text, /Mining #/);
  // blocks mined on the old tip while syncing are soon dropped: no found or earned count yet
  assert.match(text, /This node +counts once synced/);
  assert.match(text, /Earned +counts once synced/);
  assert.doesNotMatch(text, /445\.91|★ 5/);
  status.sync.work = '1000'; // caught up: the mining line comes back
  assert.match(await screen(4398, '--frame', '100'), /Mining #121/);
});

test('a node that does not mine shows the node panel: peers, height, sync, blocks relayed and uptime', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4307, api: 4397 });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  mineMany(node.chain, 3);
  const status = await (await fetch('http://127.0.0.1:4397/api/status')).json();
  assert.deepEqual([status.mining, status.relayed, status.public], [null, { in: 0, out: 0 }, false]);
  const text = await screen(4397, '--frame', '100');
  for (const word of [/── NODE/, /Height\s+3\b/, /Peers\s+0/, /Relayed\s+0 out\s+0 in/, /up \d+s/, /Reach\s+outgoing only/, /Full node/]) assert.match(text, word); // one screen for both: the node's part (1.1.0)
  for (const word of [/Hashrate/, /Earned/, /MINER/, /Last 30 min/]) assert.doesNotMatch(text, word);
});

test('one screen for a node and a miner: loading the chain, Veil mode, and plain characters only', async t => {
  const { createServer } = await import('node:http');
  const { freePort } = await import('./helpers.js');
  const mining = { address: ana.address, threads: 2, hashrate: 0, average: 0, blocks: 0, thisNode: 0, earned: '0', spendable: '0', history: [] };
  const status = {
    network: 'nostra-mainnet-1', height: 724, tip: 'ab'.repeat(32), difficulty: '84522782', peers: 17, links: { protected: 7 }, synced: false, miningPaused: true,
    loading: true, waiting: 0, uptime: 600, relayed: { in: 1129, out: 547 }, public: false, veil: false, sync: { work: '15812780713', best: '43131454409' }, mining,
  };
  const answers = { status, network: { id: 'nostra-mainnet-1', name: 'nostra-mainnet-1', version: '1.1.0', blockTime: 'About 60 seconds' }, blocks: [], stats: { power: 1480000 } };
  const server = createServer((request, response) => {
    const key = request.url.replace('/api/', '').split(/[/?]/)[0];
    response.writeHead(key in answers ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answers[key] ?? { error: 'no' }));
  });
  const port = await freePort();
  await new Promise(done => server.listen(port, '127.0.0.1', done));
  t.after(() => server.close());
  const draw = async (width, env = {}) => (await run(process.execPath, [join(import.meta.dirname, '..', 'watch.js'), '--api', String(port), '--frame', String(width)], { env: { ...process.env, NO_COLOR: '1', ...env } })).stdout;
  let text = await draw(120);
  assert.match(text, /── NODE ─+ … loading the chain 36\.7% ──/);
  assert.match(text, /Loading the chain\s+█+░+\s+36\.7%\s+block 724/);
  assert.match(text, /This node +counts once synced/, 'a miner that waits has found nothing yet');
  assert.match(text, /Peers +17 +\(7 protected\)/);
  assert.match(text, /── MINER ─+ 2 threads ──/);
  // Synced, in Veil mode: the node says how it reaches the others.
  Object.assign(status, { synced: true, miningPaused: false, loading: false, veil: true, sync: { work: '1', best: '1' } });
  text = await draw(100);
  assert.match(text, /── NODE ─+ ● synced ──/);
  assert.match(text, /Reach +Veil mode \(through Tor\)/);
  assert.doesNotMatch(text, /anonym/i);
  // The mining line names the work it does: scrypt, and RandomX once the miner says so (mining.mode, from the switch on).
  assert.match(text, /Mining #725 .* scrypt [0-9a-f]{12}/);
  mining.mode = 'RandomX, fast';
  text = await draw(100);
  assert.match(text, /Mining #725 .* RandomX [0-9a-f]{12}/);
  assert.doesNotMatch(text, /scrypt [0-9a-f]{12}/);
  delete mining.mode;
  // A terminal without box drawing or braille (NOSTRA_ASCII=1, or the Linux console): plain characters, every line still fits.
  for (const width of [60, 80, 100]) {
    const plain = await draw(width, { NOSTRA_ASCII: '1' });
    assert.doesNotMatch(plain, /[^\x00-\x7f]/, `only plain characters at ${width} columns`);
    assert.ok(plain.trimEnd().split('\n').every(line => line.length <= width), `every line fits ${width} columns`);
    assert.match(plain, /N {2}O {2}S {2}T {2}R {2}A/);
    assert.match(plain, /-- NODE -+ \* synced --/);
  }
});
