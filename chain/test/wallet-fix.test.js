// What the terminal wallet checks on a node it doesn't run (from 1.1.0). Everything runs on this computer: an in-memory chain
// on the "instant" test network and fake nodes, honest or lying. Ports are picked by the system.
import './home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { encodeHeader, paymentsHash, powHash } from '../block.js';
import { concat, fromHex } from '../bytes.js';
import { Chain } from '../chain.js';
import { createKeys, decodePayment, keysAddress } from '../payment.js';
import { addressFor, entropyToPhrase } from '../phrase.js';
import { COIN, highestBelievable, NETWORKS, REWARD_WAIT } from '../rules.js';

const WALLET = join(import.meta.dirname, '../wallet.js');
const network = NETWORKS.instant;
const PASSWORD = 'only for this test 123';
const entropy = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255); // throwaway
const WORDS = entropyToPhrase(entropy), ME = addressFor(entropy);
const shop = keysAddress(createKeys(new Uint8Array(32).fill(9), new Uint8Array(48).fill(9)));
const someone = keysAddress(createKeys(new Uint8Array(32).fill(5), new Uint8Array(48).fill(5)));

const memoryStore = () => { const saved = []; return { *load() { for (const [place, bytes] of saved.entries()) yield { place, bytes }; }, append: b => saved.push(b) - 1, read: p => saved[p] }; };
function mine(chain, { miner = someone, payments = [] } = {}) {
  const parent = chain.tip;
  const header = { height: parent.height + 1, previous: parent.id, payments: paymentsHash(concat(...payments)), miner, time: Math.max(Math.floor(Date.now() / 1000), chain.earliestTime(parent)) };
  const target = chain.nextTarget(parent, header.time);
  for (let nonce = 0n; ; nonce++) {
    const bytes = encodeHeader({ ...header, nonce });
    if (powHash(bytes) <= target) return chain.add(concat(bytes, concat(...payments)));
  }
}
function fundedChain() {
  const chain = new Chain({ network, store: memoryStore() });
  for (let i = 0; i < 3; i++) mine(chain, { miner: ME });
  for (let i = 0; i < REWARD_WAIT + 1; i++) mine(chain);
  return chain;
}

// A node over the chain. `lieHeight`, `lieCounter`: what a lying node says. `keep`: it takes payments and keeps
// them to itself (later "there is no payment like this"). `answer`: what it says to a sent payment.
function fakeNode(chain, options = {}) {
  const o = { lieCounter: 0n, keep: false, ...options }, { lieHeight, answer, tls } = o;
  const waiting = new Map(), inBlock = new Map(), hexes = new Map(), posted = [];
  const view = (p, height = null) => ({ id: p.id, kind: p.kind, from: p.from, to: p.to, amount: String(p.amount), fee: String(p.fee), nonce: String(p.nonce), height, time: height && 1, confirmations: height ? chain.tip.height - height + 1 : 0 });
  const handle = (req, res) => {
    const reply = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    const path = req.url.replace(/^\/api\//, '');
    if (req.method === 'POST') {
      let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
        const hex = JSON.parse(body).payment, p = decodePayment(fromHex(hex), network);
        posted.push(hex); hexes.set(p.id, hex);
        if (inBlock.has(p.id) || waiting.has(p.id)) return reply(400, { error: 'This payment was already sent.' });
        if (!o.keep) waiting.set(p.id, p);
        reply(200, answer ?? { id: p.id });
      });
      return;
    }
    if (path === 'status') return reply(200, { network: network.name, height: lieHeight ?? chain.tip.height, synced: true });
    const acc = /^accounts\/(0x[0-9a-f]{64})$/.exec(path);
    if (acc) {
      const a = chain.account(acc[1]), mineWaiting = [...waiting.values()].filter(p => p.from === acc[1]);
      const listed = [...mineWaiting.map(p => view(p)), ...[...inBlock.values()].filter(x => x.p.from === acc[1] || x.p.to === acc[1]).map(x => view(x.p, x.height))];
      return reply(200, { balance: String(a.balance), spendable: String(a.spendable), nonce: String(a.nonce), nextNonce: String(a.nonce + BigInt(mineWaiting.length) + o.lieCounter), keysStored: a.keysStored, generation: a.generation, count: listed.length, payments: o.hideList ? [] : listed });
    }
    const one = /^payments\/([0-9a-f]{64})$/.exec(path);
    if (one) return inBlock.has(one[1]) ? reply(200, view(inBlock.get(one[1]).p, inBlock.get(one[1]).height)) : waiting.has(one[1]) ? reply(200, view(waiting.get(one[1]))) : reply(404, { error: 'There is no payment like this.' });
    const signed = /^signed\/([0-9a-f]{64})$/.exec(path);
    if (signed && hexes.has(signed[1])) return reply(200, { payment: hexes.get(signed[1]) });
    return reply(404, { error: 'not here' });
  };
  const server = tls ? https({ key: tls.key, cert: tls.cert }, handle) : http(handle);
  return {
    posted, hexes, o,
    start: () => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))),
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
    // Mines what it has waiting, in counter order, and remembers it as in a block.
    mineWaiting() {
      const list = [...waiting.values()].sort((a, b) => (a.nonce < b.nonce ? -1 : 1));
      mine(chain, { payments: list.map(p => p.bytes) });
      for (const p of list) { waiting.delete(p.id); inBlock.set(p.id, { p, height: chain.tip.height }); }
    },
  };
}
async function node(t, chain, options) {
  const n = fakeNode(chain, options); const port = await n.start(); t.after(n.close);
  return { ...n, at: options?.tls ? `https://localhost:${port}/api` : String(port) };
}

function setup(t) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'w.json');
  const env = { ...process.env, NO_COLOR: '1', NOSTRA_PASSWORD: PASSWORD, NOSTRA_WORDS: WORDS, NOSTRA_WALLETS: folder, ...(t.ca && { NODE_EXTRA_CA_CERTS: t.ca }) };
  execFileSync(process.execPath, [WALLET, 'restore', '--file', file, '--network', 'instant'], { env, stdio: 'ignore' });
  const run = (at, ...words) => promisify(execFile)(process.execPath, [WALLET, ...words, '--file', file, '--api', at, '--network', 'instant', '--json'], { env })
    .then(({ stdout }) => JSON.parse(stdout), error => { throw Object.assign(new Error(JSON.parse(error.stderr.trim().split('\n').pop()).error), { code: error.code }); });
  return { file, run, folder };
}
const decoded = hex => decodePayment(fromHex(hex), network);
const send = (run, at, amount = '5', ...more) => run(at, 'send', shop, amount, '--yes', '--no-wait', ...more);

// --- The height ---------------------------------------------------------------------------------------------
test('a height the clock can’t explain is refused, and nothing is signed', async t => {
  const chain = fundedChain(), { run } = setup(t);
  const bad = await node(t, chain, { lieHeight: 2 ** 32 - 1 - 1440 });
  await assert.rejects(send(run, bad.at), /can't be past about block/);
  assert.equal(bad.posted.length, 0);
});

test('the height limit lets real chains through: mainnet ran 1.2 times as fast on day one', () => {
  const mainnet = { startTime: Date.UTC(2026, 11, 14, 14, 38, 5) / 1000, blockSeconds: 60 };
  const at = minutes => mainnet.startTime + minutes * 60, most = minutes => highestBelievable(mainnet, at(minutes));
  assert.ok(1152 <= most(957), 'real: block 1,152 after 957 minutes');
  assert.ok(12_778 <= highestBelievable(NETWORKS.testnet, Date.UTC(2026, 11, 15, 6, 35) / 1000), 'real testnet, 15 Dec');
  assert.ok(525_600 * 1.4 <= most(525_600), 'a year on, even 1.4 times as fast');
  assert.ok(2 ** 32 - 1441 > most(957) && 5000 > most(957), 'made-up heights are above it');
  assert.ok(most(957) + 1440 < 2 * 1440 + 1152 + 1440, 'so a payment stays valid about two days at most, not for ever');
});

// --- The counter ----------------------------------------------------------------------------------------------
test('a node on another computer must prove its counter with a payment signed by this account', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, '.tmp-tls-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1'], { stdio: 'ignore' });
  } catch { return t.skip('no openssl here'); }
  const tls = { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) };
  t.ca = join(dir, 'c.pem');
  const chain = fundedChain(), { run } = setup(t);
  const liar = await node(t, chain, { tls, lieCounter: 1n });
  await assert.rejects(send(run, liar.at), /doesn’t show the payment with counter 0/);
  assert.equal(liar.posted.length, 0, 'nothing signed for it');

  const honest = await node(t, chain, { tls });
  await send(run, honest.at); // counter 0: nothing to prove
  honest.mineWaiting();
  await send(run, honest.at, '1'); // counter 1: the node shows payment 0, signed by this account
  assert.deepEqual(honest.posted.map(h => decoded(h).nonce), [0n, 1n]);
});

// --- Sending again --------------------------------------------------------------------------------------------
test('the attack from the report: after a counter+1 payment, a second send is stopped; resend sends the same bytes', async t => {
  const chain = fundedChain(), { run, file } = setup(t);
  const bad = await node(t, chain, { lieCounter: 1n, keep: true }); // a node on this computer, so no counter proof
  const good = await node(t, chain);
  await send(run, bad.at);
  const held = decoded(bad.posted[0]);
  assert.equal(held.nonce, 1n);
  assert.ok(held.expires <= chain.tip.height + 1440, 'valid about a day, not for ever');
  assert.ok(existsSync(`${file}.sent.json`), 'written down before it was sent');

  await assert.rejects(send(run, good.at), /may still go in[\s\S]*resend [0-9a-f]{10}[\s\S]*--again/);
  assert.equal(good.posted.length, 0, 'nothing new signed');

  await run(good.at, 'resend', held.id.slice(0, 10));
  assert.deepEqual(good.posted, [bad.posted[0]], 'the very same bytes');
});

test('the lying node alone: it keeps the first payment and gives the next counter, and the second send is stopped', async t => {
  const chain = fundedChain(), { run } = setup(t);
  const bad = await node(t, chain, { keep: true });
  await send(run, bad.at); // counter 0, kept back; "there is no payment like this" from now on
  bad.o.lieCounter = 1n; // and now it says the next counter is 1
  await assert.rejects(send(run, bad.at), /may still go in/);
  assert.equal(bad.posted.length, 1, 'no second payment signed');
});

test('with --again a new payment is sent anyway, as the person chose', async t => {
  const chain = fundedChain(), { run } = setup(t);
  const bad = await node(t, chain, { lieCounter: 1n, keep: true }), good = await node(t, chain);
  await send(run, bad.at);
  await send(run, good.at, '5', '--again');
  assert.equal(good.posted.length, 1);
});

test('a payment the node lost with a FREE counter is replaced: same counter, so only one of the two can go in', async t => {
  const chain = fundedChain(), { run } = setup(t);
  const lost = await node(t, chain, { keep: true }), good = await node(t, chain);
  await send(run, lost.at); // counter 0, kept back by the node
  await send(run, good.at); // counter 0 again: allowed without --again
  const [a, b] = [decoded(lost.posted[0]), decoded(good.posted[0])];
  assert.equal(a.nonce, b.nonce);
  good.mineWaiting();
  assert.throws(() => mine(chain, { payments: [a.bytes] }), /counter is wrong/);
  assert.equal(chain.account(shop).balance, 5n * COIN, 'paid once');
});

test('everyday use is unchanged: a payment still waiting, then one in a block, never stop the next send', async t => {
  const chain = fundedChain(), { run, file } = setup(t);
  const good = await node(t, chain);
  await send(run, good.at, '1');
  await send(run, good.at, '1'); // the first is waiting at the node: a second payment is normal
  good.mineWaiting();
  await send(run, good.at, '1');
  assert.deepEqual(good.posted.map(h => decoded(h).nonce), [0n, 1n, 2n]);
  good.mineWaiting();
  await send(run, good.at, '1');
  const left = JSON.parse(readFileSync(`${file}.sent.json`, 'utf8'));
  assert.deepEqual(left.map(p => p.nonce), ['3'], 'payments in a block leave the list');
});

test('“Sent” only when the node names this very payment', async t => {
  const chain = fundedChain(), { run, file } = setup(t);
  const odd = await node(t, chain, { answer: '{}' });
  await assert.rejects(send(run, odd.at), /wasn't about this payment/);
  assert.equal(JSON.parse(readFileSync(`${file}.sent.json`, 'utf8')).length, 1, 'kept, to look up or send again');
});

// --- What a payment says -----------------------------------------------------------------------------------------------------------
test('tx shows what the signed bytes say, and a node that says otherwise is named and fails', async t => {
  const chain = fundedChain(), { run } = setup(t);
  const good = await node(t, chain);
  await send(run, good.at, '0.001');
  const real = decoded(good.posted[0]);
  good.mineWaiting();
  const server = http((req, res) => {
    const path = req.url.replace(/^\/api\//, ''), reply = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (path === 'status') return reply({ network: network.name, height: chain.tip.height });
    if (path === `payments/${real.id}`) return reply({ id: real.id, kind: 'payment', from: someone, to: ME, amount: String(100n * COIN), fee: '1', nonce: '0', height: 30, time: 1, confirmations: 301 });
    if (path === `signed/${real.id}`) return reply({ payment: good.posted[0] });
    res.writeHead(404); res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
  const own = mkdtempSync(join(import.meta.dirname, '.tmp-')); t.after(() => rmSync(own, { recursive: true, force: true }));
  const out = await promisify(execFile)(process.execPath, [WALLET, 'tx', real.id, '--api', String(server.address().port), '--network', 'instant', '--json'], { env: { ...process.env, NO_COLOR: '1', NOSTRA_WALLETS: own } }).catch(e => e);
  assert.equal(out.code, 1, 'exit code 1');
  const shown = JSON.parse(out.stdout);
  assert.deepEqual([shown.amount, shown.to, shown.from], ['0.001', shop, ME], 'from the signed bytes');
  assert.deepEqual(shown.nodeDisagrees, ['from', 'to', 'amount', 'fee']);
  assert.equal(shown.statusFrom, 'the node');
});

// --- 1.2.4 ---------------------------------------------------------------------------------------------------------------
test('(1.2.4) a lost payment whose replacement cannot be shown leaves the journal once it is past its last block', async t => {
  const chain = fundedChain(), { run } = setup(t);
  const lost = await node(t, chain, { keep: true }), good = await node(t, chain, { hideList: true });
  await send(run, lost.at, '5'); // counter 0, kept back by the node
  await send(run, good.at, '6'); // another payment at counter 0, through a node that lists nothing (as after a key change: no proof)
  good.mineWaiting();
  await assert.rejects(send(run, good.at, '1'), /An earlier payment from this wallet may still go in/, 'before: a warning for good');
  // The node says the chain is past the lost payment's last block, and the account's counter is past it: it can't go in.
  const later = await node(t, chain, { hideList: true, lieHeight: chain.tip.height + 1441 });
  await send(run, later.at, '1');
  assert.equal(decoded(later.posted.at(-1)).nonce, 1n);
});
