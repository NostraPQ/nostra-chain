// 1.2.8: a wallet file's address stands
// outside the lock. `address` and `receive` check it once with the password (firstLook), but `balance`, `history`, `list` and
// `overview` showed it as it is. A file someone else made or changed showed their address there. Fix: those four mark it
// "not checked" (and "checked": false in --json) until the password has checked it once.
import { HOME } from './home.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after } from 'node:test';
import { addressFor } from '../phrase.js';
import { NETWORKS } from '../rules.js';
import { lockVault } from '../vault.js';

const TMP = mkdtempSync(path.join(import.meta.dirname, '.tmp-'));
after(() => rmSync(TMP, { recursive: true, force: true }));
const PW = 'practice-only-local-1234';
const WALLET = path.join(import.meta.dirname, '..', 'wallet.js');
const net = NETWORKS.testnet;

// A stand-in node on a port the system picks: every account has 50 N and no payments.
const node = http.createServer((q, r) => {
  r.setHeader('content-type', 'application/json');
  if (q.url.includes('/status')) return r.end(JSON.stringify({ network: net.name, genesis: net.genesis, height: 5000, tip: 'aa'.repeat(32), synced: true }));
  if (q.url.includes('/accounts/')) return r.end(JSON.stringify({ address: q.url.split('/').pop().split('?')[0], balance: '5000000000', spendable: '5000000000', nonce: '0', nextNonce: '0', generation: 0, keysStored: false, count: 0, payments: [] }));
  if (q.url.includes('/payments')) return r.end(JSON.stringify({ total: 0, payments: [], waiting: [] }));
  r.end('{}');
});
await new Promise(r => node.listen(0, '127.0.0.1', r));
after(() => node.close());
const API = `http://127.0.0.1:${node.address().port}/api`;

const entropy = new Uint8Array(32).fill(7);
const address = addressFor(entropy);
// A wallet file made elsewhere (not by this program, so its address isn't checked here yet), as the main wallet of a folder.
const folder = path.join(TMP, 'w');
mkdirSync(folder);
const file = path.join(folder, 'wallet.json');
writeFileSync(file, JSON.stringify(await lockVault({ address, secret: { kind: 'phrase', entropy, generation: 0 }, password: PW })), { mode: 0o600 });

const run = (args, { password = null } = {}) => new Promise(done => {
  const env = { ...process.env, NO_COLOR: '1', HOME, USERPROFILE: HOME, NOSTRA_WALLET: file };
  for (const name of ['NOSTRA_PASSWORD', 'NOSTRA_WALLETS', 'NOSTRA_API', 'NOSTRA_WORDS']) delete env[name];
  if (password) env.NOSTRA_PASSWORD = password;
  const child = spawn(process.execPath, [WALLET, ...args, '--api', API, '--network', 'testnet'], { env, cwd: TMP, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  child.on('exit', code => done({ code, out: out.trim(), err: err.trim() }));
});

test('balance, history, list and overview mark an address nobody checked, until receive checks it', { timeout: 180_000 }, async () => {
  const json = async command => {
    const r = await run([command, '--json']);
    assert.equal(r.code, 0, `${command}: ${r.err}`);
    return JSON.parse(r.out);
  };
  assert.equal((await json('balance')).checked, false, 'balance --json');
  assert.equal((await json('history')).checked, false, 'history --json');
  assert.equal((await json('list')).wallets[0].checked, false, 'list --json');
  assert.equal((await json('overview')).wallets[0].checked, false, 'overview --json');
  for (const command of ['balance', 'history', 'list', 'overview']) {
    const r = await run([command]);
    assert.equal(r.code, 0, `${command}: ${r.err}`);
    assert.match(r.out, /not checked/, `${command} says so on screen`);
  }
  // The password checks it once (receive), and from then on nothing is marked.
  const checked = await run(['receive', '--json'], { password: PW });
  assert.equal(checked.code, 0, checked.err);
  assert.equal(JSON.parse(checked.out).address, address);
  assert.equal((await json('balance')).checked, undefined);
  assert.equal((await json('list')).wallets[0].checked, undefined);
  for (const command of ['balance', 'history', 'list', 'overview']) assert.doesNotMatch((await run([command])).out, /not checked/, command);
});
