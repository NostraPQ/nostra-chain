// Report I4 (reported first by Dadang Bachtiar, again by Indrajuni; the fix and these checks by the wallet session, 16 Dec): a
// wallet file whose keys don't make the address it names. The address stands outside the lock, so a file made by someone
// who knows the password could show their address while holding other keys and words. From 1.1.0 the terminal wallet
// checks the address against the keys wherever the password is used, and once before showing an address to be paid to.
// Throwaway keys; a stand-in node on 127.0.0.1 keeps what is posted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after } from 'node:test';
import { exportBackup } from '../backup.js';
import { fromHex } from '../bytes.js';
import { decodePayment } from '../payment.js';
import { addressFor, entropyToPhrase, keysFor } from '../phrase.js';
import { NETWORKS } from '../rules.js';
import { lockVault } from '../vault.js';

const TMP = mkdtempSync(path.join(import.meta.dirname, '.tmp-'));
after(() => rmSync(TMP, { recursive: true, force: true }));
const PW = 'practice-only-local-1234';
const WALLET = path.join(import.meta.dirname, '..', 'wallet.js');

// The stand-in node: every account has 50 N, every payment posted is kept.
let posted = null;
const net = NETWORKS.testnet;
const node = http.createServer((q, r) => {
  let b = '';
  q.on('data', d => { b += d; });
  q.on('end', () => {
    r.setHeader('content-type', 'application/json');
    if (q.method === 'POST') { posted = JSON.parse(b); return r.end(JSON.stringify({ id: 'ab'.repeat(32) })); }
    if (q.url.includes('/status')) return r.end(JSON.stringify({ network: net.name, genesis: net.genesis, height: 5000, synced: true }));
    if (q.url.includes('/accounts/')) return r.end(JSON.stringify({ address: q.url.split('/').pop().split('?')[0], balance: '5000000000', spendable: '5000000000', nextNonce: '0', generation: 0, keysStored: false, count: 1, payments: [] }));
    r.end('{}');
  });
});
await new Promise(r => node.listen(0, '127.0.0.1', r));
after(() => node.close());
const API = `http://127.0.0.1:${node.address().port}/api`;

const eX = new Uint8Array(32).fill(9), eY = new Uint8Array(32).fill(7);
const X = addressFor(eX), Y = addressFor(eY), kX = keysFor(eX, 0), kY = keysFor(eY, 0);
const wordsY = entropyToPhrase(eY);
const mixed = { lattice: { publicKey: kX.lattice.publicKey, secretKey: kY.lattice.secretKey }, hash: { publicKey: kX.hash.publicKey, secretKey: kY.hash.secretKey } };
const files = {
  crafted: await lockVault({ address: X, secret: { kind: 'phrase', entropy: eY, generation: 0 }, password: PW }), // X's address, Y's words
  keysOnly: await lockVault({ address: X, secret: { kind: 'keys', keys: mixed }, password: PW }), // X's public keys beside other secret keys
  old: { address: X, backup: JSON.parse(await exportBackup(kY, PW)) }, // the kind from before 0.3.1, address swapped
  honest: await lockVault({ address: Y, secret: { kind: 'phrase', entropy: eY, generation: 0 }, password: PW }),
  honestOld: { address: Y, backup: JSON.parse(await exportBackup(kY, PW)), later: [JSON.parse(await exportBackup(keysFor(new Uint8Array(32).fill(5), 0), PW))] },
};
const put = (name, wallet) => {
  const dir = path.join(TMP, `${name}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(dir);
  const file = path.join(dir, 'wallet.json');
  writeFileSync(file, JSON.stringify(wallet), { mode: 0o600 });
  return file;
};
const run = (args, { password = PW } = {}) => new Promise(done => {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.NOSTRA_PASSWORD;
  if (password) env.NOSTRA_PASSWORD = password;
  const child = spawn(process.execPath, [WALLET, ...args], { env, cwd: TMP, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  child.on('exit', code => done({ code, out: out.trim(), err: err.trim() }));
});
const send = async file => {
  posted = null;
  const r = await run(['send', `0x${'11'.repeat(32)}`, '1', '--yes', '--no-wait', '--json', '--api', API, '--network', 'testnet', '--file', file]);
  return { ...r, from: posted ? decodePayment(fromHex(posted.payment), net).from : null };
};

test('a file whose keys don\'t make its address is refused before its address is shown, its words told or anything signed', { timeout: 180_000 }, async () => {
  const NOT = /keys don't make the address it names/;
  for (const kind of ['crafted', 'keysOnly', 'old']) {
    const f = put(kind, files[kind]);
    const a = await run(['address', '--file', f]);
    assert.notEqual(a.code, 0, `${kind}: address`);
    assert.match(a.err, NOT);
    assert.ok(!a.out.includes(X), `${kind}: X is never printed`);
    const r = await run(['receive', '--file', f]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, NOT);
    assert.ok(!r.out.includes(X));
    assert.match((await run(['export-backup', path.join(path.dirname(f), 'copy.json'), '--file', f])).err, NOT);
    const s = await send(f);
    assert.equal(s.from, null, `${kind}: nothing is sent`);
    assert.match(s.err, NOT);
  }
  const f = put('crafted', files.crafted);
  const w = await run(['export-backup', '--words', '--file', f]);
  assert.match(w.err, NOT);
  assert.ok(!wordsY.split(' ').slice(0, 3).every(x => w.out.includes(x)), 'the false words are never shown');
  // A script with no password: the address comes with a warning, and "checked": false.
  const q = await run(['receive', '--json', '--file', f], { password: '' });
  assert.equal(JSON.parse(q.out).checked, false);
  assert.match(q.err, /isn't checked yet/);
});

test('honest wallets work as before; a checked file isn\'t asked about again until it changes', { timeout: 180_000 }, async () => {
  const f = put('honest', files.honest);
  const first = await run(['receive', '--json', '--file', f]);
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(first.out).address, Y);
  assert.equal(JSON.parse(first.out).checked, undefined);
  const again = await run(['address', '--file', f], { password: '' });
  assert.equal(again.out, Y, 'checked once: no password needed after that');
  assert.equal(again.err, '');
  const w = await run(['export-backup', '--words', '--file', f]);
  assert.ok(wordsY.split(' ').every(x => w.out.includes(x)));
  assert.equal((await send(f)).from, Y, 'it signs as itself');
  // The same file with its open address swapped: checked again, and refused.
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), address: `0x${'22'.repeat(32)}` }));
  assert.notEqual((await run(['address', '--file', f])).code, 0);
  // The older kind with a key change: its address is its FIRST keys', so it still opens.
  const g = put('honestOld', files.honestOld);
  assert.equal((await run(['address', '--file', g])).out, Y);
  // A wallet made here is checked from the start.
  const made = path.join(TMP, 'made', 'wallet.json');
  const n = await run(['new', '--file', made, '--json'], { password: 'a-long-practice-password-1234' });
  assert.equal(n.code, 0, n.err);
  const shown = await run(['address', '--file', made], { password: '' });
  assert.match(shown.out, /^0x[0-9a-f]{64}$/);
  assert.equal(shown.err, '', 'no password asked, no warning');
});
