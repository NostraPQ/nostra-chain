// Fixed in 1.1.0: a
// wallet file whose keys don't make the address it names. The address stands outside the lock, so a file made by someone
// who knows the password could show their address while holding other keys and words. From 1.1.0 the terminal wallet
// checks the address against the keys wherever the password is used, and once before showing an address to be paid to.
// Throwaway keys; a stand-in node on 127.0.0.1 keeps what is posted.
import { HOME } from './home.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import test, { after } from 'node:test';
import { exportBackup } from '../backup.js';
import { fromHex } from '../bytes.js';
import { decodePayment } from '../payment.js';
import { addressFor, entropyToPhrase, keysFor } from '../phrase.js';
import { NETWORKS } from '../rules.js';
import { lockVault } from '../vault.js';
import { checkedList } from '../wallet-file.js';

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
    if (q.url.includes('/accounts/')) return r.end(JSON.stringify({ address: q.url.split('/').pop().split('?')[0], balance: '5000000000', spendable: '5000000000', nonce: '0', nextNonce: '0', generation: 0, keysStored: false, count: 1, payments: [] }));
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
const run = (args, { password = PW, home = HOME, cwd = TMP } = {}) => new Promise(done => {
  const env = { ...process.env, NO_COLOR: '1', HOME: home, USERPROFILE: home };
  delete env.NOSTRA_PASSWORD;
  if (password) env.NOSTRA_PASSWORD = password;
  const child = spawn(process.execPath, [WALLET, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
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

test('(1.2.5) the mark "checked" is this user\'s own: it never comes along with a wallet file', { timeout: 180_000 }, async () => {
  // Made and checked by somebody else, who gives away the whole folder, with any list of checked files that person likes.
  const theirs = path.join(TMP, 'their-home'), folder = path.join(TMP, 'a folder (from them)'), mine = path.join(TMP, 'my-home');
  mkdirSync(theirs); mkdirSync(mine);
  const file = path.join(folder, 'wallet.json'), no = { password: '', home: mine };
  assert.equal((await run(['new', '--file', file, '--json'], { home: theirs, password: 'a-long-practice-password-1234' })).code, 0);
  assert.equal((await run(['address', '--file', file], { password: '', home: theirs })).err, '', 'checked, for the one who made it');
  assert.deepEqual(readdirSync(folder).filter(name => /checked/.test(name)), [], 'nothing about it stands beside the file');
  const sum = createHash('sha256').update(readFileSync(file)).digest('hex');
  for (const name of ['.checked-wallets', 'checked-wallets', path.join('.nostra', 'checked-wallets')]) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), `${sum}\n`);
  }
  const copy = path.join(TMP, 'copied'), at = path.join(copy, 'wallet.json');
  cpSync(folder, copy, { recursive: true });
  const { address } = JSON.parse(readFileSync(at, 'utf8'));
  // A script gets the address as before, with the warning.
  const plain = await run(['address', '--file', at], no);
  assert.equal(plain.code, 0); assert.equal(plain.out, address); assert.match(plain.err, /isn't checked yet/);
  for (const words of [['address'], ['receive']]) {
    const r = await run([...words, '--json', '--file', at], no);
    assert.equal(JSON.parse(r.out).checked, false, words[0]); assert.equal(JSON.parse(r.out).address, address); assert.match(r.err, /isn't checked yet/);
  }
  // A home folder that isn't a full path would be the folder it is started in: nothing there counts.
  for (const home of ['', '.']) assert.match((await run(['address', '--file', at], { password: '', home, cwd: copy })).err, /isn't checked yet/, `home "${home}"`);
  // Opened here with its password: from then on it is, for this user.
  assert.equal((await run(['address', '--file', at], { home: mine, password: 'a-long-practice-password-1234' })).out, address);
  const after = await run(['receive', '--json', '--file', at], no);
  assert.equal(JSON.parse(after.out).checked, undefined); assert.equal(after.err, '');
  assert.equal(readFileSync(path.join(mine, '.nostra', 'checked-wallets'), 'utf8'), `${sum}\n`);
});

test('(1.2.5) where the list can\'t be written, a wallet still works and stays unchecked', { timeout: 180_000 }, async () => {
  const home = path.join(TMP, 'a file, not a folder'), f = put('honest', files.honest);
  writeFileSync(home, '');
  const opened = await run(['address', '--file', f], { home });
  assert.equal(opened.code, 0, opened.err); assert.equal(opened.out, Y);
  const later = await run(['address', '--json', '--file', f], { home, password: '' });
  assert.equal(later.code, 0); assert.equal(JSON.parse(later.out).checked, false); assert.match(later.err, /isn't checked yet/);
  assert.ok(!existsSync(path.join(path.dirname(f), '.checked-wallets')));
});

test('(1.2.5) the list\'s place on Windows and elsewhere', () => {
  assert.equal(checkedList('C:\\Users\\Ana (home)', path.win32), 'C:\\Users\\Ana (home)\\.nostra\\checked-wallets');
  assert.equal(checkedList('/home/ana', path.posix), '/home/ana/.nostra/checked-wallets');
  for (const [home, on] of [['', path.posix], ['wallets', path.posix], ['', path.win32], ['Users\\Ana', path.win32]]) assert.throws(() => checkedList(home, on), /home folder/);
});

test('(1.2.5) the warning names the very wallet it is about, as a command that checks it', { timeout: 180_000 }, async () => {
  const home = path.join(TMP, 'named home'), folder = path.join(TMP, 'named (wallets)'), PASS = 'a-long-practice-password-1234';
  mkdirSync(home); mkdirSync(folder);
  const before = { NOSTRA_WALLET: process.env.NOSTRA_WALLET, NOSTRA_WALLETS: process.env.NOSTRA_WALLETS };
  Object.assign(process.env, { NOSTRA_WALLET: path.join(folder, 'wallet.json'), NOSTRA_WALLETS: path.join(folder, 'wallets') });
  try {
    for (const name of [[], ['--name', 'savings']]) { const r = await run(['new', ...name, '--json'], { password: PASS }); assert.equal(r.code, 0, r.err); }
    for (const which of [['--wallet', 'savings'], ['--file', path.join(folder, 'wallets', 'savings.json')], []]) {
      rmSync(path.join(home, '.nostra'), { recursive: true, force: true });
      const told = await run(['address', ...which], { home, password: '' });
      const typed = /run (?:nostra wallet|node wallet\.js) (receive.*) in a terminal/.exec(told.err)?.[1];
      assert.ok(typed, told.err);
      const words = [...typed.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
      assert.equal((await run(words, { home, password: PASS })).code, 0, typed);
      assert.equal((await run(['address', ...which], { home, password: '' })).err, '', `checked by: ${typed}`);
    }
  } finally { for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
});
