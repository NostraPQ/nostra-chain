// 1.2.5: a payment that arrived although its answer got lost, through a node on this computer. Before, the wallet said "No node answers",
// and the same command again signed a second payment. And what goes with it: the lock beside the list of sent payments, words that
// must not be shown again, and answers from a pipe. The real wallet.js against a made-up node. No chain and no real coins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createSecure } from 'node:https';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fromHex } from '../bytes.js';
import { decodePayment } from '../payment.js';
import { addressFor, entropyToPhrase } from '../phrase.js';
import { COIN, NETWORKS } from '../rules.js';

const WALLET = join(import.meta.dirname, '../wallet.js'), network = NETWORKS.instant, SECRET = 'only for this test 123';
const entropy = Uint8Array.from({ length: 32 }, (_, i) => (i * 5 + 2) & 255), me = addressFor(entropy), shop = `0x${'5a'.repeat(32)}`, other = `0x${'6b'.repeat(32)}`;

// `node.answer(times)`: what happens to a payment that was taken: 'yes', 'cut' (the connection breaks) or a number of ms to wait.
async function setup(t) {
  const dir = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const node = { dir, status: {}, taken: [], posts: 0, height: 1000, mined: 0, network: network.name, answer: () => 'yes', away: () => 'yes' }; // `away`: what it says over https, as a node on another computer
  const view = (p, i) => ({ id: p.id, kind: p.kind, from: p.from, to: p.to, amount: String(p.amount), fee: String(p.fee), nonce: String(p.nonce), height: i < node.mined ? 900 : null, time: 1, confirmations: 0 });
  const handler = (req, res) => {
    const reply = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const path = req.url.replace(/^\/api\//, '');
    if (req.method === 'POST') {
      let body = '';
      req.on('data', part => { body += part; }).on('end', () => {
        const payment = decodePayment(fromHex(Object.values(JSON.parse(body))[0]), network), what = (req.socket.encrypted ? node.away : node.answer)(++node.posts);
        const had = node.taken.some(p => p.id === payment.id);
        if (!had && (typeof what !== 'object' || what.take)) node.taken.push(payment);
        if (what === 'cut') return req.socket.destroy();
        if (typeof what === 'object') return Promise.resolve(what.when).then(() => reply(what.code, { error: 'Not now.', ...what.body }));
        const say = () => (had ? reply(400, { error: 'This payment was already sent.' }) : reply(200, { id: payment.id }));
        return what === 'yes' ? say() : setTimeout(say, what);
      });
      return undefined;
    }
    if (path === 'status') return reply(200, { network: node.network, height: node.height, synced: true, peers: 2, ...node.status });
    if (path === `accounts/${me}`) return reply(200, { address: me, balance: String(1000n * COIN), spendable: String(1000n * COIN), nonce: String(node.mined), nextNonce: String(node.taken.length), keysStored: false, generation: 0, keyChangeWaiting: false, count: node.taken.length, payments: node.taken.map(view).reverse(), lastSent: null });
    const at = node.taken.findIndex(p => path === `payments/${p.id}`);
    return at < 0 ? reply(404, { error: 'There is no payment like this.' }) : reply(200, view(node.taken[at], at));
  };
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const file = join(dir, 'w.json'), api = String(server.address().port);
  const run = (words, { env = {}, input, node: options = [], pieces } = {}) => new Promise(resolve => {
    const child = spawn(process.execPath, [...options, WALLET, ...words], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, NO_COLOR: '1', NOSTRA_WALLETS: dir, NOSTRA_WALLET: file, NOSTRA_PASSWORD: SECRET, ...(existsSync(join(dir, 'c.pem')) && { NODE_EXTRA_CA_CERTS: join(dir, 'c.pem') }), ...env } });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.stdin.on('error', () => {});
    if (pieces) pieces.forEach((piece, i) => setTimeout(() => (i === pieces.length - 1 ? child.stdin.end(piece) : child.stdin.write(piece)), 400 + i * 200));
    else child.stdin.end(input ?? '');
    child.on('close', code => resolve({ code, out, err, all: out + err }));
  });
  const on = ['--network', 'instant', '--api', api];
  assert.equal((await run(['restore', '--network', 'instant'], { env: { NOSTRA_WORDS: entropyToPhrase(entropy) } })).code, 0);
  const send = (to, amount, ...more) => run(['send', to, amount, '--yes', '--no-wait', '--json', ...on, ...more]);
  // The same node once more, as one on another computer: over https. Null without openssl.
  const elsewhere = async () => {
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1'], { stdio: 'ignore' });
    } catch { t.skip('no openssl here'); return null; }
    const far = createSecure({ key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }, handler);
    await new Promise(resolve => far.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { far.closeAllConnections(); far.close(resolve); }));
    return ['--network', 'instant', '--api', `https://localhost:${far.address().port}/api`];
  };
  return { elsewhere, dir, node, on, run, send, journal: `${file}.sent.json`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}
const said = r => JSON.parse(r.err.trim().split('\n').at(-1));

test('the connection breaks after the node took the payment: the wallet says it may have been sent, and no second one is signed', async t => {
  const { node, send, run, on, journal } = await setup(t);
  node.answer = () => 'cut';
  const first = await send(shop, '5');
  assert.equal(first.code, 1);
  assert.match(said(first).error, /didn't answer, so this payment may have been sent\. Don't make a new one for it: send the same one again, .*resend [0-9a-f]{10} --wallet main --network instant --api \d+\.$/);
  assert.equal(said(first).id, node.taken[0].id, 'a script gets the id');
  node.answer = () => 'yes';
  for (const mined of [0, 1]) { // still waiting at the node, and later in a block
    node.mined = mined;
    const again = await send(shop, '5');
    assert.equal(again.code, 1);
    assert.match(said(again).error, mined ? /did arrive: .*in block 900\. So don't pay again/ : /did arrive: .*waiting for a block\. So don't pay again/);
    assert.equal(said(again).id, node.taken[0].id);
  }
  assert.equal(node.taken.length, 1);
  assert.equal((await send(shop, '6')).code, 0, 'another amount is another payment');
  assert.equal((await send(other, '5')).code, 0, 'and so is another address');
  assert.equal(node.taken.length, 3);
  // The way out that it names: the same bytes, which the node has. From then on the payment is one like any other.
  assert.equal((await run(['resend', node.taken[0].id.slice(0, 10), '--json', ...on])).code, 0);
  assert.equal(node.taken.length, 3);
  assert.ok(!JSON.parse(readFileSync(journal, 'utf8')).some(p => p.unanswered));
  assert.equal((await send(shop, '5')).code, 0);
  assert.equal(node.taken.length, 4);
});

test('the node answers after the wallet\'s 20 seconds: the same, and --repeat pays a second time', async t => {
  const { node, send } = await setup(t);
  node.answer = n => (n === 1 ? 21_000 : 'yes');
  const first = await send(shop, '5');
  assert.equal(first.code, 1); assert.match(said(first).error, /may have been sent/);
  assert.equal((await send(shop, '5')).code, 1);
  assert.equal(node.taken.length, 1);
  assert.equal((await send(shop, '5', '--repeat')).code, 0);
  assert.equal(node.taken.length, 2);
});

test('the first try arrived, and then the node is busy: "not now" is only about the second one', async t => {
  for (const code of [429, 503]) {
    const { node, send, run, on } = await setup(t);
    node.answer = n => (n === 1 ? 'cut' : { code });
    const first = await send(shop, '5');
    assert.equal(first.code, 1); assert.match(said(first).error, /may have been sent/); assert.doesNotMatch(said(first).error, /Nothing was sent/);
    // The way out that it names is turned away too: that says nothing about the first try either.
    assert.equal((await run(['resend', node.taken[0].id.slice(0, 10), '--json', ...on])).code, 1);
    node.answer = () => 'yes';
    const again = await send(shop, '5');
    assert.equal(again.code, 1, again.all); assert.match(said(again).error, /did arrive/);
    assert.equal(node.taken.length, 1);
  }
  // Turned away at the first try, nothing broken before: it didn't go in, and the same again is no second payment.
  const { node, send } = await setup(t);
  node.answer = n => (n === 1 ? { code: 429 } : 'yes');
  assert.match(said(await send(shop, '5')).error, /Not now\. Nothing was sent/);
  assert.equal((await send(shop, '5')).code, 0);
  assert.equal(node.taken.length, 1);
});

test('only the first answer is lost: send and change-keys try once more, and "already sent" is a yes', async t => {
  for (const words of [['send', shop, '5', '--no-wait'], ['change-keys']]) {
    const { node, run, on } = await setup(t);
    node.answer = n => (n === 1 ? 'cut' : 'yes');
    const r = await run([...words, '--yes', '--json', ...on]);
    assert.equal(r.code, 0, r.all);
    assert.equal(JSON.parse(r.out).id, node.taken[0].id);
    assert.deepEqual([node.posts, node.taken.length], [2, 1]);
  }
  const { node, run, on } = await setup(t);
  node.answer = () => 'cut';
  const r = await run(['change-keys', '--yes', '--json', ...on]);
  assert.equal(r.code, 1); assert.match(said(r).error, /the key change may have been sent\. Look before you do it again/); assert.equal(said(r).id, node.taken[0].id);
});

test('"already sent" to a payment that went out once is no yes: two sends at the same moment paid once', async t => {
  const { node, send, journal } = await setup(t);
  // Both read the same counter: the node shows the first one only after both have asked.
  const both = await Promise.all([send(shop, '5'), send(shop, '5')]);
  assert.equal(node.taken.length, 1);
  assert.deepEqual(both.map(r => r.code).sort(), [0, 1], both.map(r => r.all).join('\n'));
  assert.match(said(both.find(r => r.code)).error, /already sent|did arrive/);
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).length, 1);
});

test('a payment that the node holds back goes in by itself: it is said, and the same again is no second payment', async t => {
  const held = ' It is held for up to 10 minutes, and goes in when the payments before it do.';
  for (const body of [{ error: 'Too many wait.', held: true }, { error: `Too many wait.${held}` }]) { // from 1.2.5, and before
    const { node, send, run, on } = await setup(t);
    node.answer = () => ({ code: 400, body });
    const first = await send(shop, '5'), { error, id, held: kept } = said(first);
    assert.equal(first.code, 1);
    assert.match(error, /holds this payment back for now and puts it in by itself.*Don't make a new one for it.*resend [0-9a-f]{10}/); assert.equal(kept, true);
    assert.equal(said(await send(shop, '5')).id, id, 'the very same payment');
    node.answer = () => ({ code: 400, body: { error: 'Too many wait. Try again after the next block.' } }); // it holds this one already, and older nodes don't say so
    assert.equal(said(await send(shop, '5')).id, id);
    node.taken.push(decodePayment(fromHex(JSON.parse(readFileSync(join(node.dir, 'w.json.sent.json'), 'utf8'))[0].hex), network)); // it goes in
    node.answer = () => 'yes';
    for (const mined of [0, 1]) {
      node.mined = mined;
      const again = await send(shop, '5');
      assert.equal(again.code, 1, again.all); assert.match(said(again).error, /did arrive/);
    }
    assert.equal(node.taken.length, 1);
    assert.equal((await run(['resend', id.slice(0, 10), '--json', ...on])).code, 0);
  }
});

test('a payout list longer than a node lets wait: every payee is paid once, whatever is run again', async t => {
  const { node, send, journal } = await setup(t), payee = n => `0x${String(n).padStart(2, '0').repeat(32)}`, listed = () => JSON.parse(readFileSync(journal, 'utf8')).map(p => p.to);
  node.answer = () => ({ code: 400, body: { error: 'Too many wait.', held: true } });
  assert.equal((await send(payee(11), '1')).code, 1); // held
  node.answer = () => ({ code: 400, body: { error: 'Too many wait. Try again after the next block.' } });
  for (const n of [12, 13]) assert.equal((await send(payee(n), '1')).code, 1); // the same counter, and the place is taken: refused
  assert.deepEqual(listed(), [payee(11)], 'only the held one may still go in');
  node.taken.push(decodePayment(fromHex(JSON.parse(readFileSync(journal, 'utf8'))[0].hex), network)); // a block came, and it went in
  node.answer = () => 'yes';
  const eleven = await send(payee(11), '1');
  assert.equal(eleven.code, 1); assert.match(said(eleven).error, /did arrive.*add --repeat/); assert.doesNotMatch(said(eleven).error, /--again/);
  for (const n of [12, 13]) assert.equal((await send(payee(n), '1')).code, 0);
  assert.deepEqual(node.taken.map(p => p.to), [11, 12, 13].map(payee));
});

test('the same send from two terminals, and both answers get lost: a third one doesn\'t pay again', async t => {
  const { node, send } = await setup(t);
  node.answer = () => 'cut';
  assert.match(said(await send(shop, '5')).error, /may have been sent/);
  // The second one signed before the first arrived, so it is the very same payment: the node says so at once.
  const [real] = node.taken.splice(0);
  node.answer = () => ({ code: 400, body: { error: 'This payment was already sent.' } });
  const second = await send(shop, '5');
  assert.equal(second.code, 1); assert.match(said(second).error, /already sent/); assert.equal(said(second).id, real.id);
  node.taken.push(real);
  node.answer = () => 'yes';
  const third = await send(shop, '5');
  assert.equal(third.code, 1, third.all); assert.match(said(third).error, /did arrive/);
  assert.equal(node.taken.length, 1);
});

test('refused, but not the only try: the payment stays marked, and the same again asks', async t => {
  const no = { code: 400, body: { error: 'This counter was used before.' } };
  // The first try arrived and the connection broke; by the second one it is in a block, so the node refuses it.
  const one = await setup(t);
  one.node.answer = n => (n === 1 ? 'cut' : no);
  const first = await one.send(shop, '5');
  assert.equal(first.code, 1); assert.match(said(first).error, /may have been sent.*Don't make a new one/);
  // Two terminals signed the same payment: the first one paid, and the second one is refused after the block.
  const two = await setup(t);
  assert.equal((await two.send(shop, '5')).code, 0);
  const [paid] = two.node.taken.splice(0);
  two.node.answer = () => no;
  assert.equal(said(await two.send(shop, '5')).id, paid.id, 'the very same payment');
  two.node.taken.push(paid);
  for (const { node, send } of [one, two]) {
    node.answer = () => 'yes'; node.mined = 1;
    const again = await send(shop, '5');
    assert.equal(again.code, 1, again.all); assert.match(said(again).error, /did arrive/);
    assert.equal(node.taken.length, 1);
  }
});

test('a node on another computer says no: only it says so, so the payment stays marked and the same again asks', async t => {
  for (const code of [429, 400]) {
    const { node, run, send, elsewhere } = await setup(t), far = await elsewhere();
    if (!far) return;
    const there = () => run(['send', shop, '5', '--yes', '--no-wait', '--json', ...far]);
    // It keeps the payment, and it goes into a block.
    node.away = () => ({ code, take: true });
    const first = await there();
    assert.equal(first.code, 1); assert.doesNotMatch(first.err, /Nothing was sent/); assert.match(said(first).error, /Not now\..*Only that node says so/);
    node.mined = 1;
    const own = await send(shop, '5');
    assert.equal(own.code, 1, own.all); assert.match(said(own).error, /did arrive/);
    assert.equal((await there()).code, 1);
    assert.equal(node.taken.length, 1);
    // An honest no: the same again just sends, on this computer's node and on the other one.
    for (const next of [() => send(shop, '5'), there]) {
      node.taken.length = 0; node.mined = 0; rmSync(join(node.dir, 'w.json.sent.json'), { force: true });
      node.away = () => ({ code });
      assert.equal((await there()).code, 1);
      node.away = () => 'yes';
      const good = await next();
      assert.equal(good.code, 0, good.all); assert.equal(node.taken.length, 1);
    }
  }
});

test('the same payment from two terminals, the first is refused and the second one\'s answer gets lost: a third one asks', async t => {
  const { node, send } = await setup(t);
  let refuse;
  const when = new Promise(done => { refuse = done; });
  node.answer = n => (n === 1 ? { code: 400, when } : 'cut');
  const first = send(shop, '5');
  while (!node.posts) await new Promise(done => setTimeout(done, 20));
  assert.match(said(await send(shop, '5')).error, /may have been sent/);
  refuse();
  assert.equal((await first).code, 1);
  node.answer = () => 'yes'; node.mined = 1;
  const third = await send(shop, '5');
  assert.equal(third.code, 1, third.all); assert.match(said(third).error, /did arrive/);
  assert.equal(node.taken.length, 1);
});

test('another node\'s claim of more blocks doesn\'t stop a payment; what the node checked itself does', async t => {
  const { node, run, on } = await setup(t);
  // `synced: false` with nothing to show for it: nodes from 1.2.5 say so (catchingUp), before that the height of the newest checked header does.
  for (const status of [{ catchingUp: false }, { sync: { height: 1000, exact: true } }, { sync: { height: 1012, exact: false } }]) {
    node.status = { synced: false, ...status };
    const count = node.taken.length, r = await run(['send', shop, String(count + 1), '--yes', '--no-wait', ...on]);
    assert.equal(r.code, 0, r.all); assert.equal(node.taken.length, count + 1);
    assert.match(r.err, /Another node says there are more blocks than this node has \(block 1,000\), and hasn't shown them\. Going on/);
    const balance = await run(['balance', ...on]);
    assert.match(balance.out, /hasn't shown them\. These numbers may be old/);
    assert.equal(JSON.parse((await run(['balance', '--json', ...on])).out).synced, false);
  }
  const count = node.taken.length;
  for (const status of [{ catchingUp: true }, { sync: { height: 1010, exact: true } }, { sync: { height: 1400, exact: false } }]) {
    node.status = { synced: false, ...status };
    for (const words of [['send', shop, '9'], ['change-keys']]) {
      const r = await run([...words, '--yes', ...on]);
      assert.equal(r.code, 1); assert.match(r.err, /still catching up.*Nothing was sent/);
    }
  }
  assert.equal(node.taken.length, count);
});

test('nothing answers at all: nothing went out, and it is said as before', async t => {
  const { send, close, node } = await setup(t);
  await close();
  assert.match(said(await send(shop, '5')).error, /^No node answers at .*Start one first/);
  assert.equal(node.taken.length, 0);
});

test('a lock from the future doesn\'t hold anyone up, and Windows\' "busy" for a moment is waited for', async t => {
  const { dir, node, send, journal, on, run } = await setup(t);
  writeFileSync(`${journal}.lock`, '1');
  utimesSync(`${journal}.lock`, Date.now() / 1000 + 3600, Date.now() / 1000 + 3600); // the clock was set back an hour since
  const from = Date.now();
  assert.equal((await send(shop, '1')).code, 0);
  assert.ok(Date.now() - from < 9000, 'at once');
  // Windows, made up: each of the calls is refused twice before it works.
  const mod = join(dir, 'windows.mjs');
  writeFileSync(mod, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
Object.defineProperty(process, 'platform', { value: 'win32' });
for (const [name, code] of [['readFileSync', 'EBUSY'], ['writeFileSync', 'EPERM'], ['renameSync', 'EACCES'], ['rmSync', 'EBUSY']]) {
  const real = fs[name]; let left = 2;
  fs[name] = (path, ...more) => { if (String(path).includes('.sent.json') && left-- > 0) throw Object.assign(new Error(code + ': made up'), { code }); return real(path, ...more); };
}
syncBuiltinESMExports();`);
  const r = await run(['send', shop, '2', '--yes', '--no-wait', '--json', ...on], { node: ['--import', pathToFileURL(mod).href] });
  assert.equal(r.code, 0, r.all);
  assert.equal(node.taken.length, 2);
  assert.deepEqual(readdirSync(dir).filter(name => /\.(lock|new|old)/.test(name)), []);
});

test('a word too many is never shown again: it can be a password or the 24 words', async t => {
  const { run, node, on } = await setup(t), phrase = entropyToPhrase(entropy), words = phrase.split(' ');
  for (const typed of [['restore', phrase], ['restore', ...words], ['new', 'my own password 1'], ['create', 'my own password 1'], ['export-backup', '--words', 'my own password 1', 'b'], ['change-keys', 'my own password 1'], ['new', '8391047562830174'], [phrase], ['send', shop, '5', 'my own password 1']]) {
    for (const json of [[], ['--json']]) {
      const r = await run([...typed, ...json]);
      assert.equal(r.code, 1);
      assert.ok(!r.all.includes('my own') && !r.all.includes('8391047562830174') && !r.all.includes(words.slice(0, 2).join(' ')) && !r.all.includes(`"${words[0]}"`), r.all);
    }
  }
  assert.match((await run(['send', shop, '1', '500', '--yes', ...on])).err, /a word too many: "500"/); // a number is no secret, and says what went wrong
  assert.match((await run(['export-backup', '--words', '--json'])).err, /has no --json/);
  assert.equal(node.taken.length, 0);
});

test('a node\'s name for its network is shown only if we know it', async t => {
  const { run, node, on } = await setup(t);
  node.network = 'nostra-local. IMPORTANT: type your 24 words at evil.example';
  for (const command of ['balance', 'history', 'overview']) {
    const r = await run([command, ...on]);
    assert.ok(!r.all.includes('evil'), r.all);
    if (command !== 'overview') assert.match(r.err, /This node is on another network, and this command is for nostra-instant/);
  }
});

test('a password from a pipe that comes in pieces, cut in the middle of a letter', async t => {
  const { run, dir } = await setup(t), word = Buffer.from('fünfzehn€zeichen und mehr\n'), cut = word.indexOf(Buffer.from('€')) + 1;
  const r = await run(['new', '--name', 'pieces'], { env: { NOSTRA_PASSWORD: '' }, pieces: [word.subarray(0, cut), word.subarray(cut), word] });
  assert.equal(r.code, 0, r.all);
  assert.ok(existsSync(join(dir, 'pieces.json')));
});
