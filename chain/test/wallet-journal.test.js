// 1.2.4: what the terminal wallet doesn't take on the word of a node on another computer.
// - The node keeps a payment back, says it is in a block, and shows that
//   very payment as the proof of the next counter. Paying the same again then signed a second payment, and both could go in.
// - Answers with the wrong types, or without an end.
// The real wallet.js against a made-up node over https on this computer. No chain and no real coins.
import './home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fromHex } from '../bytes.js';
import { decodePayment } from '../payment.js';
import { addressFor, entropyToPhrase } from '../phrase.js';
import { COIN, NETWORKS } from '../rules.js';

const WALLET = join(import.meta.dirname, '../wallet.js');
const entropy = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255), me = addressFor(entropy);
const shop = `0x${'5a'.repeat(32)}`, other = `0x${'6b'.repeat(32)}`;

// `say`: 'nothing' (404), 'waiting' or 'block': what the node claims of the payments it was given. It passes none of them on.
async function setup(t, name = 'instant') {
  const network = NETWORKS[name];
  const dir = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1'], { stdio: 'ignore' });
  } catch { t.skip('no openssl here'); return null; }
  const node = { say: 'nothing', height: 1000, change: account => account, posted: [], raw: null, asked: null, questions: 0 };
  const view = p => ({ id: p.id, kind: 'payment', from: p.from, to: p.to, amount: String(p.amount), fee: String(p.fee), nonce: String(p.nonce), height: node.say === 'block' ? 900 : null, time: 1, confirmations: 1 });
  const server = createServer({ key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }, (req, res) => {
    const reply = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const path = req.url.replace(/^\/api\//, '');
    if (req.method === 'POST') {
      let body = '';
      req.on('data', part => { body += part; }).on('end', () => {
        const payment = decodePayment(fromHex(JSON.parse(body).payment), network);
        node.posted.push(payment);
        if (node.mute) return req.socket.destroy();
        return reply(200, { id: payment.id });
      });
      return;
    }
    const kept = node.say === 'nothing' ? [] : node.posted;
    if (path === 'status') return reply(200, { network: network.name, height: node.height, synced: true });
    if (path === `accounts/${me}`) {
      if (node.raw) return node.raw(res);
      const count = String(kept.length);
      return reply(200, node.change({ address: me, balance: String(1000n * COIN), spendable: String(1000n * COIN), nonce: node.say === 'block' ? count : '0', nextNonce: count, keysStored: false, generation: 0, keyChangeWaiting: false, count: kept.length, payments: kept.map(view).reverse(), lastSent: null }));
    }
    const about = node.posted.find(p => path === `payments/${p.id}`), special = about && (node.questions++, node.asked?.(about));
    if (special === 'never') return undefined; // the question is never answered
    if (typeof special === 'number') return reply(special, { error: 'Not now.' });
    if (special) return reply(200, special);
    const one = kept.find(p => path === `payments/${p.id}`), signed = kept.find(p => path === `signed/${p.id}`);
    const busy = node.posted.find(p => path === `signed/${p.id}`), refusal = busy && node.signed?.(busy);
    if (refusal) return reply(refusal, { error: 'Not now.' });
    if (one) return reply(200, view(one));
    if (signed) return reply(200, { payment: Buffer.from(signed.bytes).toString('hex') });
    return reply(404, { error: 'There is no payment like this.' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const file = join(dir, 'w.json'), at = `https://localhost:${server.address().port}/api`;
  const env = { ...process.env, NO_COLOR: '1', NOSTRA_PASSWORD: 'only for this test 123', NOSTRA_WORDS: entropyToPhrase(entropy), NOSTRA_WALLETS: dir, NODE_EXTRA_CA_CERTS: join(dir, 'c.pem') };
  execFileSync(process.execPath, [WALLET, 'restore', '--file', file, '--network', name], { env, stdio: 'ignore' });
  const run = (...words) => promisify(execFile)(process.execPath, [WALLET, ...words, '--file', file, '--api', at, '--network', name, '--json'], { env })
    .then(({ stdout }) => JSON.parse(stdout), error => { throw Object.assign(new Error(JSON.parse(error.stderr.trim().split('\n').pop()).error), { exit: error.code }); });
  const send = (to, amount, ...more) => run('send', to, amount, '--yes', '--no-wait', ...more);
  return { node, run, send, view, journal: `${file}.sent.json` };
}

test('(1.2.4) a node that keeps a payment back and says it is in a block gets no second one signed unasked', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, run, send, journal } = wallet;
  await send(shop, '5');
  assert.equal(node.posted.length, 1);
  node.say = 'block'; // the lie: in block 900, counter 1, and the payment's own bytes as the proof
  await assert.rejects(send(shop, '5'), error => {
    assert.match(error.message, /already paid this address the same amount: .*says it is in block 900, but this wallet can't check that/);
    assert.match(error.message, /resend [0-9a-f]{10}.*add --repeat\. Nothing was sent\.$/);
    assert.doesNotMatch(error.message, /--again/, 'the warning names the word meant for it, and only that');
    assert.equal(error.exit, 1);
    return true;
  });
  assert.equal(node.posted.length, 1, 'nothing was signed');
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).length, 1, 'the payment stays in the list');
  // "Waiting" is the same lie, and a height past its last block is one too: the clock doesn't agree.
  node.say = 'waiting';
  await assert.rejects(send(shop, '5'), /says it is waiting for a block|says it is in block/);
  node.say = 'block';
  node.height = 1000 + 1441;
  await assert.rejects(send(shop, '5'), /already paid this address the same amount/);
  assert.equal(node.posted.length, 1);
  // What the message offers: the very same payment again.
  const again = await run('resend', node.posted[0].id.slice(0, 10));
  assert.equal(again.id, node.posted[0].id);
  node.posted.pop(); // the same one, not a second
  // Paying something else goes on as before, and --repeat pays a second time because the person said so.
  await send(other, '5');
  assert.deepEqual(node.posted.map(p => p.nonce), [0n, 1n]);
  await send(shop, '6');
  await send(shop, '5', '--repeat');
  assert.deepEqual(node.posted.map(p => p.nonce), [0n, 1n, 2n, 3n]);
  await send(shop, '5', '--again'); // the older, stronger word covers it too
  assert.equal(node.posted.length, 5);
});

test('(1.2.4) once its last block is past by the node and by the clock, a payment leaves the list', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send, journal } = wallet;
  await send(shop, '5');
  node.say = 'block';
  const old = days => writeFileSync(journal, JSON.stringify(JSON.parse(readFileSync(journal, 'utf8')).map(p => ({ ...p, at: new Date(Date.now() - days * 86_400_000).toISOString() }))));
  old(4);
  await assert.rejects(send(shop, '5'), /already paid/, 'old by the clock, but not past its last block by the node');
  old(2);
  node.height = 1000 + 1441;
  await assert.rejects(send(shop, '5'), /already paid/, 'past its last block by the node, but too soon by the clock');
  old(4);
  await send(shop, '5');
  assert.deepEqual(node.posted.map(p => p.nonce), [0n, 1n]);
  assert.deepEqual(JSON.parse(readFileSync(journal, 'utf8')).map(p => p.nonce), ['1']);
});

test('(1.2.4) a payment whose counter is above the node\'s next one may still go in', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send } = wallet;
  await send(shop, '5');
  node.say = 'block';
  await send(other, '1'); // counter 1
  node.change = account => ({ ...account, nonce: '0', nextNonce: '0', payments: [] }); // now it says nothing was ever sent
  await assert.rejects(send(other, '2'), /An earlier payment from this wallet may still go in/);
  assert.equal(node.posted.length, 2);
});

test('(1.2.4) an account with values of the wrong kind is refused whole, and nothing is signed', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, run, send } = wallet;
  const wrong = { nextNonce: ['0x0', '00', '-1', '1e3', 0, null], nonce: ['0x0', 0], balance: ['0x10', '1.5', 5], spendable: ['', '9'.repeat(21)],
    keysStored: ['false', 0, null], generation: ['0', 1.5, -1, null], payments: ['none', [null], [{ id: 'x' }]], lastSent: [{ id: 'x' }] };
  for (const [field, values] of Object.entries(wrong)) for (const value of values) {
    node.change = account => ({ ...account, [field]: value });
    await assert.rejects(send(shop, '5'), new RegExp(`answer about this account isn’t right \\(${field}\\)`), `${field}: ${JSON.stringify(value)}`);
  }
  await assert.rejects(run('balance'), /isn’t right \(lastSent\)/, 'what is only shown is checked the same way');
  assert.equal(node.posted.length, 0);
  node.change = account => account;
  await send(shop, '5');
  assert.equal(node.posted.length, 1, 'a right answer works');
});

test('(1.2.4) an answer without an end is cut off', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send } = wallet;
  let sent = 0;
  node.raw = res => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const more = () => { while (!res.destroyed && sent < 64_000_000) { sent += 65_536; if (!res.write(Buffer.alloc(65_536, 32))) return void res.once('drain', more); } res.end(); };
    more();
  };
  await assert.rejects(send(shop, '5'), /is far too long/);
  assert.ok(sent < 32_000_000, `stopped after ${sent} bytes`);
  assert.equal(node.posted.length, 0);
});

test('(1.2.4) the link after a payment goes to the explorer of the payment\'s own network', async t => {
  const hosts = { testnet: 'https://testnet.nostra.sh', mainnet: 'https://explorer.nostra.sh' };
  for (const [name, host] of Object.entries(hosts)) {
    if (!NETWORKS[name]) continue; // the mainnet's start is set in the release's copy of rules.js
    const wallet = await setup(t, name);
    if (!wallet) return;
    wallet.node.height = 26000; // 1.2.8: above the wallet's new height anchor at block 25,640 (was 6000, above 5,820)
    const sent = await wallet.send(shop, '5');
    assert.equal(sent.explorer, `${host}/tx/${wallet.node.posted[0].id}`);
  }
});

test('(1.2.4) a payment that another one "replaced" stays in the list too, by the word of a node on another computer', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, run, send, view, journal } = wallet;
  await send(shop, '5'); // counter 0: the node keeps it back and says it doesn't have it
  await send(other, '5'); // counter 0 again: only one of the two can go in
  assert.deepEqual(node.posted.map(p => p.nonce), [0n, 0n]);
  const [first, second] = node.posted;
  // The lie: the second one is in a block. Its signatures are real; that it's in a block is only the node's word.
  node.asked = p => (p.id === second.id ? { ...view(p), height: 900 } : 404);
  node.say = 'waiting';
  node.change = account => ({ ...account, nonce: '1', nextNonce: '1', payments: [{ ...view(second), height: 900 }] });
  await assert.rejects(send(shop, '5'), /already paid this address the same amount: .*says it is replaced by another payment, but this wallet can't check that/);
  assert.equal(node.posted.length, 2, 'nothing was signed');
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).find(p => p.id === first.id).replaced, second.id);
  // The mark stays when the node changes its story, also when its next counter goes back below it.
  node.change = account => ({ ...account, nonce: '1', nextNonce: '1', payments: [], lastSent: { ...view(second), height: 900 } });
  await assert.rejects(send(shop, '5'), /already paid this address the same amount/);
  // An honest script isn't stopped: another payment goes on, and `resend` still sends the first one.
  await send(other, '6');
  assert.equal(node.posted.length, 3);
  assert.equal((await run('resend', first.id.slice(0, 10))).id, first.id);
});

test('(1.2.4) a node that doesn\'t answer about a payment it put in a block before: the word stands, and an honest script goes on', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send, journal } = wallet;
  await send(shop, '5');
  node.say = 'block';
  await send(other, '1'); // the first is marked: in block 900
  const marks = () => JSON.parse(readFileSync(journal, 'utf8')).map(p => p.inBlock ?? null);
  assert.deepEqual(marks(), [900, null]);
  await send(other, '2'); // and the second
  let sent = 3, amount = 3;
  for (const answer of [429, 503, 500]) {
    node.asked = p => (p.id === node.posted[0].id ? answer : null);
    await send(other, String(amount++));
    assert.equal(node.posted.length, ++sent, `an answer ${answer} about it doesn't stop another payment`);
    assert.equal(marks()[0], 900, 'and it keeps its mark');
    await assert.rejects(send(shop, '5'), /already paid this address the same amount: .*in block 900/, 'the same amount to the same address still asks');
  }
});

test('(1.2.4) no answer about a payment is never told as "the node doesn\'t have it"', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send } = wallet;
  await send(shop, '5');
  node.say = 'waiting'; // the node counts it, and it isn't marked yet
  for (const answer of [429, 503]) {
    node.asked = () => answer;
    await assert.rejects(send(other, '1'), error => {
      assert.match(error.message, /The node didn't answer about an earlier payment from this wallet: 5 .*Nothing was sent\. Run the same command again in a moment/);
      assert.doesNotMatch(error.message, /doesn't have it/);
      return true;
    });
    await assert.rejects(send(other, '1', '--repeat'), /didn't answer about an earlier payment/, '--repeat is not for this');
  }
  assert.equal(node.posted.length, 1);
  node.asked = null; // the node answers again: the same command works
  await send(other, '1');
  node.asked = () => 503;
  await send(other, '2', '--again');
  assert.equal(node.posted.length, 3);
});

test('(1.2.4) a question that is never answered: the same as busy, after the wallet\'s 20 seconds', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send } = wallet;
  await send(shop, '5');
  node.say = 'waiting';
  node.asked = () => 'never';
  await assert.rejects(send(other, '1'), /The node didn't answer about an earlier payment from this wallet/);
  node.say = 'block';
  node.asked = null;
  await send(other, '1'); // marked now
  node.asked = p => (p.id === node.posted[0].id ? 'never' : null);
  await send(other, '2');
  assert.equal(node.posted.length, 3, 'a marked one keeps its mark, and the script goes on');
});

test('(1.2.4) --repeat is for the same amount again: it doesn\'t switch off the warning about a payment the node lost', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send } = wallet;
  await send(shop, '5');
  node.say = 'block';
  await send(shop, '5', '--repeat');
  assert.equal(node.posted.length, 2);
  const lost = node.posted[0];
  node.asked = p => (p.id === lost.id ? 404 : null); // the first one is gone, though the counter is past it
  node.change = account => ({ ...account, payments: account.payments.filter(p => p.id !== lost.id) });
  await assert.rejects(send(shop, '5', '--repeat'), /An earlier payment from this wallet may still go in: .*The node doesn't have it/);
  assert.equal(node.posted.length, 2);
  await send(shop, '5', '--again'); // one lost and one paid before: --again passes both
  assert.equal(node.posted.length, 3);
  await send(shop, '5', '--again', '--repeat'); // and both words together work
  assert.equal(node.posted.length, 4);
});

test('(1.2.4) --repeat with nothing to repeat just sends', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send } = wallet;
  await send(shop, '5', '--repeat');
  node.say = 'block';
  await send(other, '5', '--repeat');
  await send(shop, '6', '--repeat', '--again');
  assert.deepEqual(node.posted.map(p => p.nonce), [0n, 1n, 2n]);
});

test('(1.2.4) two sends at the same time: neither writes its older list over the other\'s payment', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send, journal } = wallet;
  await send(shop, '5');
  node.say = 'block'; // the next send marks the first payment, so it writes the list after asking
  const added = { ...JSON.parse(readFileSync(journal, 'utf8'))[0], id: 'cd'.repeat(32), nonce: '7', to: other };
  node.asked = p => { // while the wallet waits for this answer, another send writes its payment down
    if (p.id === node.posted[0].id && node.questions === 1) writeFileSync(journal, JSON.stringify([...JSON.parse(readFileSync(journal, 'utf8')), added]));
    return null;
  };
  node.questions = 0;
  await send(other, '1');
  const list = JSON.parse(readFileSync(journal, 'utf8'));
  assert.ok(list.some(p => p.id === added.id), 'the other send\'s payment is still in the list');
  assert.equal(list.length, 3);
  assert.equal(list[0].inBlock, 900, 'and what this send learned is written too');
});

test('(1.2.7) a list of sent payments that got damaged while the wallet asked is kept as it is, and nothing is sent', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send, journal } = wallet;
  await send(shop, '5');
  node.say = 'block';
  node.asked = () => { writeFileSync(journal, '[{"id":"ab'); return null; };
  await assert.rejects(send(other, '1'));
  assert.equal(readFileSync(journal, 'utf8'), '[{"id":"ab', 'not written over');
  assert.equal(node.posted.length, 1);
});

test('(1.2.5) a node on another computer that never answered is not believed when it says the payment arrived', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send } = wallet;
  node.mute = true;
  await assert.rejects(send(shop, '5'), /may have been sent/);
  Object.assign(node, { mute: false, say: 'block', posted: node.posted.slice(0, 1) }); // it came twice, the same bytes
  await assert.rejects(send(shop, '5'), error => /The node says it is in block 900, but this wallet can't check that/.test(error.message) && !/did arrive/.test(error.message));
  assert.equal(node.posted.length, 1);
});

test('(1.2.5) a damaged list of sent payments is never taken for an empty one', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, run, send, journal } = wallet;
  await send(shop, '5');
  node.say = 'block';
  const good = readFileSync(journal, 'utf8');
  for (const bad of [good.slice(0, 200), '', '{}', '[1]', '[{"id":"x"}]']) {
    writeFileSync(journal, bad);
    await assert.rejects(send(shop, '5'), error => error.exit === 1 && /can't be read: .*sent\.json\. .*so nothing was sent\. Look at your last payments first \(nostra wallet history|can't be read: .*node wallet\.js history/.test(error.message));
    await assert.rejects(run('resend', node.posted[0].id.slice(0, 10)), /can't be read/);
    assert.equal(readFileSync(journal, 'utf8'), bad, 'it is kept as it is');
  }
  assert.equal(node.posted.length, 1, 'nothing was signed');
  writeFileSync(journal, good);
  // It goes missing, or breaks, while the node is being asked: what was read before still holds.
  for (const ruin of [() => rmSync(journal), () => writeFileSync(journal, 'cut o')]) {
    node.asked = p => { if (p.id === node.posted[0].id) { ruin(); } return null; };
    await assert.rejects(send(shop, '5'), /already paid this address the same amount|can't be read/);
    node.asked = null;
    writeFileSync(journal, good);
  }
  assert.equal(node.posted.length, 1);
  rmSync(journal); // no list at all is an empty one, as on a new computer
  await send(other, '1');
  assert.equal(node.posted.length, 2);
});

test('(1.2.5) six sends at the very same moment: all six are on the list, and nothing is left behind', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send, journal } = wallet;
  await send(shop, '1');
  writeFileSync(`${journal}.lock`, '1'); // a lock from a wallet that was stopped long ago
  const { utimesSync } = await import('node:fs');
  utimesSync(`${journal}.lock`, 1, 1);
  await Promise.all([2, 3, 4, 5, 6, 7].map(n => send(other, String(n), '--again')));
  const list = JSON.parse(readFileSync(journal, 'utf8'));
  assert.equal(new Set(list.map(p => p.id)).size, 7);
  assert.equal(list.length, 7);
  assert.equal(existsSync(`${journal}.lock`), false);
  assert.deepEqual(readdirSync(join(journal, '..')).filter(name => /\.new$/.test(name)), []);
});

test('(1.2.5) the same send twice within one block is one payment: on the list once, and resend finds it', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, run, send, journal } = wallet;
  await send(shop, '5');
  await send(shop, '5'); // the node says it knows nothing: the same counter, height and amount, so the very same bytes
  assert.equal(node.posted[0].id, node.posted[1].id);
  const list = JSON.parse(readFileSync(journal, 'utf8'));
  assert.equal(list.length, 1);
  writeFileSync(journal, JSON.stringify([list[0], list[0]])); // as 1.2.4 left it
  assert.equal((await run('resend', list[0].id)).id, list[0].id);
});

test('(1.2.5) no answer about the proof of a replacement is "no answer", not "the node doesn\'t have it"', async t => {
  const wallet = await setup(t);
  if (!wallet) return;
  const { node, send, view } = wallet;
  await send(shop, '5');
  await send(other, '5'); // the same counter
  const [first, second] = node.posted;
  node.say = 'waiting';
  node.change = account => ({ ...account, nonce: '1', nextNonce: '1', payments: [{ ...view(second), height: 900 }] });
  node.asked = p => (p.id === second.id ? { ...view(p), height: 900 } : 404);
  let asked = 0;
  node.signed = p => (p.id === second.id && ++asked > 1 ? 429 : null); // the counter's own proof is answered, the next one isn't
  await assert.rejects(send(other, '6'), error => /didn't answer about an earlier payment/.test(error.message) && !/doesn't have it/.test(error.message));
  node.signed = null;
  await send(other, '6');
  assert.equal(node.posted.length, 3);
  assert.equal(first.nonce, second.nonce);
});
