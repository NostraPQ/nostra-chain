// 1.2.3 (Season 1 bug report C1, 19 Dec 2026): after a key change, a node on another computer can't prove a made-up counter
// with a payment it signed itself. The real terminal wallet against an HTTPS node on this computer; an in-memory chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer as https } from 'node:https';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { encodeHeader, paymentsHash, powHash } from '../block.js';
import { concat, fromHex, toHex } from '../bytes.js';
import { Chain } from '../chain.js';
import { createKeys, decodePayment, keysAddress, signKeyChange, signPayment } from '../payment.js';
import { addressFor, entropyToPhrase, keysFor } from '../phrase.js';
import { COIN, expiryFrom, minFee, NETWORKS, REWARD_WAIT } from '../rules.js';

const WALLET = join(import.meta.dirname, '../wallet.js'), network = NETWORKS.instant, PASSWORD = 'only for this test 123';
const shop = keysAddress(createKeys(new Uint8Array(32).fill(9), new Uint8Array(48).fill(9)));
const someone = keysAddress(createKeys(new Uint8Array(32).fill(5), new Uint8Array(48).fill(5)));
const stranger = createKeys(new Uint8Array(32).fill(7), new Uint8Array(48).fill(7)); // the lying node's own keys
const memoryStore = () => { const saved = []; return { *load() { for (const [place, bytes] of saved.entries()) yield { place, bytes }; }, append: b => saved.push(b) - 1, read: p => saved[p] }; };
function mine(chain, { miner = someone, payments = [] } = {}) {
  const parent = chain.tip;
  const header = { height: parent.height + 1, previous: parent.id, payments: paymentsHash(concat(...payments)), miner, time: Math.max(Math.floor(Date.now() / 1000), chain.earliestTime(parent)) };
  const target = chain.nextTarget(parent, header.time);
  for (let nonce = 0n; ; nonce++) { const bytes = encodeHeader({ ...header, nonce }); if (powHash(bytes) <= target) return chain.add(concat(bytes, concat(...payments))); }
}
// An account with money that changed its keys once (generation 1, signed by its first keys).
function changedAccount(entropy) {
  const me = addressFor(entropy), chain = new Chain({ network, store: memoryStore() });
  for (let i = 0; i < 3; i++) mine(chain, { miner: me });
  for (let i = 0; i < REWARD_WAIT + 1; i++) mine(chain);
  mine(chain, { payments: [signKeyChange(keysFor(entropy, 0), { next: keysFor(entropy, 1), generation: 0, fee: minFee(4000, network) * 10n, nonce: 0n, expires: expiryFrom(network, chain.tip.height) }, network)] });
  assert.equal(chain.account(me).generation, 1);
  return { me, chain };
}
// A node on another computer that shows `proof` (signed bytes) at the counter before `next`, with `keys` as the account's.
function node(chain, me, tls, { next, proof, keys }) {
  const a = chain.account(me), shown = decodePayment(proof, network), posted = [];
  const server = https({ key: tls.key, cert: tls.cert }, (req, res) => {
    const reply = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const path = req.url.replace(/^\/api\//, '');
    if (req.method === 'POST') { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { const p = decodePayment(fromHex(JSON.parse(b).payment), network); posted.push(p); reply(200, { id: p.id }); }); return; }
    if (path === 'status') return reply(200, { network: network.name, height: chain.tip.height, synced: true });
    if (path === `accounts/${me}`) return reply(200, { balance: String(a.balance), spendable: String(a.spendable), nonce: String(a.nonce), nextNonce: String(next), keysStored: a.keysStored, generation: a.generation, count: 1,
      payments: [{ id: shown.id, kind: 'payment', from: me, to: shop, amount: String(COIN), fee: '0', nonce: String(next - 1n), height: null }] });
    if (path === `signed/${shown.id}`) return reply(200, { payment: toHex(proof), keys: { lattice: toHex(keys.lattice.publicKey), hash: toHex(keys.hash.publicKey) } });
    return reply(404, { error: 'There is no payment like this.' });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ at: `https://localhost:${server.address().port}/api`, posted, close: () => new Promise(c => { server.closeAllConnections?.(); server.close(c); }) })));
}

test('(1.2.3) after a key change, a counter proof signed with keys that are not the wallet\'s own is refused; its own still works', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, '.tmp-tls-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1'], { stdio: 'ignore' });
  } catch { return t.skip('no openssl here'); }
  const tls = { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) };
  const entropy = Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 5) & 255);
  const env = { ...process.env, NO_COLOR: '1', NOSTRA_PASSWORD: PASSWORD, NOSTRA_WORDS: entropyToPhrase(entropy), NOSTRA_WALLETS: dir, NODE_EXTRA_CA_CERTS: join(dir, 'c.pem') };
  const file = join(dir, 'w.json');
  execFileSync(process.execPath, [WALLET, 'restore', '--file', file, '--network', 'instant'], { env, stdio: 'ignore' });
  const send = at => promisify(execFile)(process.execPath, [WALLET, 'send', shop, '5', '--yes', '--no-wait', '--file', file, '--api', at, '--network', 'instant', '--json'], { env });
  const { me, chain } = changedAccount(entropy);
  const payAs = (keys, nonce) => signPayment(keys, { to: shop, amount: COIN, fee: minFee(12000, network) * 10n, nonce, from: me, expires: expiryFrom(network, chain.tip.height) }, network);
  // The report: the counter is 1; the node says 3 and shows a payment "from" the account at 2, signed with its own keys.
  const liar = await node(chain, me, tls, { next: 3n, proof: payAs(stranger, 2n), keys: stranger });
  t.after(liar.close);
  await assert.rejects(send(liar.at), error => /isn’t signed with this wallet’s keys/.test(error.stderr));
  assert.equal(liar.posted.length, 0, 'nothing was signed for it');
  // The owner's real payment with its generation-1 keys, at counter 1, in a block: the proof for counter 2 counts.
  const own = payAs(keysFor(entropy, 1), 1n);
  mine(chain, { payments: [own] });
  const honest = await node(chain, me, tls, { next: 2n, proof: own, keys: keysFor(entropy, 1) });
  t.after(honest.close);
  await send(honest.at);
  assert.deepEqual(honest.posted.map(p => p.nonce), [2n]);
});
