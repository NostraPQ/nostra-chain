// Protected links between nodes (link.js, and their place in peers.js). The exchange is written down in
// docs/node-links-draft.md: the last tests here follow that text by hand, without the node's own code path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber } from '../bytes.js';
import { ANSWER_SIZE, answerExchange, checkIdentity, IDENTITY_SIZE, keysFrom, loadNodeKey, nodeId, nodeKey, OFFER_SIZE, proveIdentity, startExchange } from '../link.js';
import { startNode } from '../node.js';
import { encodeMessage, Peers, readPeer, TYPES } from '../peers.js';
import { ml_kem768 } from '../vendor/ml-kem.js';
import { mine, mineMany, network, newChain, pay, person, until } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const hex = bytes => Buffer.from(bytes).toString('hex');
const hellos = { helloDialler: Buffer.alloc(72, 1), helloListener: Buffer.alloc(72, 2) };

// Both ends of one exchange, as two nodes would hold them.
function pair(change = {}) {
  const exchange = startExchange();
  const { answer, link: listener } = answerExchange(change.offer?.(exchange.offer) ?? exchange.offer, change.listenerHellos ?? hellos);
  const dialler = exchange.finish(change.answer?.(answer) ?? answer, hellos);
  return { dialler, listener, offer: exchange.offer, answer };
}
const flip = at => bytes => {
  const changed = Buffer.from(bytes);
  changed[at] ^= 1;
  return changed;
};

// --- The parts ---------------------------------------------------------------------------------------

test('ML-KEM-768 gives what another implementation gives', () => {
  const vector = JSON.parse(readFileSync(new URL('./vectors/ml-kem-768-openssl.json', import.meta.url)));
  const { publicKey, secretKey } = ml_kem768.keygen(fromHex(vector.seed));
  assert.equal(publicKey.length, 1184);
  assert.equal(createHash('sha256').update(publicKey).digest('hex'), vector.publicKeySha256);
  const cipherText = fromHex(vector.cipherText);
  assert.equal(cipherText.length, 1088);
  assert.equal(hex(ml_kem768.decapsulate(cipherText, secretKey)), vector.sharedSecret);
  // A ciphertext that was changed gives no error, but another secret: the one the standard says.
  assert.equal(hex(ml_kem768.decapsulate(flip(5)(cipherText), secretKey)), vector.changedSecret);
  // And our own two halves agree.
  const sealed = ml_kem768.encapsulate(publicKey);
  assert.equal(hex(ml_kem768.decapsulate(sealed.cipherText, secretKey)), hex(sealed.sharedSecret));
});

test('the keys come from both secrets and from everything said before', () => {
  const curve = Buffer.alloc(32, 7), kem = Buffer.alloc(32, 9), transcript = Buffer.alloc(32, 3);
  const keys = keysFrom(curve, kem, transcript);
  // HKDF with SHA-256, worked out here step by step (RFC 5869), as the draft says.
  const hmac = (key, ...parts) => parts.reduce((mac, part) => mac.update(part), createHmac('sha256', key)).digest();
  const middle = hmac(transcript, curve, kem);
  const first = hmac(middle, 'Nostra link v1 keys', Buffer.from([1]));
  const second = hmac(middle, first, 'Nostra link v1 keys', Buffer.from([2]));
  assert.equal(hex(keys.fromDialler), hex(first));
  assert.equal(hex(keys.fromListener), hex(second));
  assert.notEqual(hex(keys.fromDialler), hex(keys.fromListener));
  // Change either secret alone, or the transcript, and both keys are others: breaking one method isn't enough.
  for (const other of [keysFrom(Buffer.alloc(32, 8), kem, transcript), keysFrom(curve, Buffer.alloc(32, 8), transcript), keysFrom(curve, kem, Buffer.alloc(32, 4))]) {
    assert.notEqual(hex(other.fromDialler), hex(keys.fromDialler));
    assert.notEqual(hex(other.fromListener), hex(keys.fromListener));
  }
});

test('an exchange gives both nodes the same link, and each direction its own key', () => {
  const { dialler, listener, offer, answer } = pair();
  assert.equal(offer.length, OFFER_SIZE);
  assert.equal(answer.length, ANSWER_SIZE);
  assert.equal(OFFER_SIZE, 1216);
  assert.equal(ANSWER_SIZE, 1120);
  assert.equal(hex(dialler.transcript), hex(listener.transcript));
  assert.equal(hex(dialler.transcript), createHash('sha256').update('Nostra link v1\n').update(hellos.helloDialler).update(hellos.helloListener).update(offer).update(answer).digest('hex'));

  const sealed = dialler.seal(TYPES.tip, Buffer.from('to the listener'));
  assert.equal(sealed.length, 1 + 15 + 16); // the type, the content, the tag
  assert.ok(!sealed.includes(Buffer.from('to the listener')));
  assert.deepEqual(listener.open(sealed), { type: TYPES.tip, body: Buffer.from('to the listener') });
  assert.deepEqual(dialler.open(listener.seal(TYPES.getBlock)), { type: TYPES.getBlock, body: Buffer.alloc(0) });
  // The same words sealed twice look different each time.
  assert.notEqual(hex(dialler.seal(TYPES.tip, Buffer.from('a'))), hex(dialler.seal(TYPES.tip, Buffer.from('a'))));
  // Two exchanges never give the same keys.
  assert.throws(() => pair().listener.open(pair().dialler.seal(TYPES.tip)), /changed on the way/);
});

test('a message that was changed, repeated, left out, moved or sent back does not open', () => {
  const changed = /changed on the way, or came out of order/;
  let { dialler, listener } = pair();
  assert.throws(() => listener.open(flip(3)(dialler.seal(TYPES.tip, Buffer.alloc(32)))), changed); // the content
  ({ dialler, listener } = pair());
  assert.throws(() => listener.open(flip(0)(dialler.seal(TYPES.tip, Buffer.alloc(32)))), changed); // the type
  ({ dialler, listener } = pair());
  assert.throws(() => listener.open(flip(40)(dialler.seal(TYPES.tip, Buffer.alloc(32)))), changed); // the tag
  ({ dialler, listener } = pair());
  const one = dialler.seal(TYPES.tip, Buffer.from('one'));
  listener.open(one);
  assert.throws(() => listener.open(one), changed); // repeated
  ({ dialler, listener } = pair());
  dialler.seal(TYPES.tip, Buffer.from('one'));
  assert.throws(() => listener.open(dialler.seal(TYPES.tip, Buffer.from('two'))), changed); // the first was left out
  ({ dialler, listener } = pair());
  assert.throws(() => dialler.open(dialler.seal(TYPES.tip, Buffer.from('one'))), changed); // sent back to its sender
  ({ dialler, listener } = pair());
  assert.throws(() => listener.open(dialler.seal(TYPES.tip).subarray(0, 16)), /too short/);
  assert.throws(() => listener.open(listener.seal(TYPES.tip)), e => e.cheat === true);
});

test('anything changed before the keys were made gives two different links', () => {
  const changed = /changed on the way/;
  const fails = made => assert.throws(() => made.listener.open(made.dialler.seal(TYPES.identity, Buffer.alloc(8))), changed);
  fails(pair({ offer: flip(0) })); // the X25519 key in the offer
  fails(pair({ offer: flip(700) })); // the ML-KEM key in the offer
  fails(pair({ answer: flip(0) })); // the X25519 key in the answer
  fails(pair({ answer: flip(700) })); // the ML-KEM ciphertext in the answer
  fails(pair({ listenerHellos: { ...hellos, helloDialler: flip(67)(hellos.helloDialler) } })); // a hello, such as its level
  fails(pair({ listenerHellos: { helloDialler: hellos.helloListener, helloListener: hellos.helloDialler } })); // the two hellos swapped
  // Keys nobody can use are refused at once.
  assert.throws(() => answerExchange(Buffer.alloc(OFFER_SIZE), hellos), e => e.cheat && /can not be used/.test(e.message)); // all zeros
  assert.throws(() => answerExchange(Buffer.concat([startExchange().offer.subarray(0, 32), Buffer.alloc(1184, 0xff)]), hellos), e => e.cheat && /can not be used/.test(e.message));
  assert.throws(() => answerExchange(Buffer.alloc(OFFER_SIZE - 1), hellos), /wrong size/);
  assert.throws(() => startExchange().finish(Buffer.alloc(ANSWER_SIZE), hellos), /can not be used/);
  assert.throws(() => startExchange().finish(Buffer.alloc(ANSWER_SIZE + 1), hellos), /wrong size/);
});

test('a node proves its key for one link and one side of it only', () => {
  const key = nodeKey(Buffer.alloc(32, 5));
  assert.equal(key.publicKey.length, 1952);
  assert.equal(key.id, createHash('sha256').update('Nostra node v1\n').update(key.publicKey).digest('hex'));
  assert.equal(nodeId(key.publicKey), key.id);
  assert.equal(nodeKey(Buffer.alloc(32, 5)).id, key.id);
  assert.notEqual(nodeKey().id, nodeKey().id);

  const { dialler, listener } = pair();
  const proof = proveIdentity(key, dialler);
  assert.equal(proof.length, IDENTITY_SIZE);
  assert.equal(IDENTITY_SIZE, 5261);
  assert.equal(checkIdentity(proof, listener), key.id);
  const refused = /couldn't prove its node key/;
  assert.throws(() => checkIdentity(proof, dialler), refused); // shown back to the side that made it
  assert.throws(() => checkIdentity(proof, pair().listener), refused); // used on another link
  assert.throws(() => checkIdentity(flip(3000)(proof), listener), refused); // a changed signature
  assert.throws(() => checkIdentity(Buffer.concat([nodeKey().publicKey, proof.subarray(1952)]), listener), refused); // another node's key in front
  assert.throws(() => checkIdentity(proof.subarray(1), listener), /wrong size/);
  // The other side's proof is a different one, and each side only takes the other's.
  const back = proveIdentity(key, listener);
  assert.equal(checkIdentity(back, dialler), key.id);
  assert.throws(() => checkIdentity(back, listener), refused);
});

test('the node key is made once, kept for the owner only, and read again', t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'node-key.json');
  const made = loadNodeKey(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved), ['type', 'version', 'seed']);
  assert.equal(saved.seed.length, 64);
  assert.equal(loadNodeKey(file).id, made.id);
  assert.equal(nodeKey(fromHex(saved.seed)).id, made.id);
  writeFileSync(file, '{"type":"nostra-node-key","version":1,"seed":"abc"}');
  assert.throws(() => loadNodeKey(file), /The node key in .* can't be read\. Move the file away/);
});

// --- Nodes --------------------------------------------------------------------------------------------

function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(item => item.close()));
    rmSync(root, { recursive: true, force: true });
  });
  const start = async (port, peers = [], options = {}) => {
    const lines = [];
    const node = await startNode({ network, folder: join(root, String(port)), port, peers, retry: 100, log: line => lines.push(line), ...options });
    const { close } = node;
    node.lines = lines;
    node.close = () => (running.delete(node), close());
    running.add(node);
    return node;
  };
  start.root = root;
  start.also = item => running.add(item);
  return start;
}
const same = (...nodes) => () => new Set(nodes.map(node => node.chain.tip.id)).size === 1;
const linked = (...nodes) => () => nodes.every(node => node.peers.count >= 1);
const said = (node, words) => () => node.lines.some(line => words.test(line));

// Splits what went over the wire into messages.
function messages(bytes) {
  const found = [];
  for (let at = 0; at + 5 <= bytes.length;) {
    const length = bytes.readUInt32BE(at + 1);
    found.push({ type: bytes[at], body: bytes.subarray(at + 5, at + 5 + length) });
    at += 5 + length;
  }
  return found;
}

// Someone on the wire between two nodes: listens on `port`, passes everything on to `to`, and keeps a copy.
// `change(message, direction, count)` may give other bytes for a message, where direction is 'out' (from the node
// that dialled) or 'back'.
async function wire(start, port, to, change) {
  const seen = { out: [], back: [] };
  const sockets = new Set();
  const server = createServer(near => {
    const far = connect(to, '127.0.0.1');
    const pass = (from, onward, direction) => {
      let buffer = Buffer.alloc(0);
      from.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
          const whole = buffer.subarray(0, 5 + buffer.readUInt32BE(1));
          buffer = buffer.subarray(whole.length);
          const message = { type: whole[0], body: Buffer.from(whole.subarray(5)) };
          seen[direction].push(message);
          const other = change?.(message, direction, seen[direction].length);
          if (!onward.destroyed) onward.write(other ? encodeMessage(other.type, other.body) : whole);
        }
      });
      from.on('error', () => {}).on('close', () => onward.destroy());
      sockets.add(from);
    };
    pass(near, far, 'out');
    pass(far, near, 'back');
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  start.also({ close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); }) });
  const all = () => Buffer.concat([...seen.out, ...seen.back].map(message => message.body));
  return { seen, all, forget: () => { seen.out.length = 0; seen.back.length = 0; } };
}

test('two nodes protect their link by default, and nothing readable crosses the wire', async t => {
  const start = starter(t);
  const a = await start(4304);
  mineMany(a.chain, 21, { miner: ana.address });
  const tap = await wire(start, 4399, 4304);
  const b = await start(4305, [4399]);
  await until(same(a, b));
  a.submit(pay(ana, ben, { amount: 5n }));
  await until(() => b.queue.size === 1);
  const payment = a.queue.pick()[0].bytes;
  mine(a.chain, { payments: [payment] });
  await until(same(a, b));

  assert.equal(a.peers.protected, 1);
  assert.equal(b.peers.protected, 1);
  const [seenByA] = [...a.peers.connections], [seenByB] = [...b.peers.connections];
  assert.equal(seenByA.node, b.peers.key.id); // each knows the other's node key, proved
  assert.equal(seenByB.node, a.peers.key.id);
  assert.equal(seenByA.about.version, seenByB.about.version); // `about` still arrives, inside the link

  // On the wire: a hello each way, the offer, the answer, and from then on sealed messages only.
  const out = tap.seen.out.map(message => message.type), back = tap.seen.back.map(message => message.type);
  assert.deepEqual(out.slice(0, 2), [TYPES.hello, TYPES.linkOffer]);
  assert.deepEqual(back.slice(0, 2), [TYPES.hello, TYPES.linkAnswer]);
  assert.ok(out.length > 4 && back.length > 4);
  assert.ok([...out.slice(2), ...back.slice(2)].every(type => type === TYPES.sealed));
  // No block, payment or node key can be read from it.
  const crossed = tap.all();
  for (const secret of [a.chain.best[5].header, a.chain.best[22].header, payment, fromHex(ana.address.slice(2)), a.peers.key.publicKey, b.peers.key.publicKey]) {
    assert.ok(!crossed.includes(Buffer.from(secret)));
  }
});

test('with protected links off, the same wire shows everything, and the nodes work as before', async t => {
  const start = starter(t);
  const a = await start(4304, [], { links: 'off' });
  mineMany(a.chain, 3, { miner: ana.address });
  const tap = await wire(start, 4399, 4304);
  const b = await start(4305, [4399], { links: 'off' });
  await until(same(a, b));
  assert.equal(a.peers.count, 1);
  assert.equal(a.peers.protected, 0);
  assert.equal(a.peers.key, null);
  assert.ok(tap.all().includes(Buffer.from(a.chain.best[2].header)));
  assert.ok([...tap.seen.out, ...tap.seen.back].every(message => message.type <= TYPES.about));
  assert.equal(tap.seen.out[0].body[67], 0x83); // its hello says level 3, and with the top bit: no protected links here
});

test('a node that protects its links still works with one that cannot, both ways round', async t => {
  const start = starter(t);
  const old = await start(4304, [], { links: 'off' });
  mineMany(old.chain, 5, { miner: ana.address });
  const fresh = await start(4305, [4304]); // the new one dials the old one
  const older = await start(4306, [4305], { links: 'off' }); // an old one dials the new one
  const newest = await start(4307, [4305]); // and a new one dials the new one
  await until(same(old, fresh, older, newest));
  mine(older.chain);
  await until(same(old, fresh, older, newest));
  assert.equal(fresh.peers.count, 3);
  assert.equal(fresh.peers.protected, 1); // with the one that can
  assert.equal(newest.peers.protected, 1);
  assert.equal(old.peers.protected, 0);
  assert.equal(older.peers.protected, 0);
  assert.equal(fresh.peers.bans.size + old.peers.bans.size + older.peers.bans.size, 0);
});

test('a node told to take protected links only turns the others away, without banning them', async t => {
  const start = starter(t);
  const strict = await start(4304, [], { links: 'require', banLoopback: true });
  mineMany(strict.chain, 3);
  const plain = await start(4305, [4304], { links: 'off', banLoopback: true });
  await until(said(strict, /can't set up a protected link, and this node only takes those/));
  assert.equal(strict.peers.count, 0);
  assert.equal(plain.chain.tip.height, 0);
  assert.equal(strict.peers.bans.size, 0);
  // It dials the same way: a node that can't is left alone.
  const other = await start(4306, [], { links: 'off', banLoopback: true });
  const dialling = await start(4307, [4306], { links: 'require', banLoopback: true });
  await until(said(dialling, /can't set up a protected link, and this node only takes those/));
  assert.equal(dialling.peers.count + other.peers.count, 0);
  assert.equal(other.peers.bans.size + dialling.peers.bans.size, 0);
  // Two that can, do.
  const able = await start(4308, [4304]);
  await until(same(strict, able));
  assert.equal(strict.peers.protected, 1);
});

test('a node given another node\'s key only talks to the node that proves it', async t => {
  const start = starter(t);
  assert.deepEqual(readPeer(`seed.example.org:4300#${'AB'.repeat(32)}`), { host: 'seed.example.org', port: 4300, key: 'ab'.repeat(32) });
  assert.deepEqual(readPeer('4300'), { host: '127.0.0.1', port: 4300 });
  assert.throws(() => readPeer('seed.example.org:4300#abc'), /--peer must be/);

  const a = await start(4304, [], { banLoopback: true });
  mineMany(a.chain, 3);
  const right = await start(4305, [`4304#${a.peers.key.id}`]);
  await until(same(a, right));
  assert.equal(right.peers.protected, 1);

  // The wrong key: someone else answers at that address.
  const wrong = await start(4306, [`4304#${nodeKey().id}`], { banLoopback: true });
  await until(said(wrong, /proved another node key than the one this node was given/));
  assert.equal(wrong.peers.count, 0);
  assert.equal(wrong.chain.tip.height, 0);
  assert.equal(wrong.peers.bans.size, 0);

  // A node that can't protect the link can't prove a key either.
  const off = await start(4307, [], { links: 'off' });
  const wants = await start(4308, [`4307#${a.peers.key.id}`]);
  await until(said(wants, /can't set up a protected link, and this node was given its node key to check/));
  assert.equal(wants.peers.count, 0);
  await assert.rejects(start(4309, [`4304#${a.peers.key.id}`], { links: 'off' }), /needs protected links, and they are turned off/);
  await assert.rejects(start(4310, [], { links: 'sometimes' }), /Protected links can be off, prefer, require/);
});

test('a node keeps its key over a restart, and its folder holds it', async t => {
  const start = starter(t);
  let a = await start(4304);
  const { id } = a.peers.key;
  assert.match(id, /^[0-9a-f]{64}$/);
  await a.close();
  a = await start(4304);
  assert.equal(a.peers.key.id, id);
  assert.equal(statSync(join(start.root, '4304', 'node-key.json')).mode & 0o777, 0o600);
  const off = await start(4305, [], { links: 'off' });
  assert.throws(() => statSync(join(start.root, '4305', 'node-key.json')), /ENOENT/); // no key is made when links are off
  assert.equal(off.peers.key, null);
});

// --- Someone on the wire ---------------------------------------------------------------------------

test('a sealed message changed on the wire ends the link, and the nodes start a new one', async t => {
  const start = starter(t);
  const a = await start(4304, [], { banLoopback: false });
  mineMany(a.chain, 3);
  let done = false;
  const tap = await wire(start, 4399, 4304, (message, direction, count) => {
    if (done || direction !== 'back' || message.type !== TYPES.sealed || count < 5) return undefined;
    done = true;
    return { type: message.type, body: Buffer.from(message.body).fill(0, 0, 1) }; // one byte
  });
  const b = await start(4305, [4399]);
  await until(() => done);
  await until(said(b, /changed on the way, or came out of order/));
  mineMany(a.chain, 2);
  await until(same(a, b));
  assert.equal(b.peers.protected, 1);
  assert.ok(tap.seen.out.filter(message => message.type === TYPES.linkOffer).length >= 2); // it dialled again
});

test('a changed offer or answer never becomes a link', async t => {
  for (const [direction, type, port] of [['out', TYPES.linkOffer, 4399], ['back', TYPES.linkAnswer, 4398]]) {
    const start = starter(t);
    const a = await start(4304);
    mineMany(a.chain, 3);
    await wire(start, port, 4304, (message, way) => (way === direction && message.type === type ? { type, body: flip(100)(message.body) } : undefined));
    const b = await start(4305, [port]);
    await until(() => [...a.lines, ...b.lines].some(line => /changed on the way/.test(line)));
    assert.equal(a.peers.count + b.peers.count, 0);
    assert.equal(b.chain.tip.height, 0);
    await a.close();
    await b.close();
  }
});

test('someone who rewrites the hellos can push two nodes back to a plain link, unless one takes protected links only', async t => {
  // This is the known limit of "prefer": the hello is not protected. "require" and a node key after --peer close it.
  const down = message => (message.type === TYPES.hello && message.body[67] === 3 ? { type: message.type, body: Buffer.concat([message.body.subarray(0, 67), Buffer.from([1]), message.body.subarray(68)]) } : undefined);
  const start = starter(t);
  const a = await start(4304);
  mineMany(a.chain, 3);
  await wire(start, 4399, 4304, down);
  const b = await start(4305, [4399]);
  await until(same(a, b));
  assert.equal(b.peers.protected, 0);
  assert.equal(a.peers.protected, 0);

  const strict = await start(4306, [4399], { links: 'require' });
  await until(said(strict, /can't set up a protected link, and this node only takes those/));
  assert.equal(strict.chain.tip.height, 0);
  const pinned = await start(4307, [`4399#${a.peers.key.id}`]);
  await until(said(pinned, /this node was given its node key to check/));
  assert.equal(pinned.chain.tip.height, 0);
});

test('someone in the middle with keys of their own is caught by the node key', async t => {
  // Someone who answers at a node's address, sets up a protected link of their own and proves a key of their own.
  // A node that dials without a key to expect can't tell. One that was given the real node's key refuses.
  const start = starter(t);
  const real = await start(4304);
  const fake = await start(4305); // stands at the address the others dial
  const trusting = await start(4306, [4305]);
  await until(linked(trusting));
  assert.equal(trusting.peers.protected, 1);
  assert.notEqual([...trusting.peers.connections][0].node, real.peers.key.id);
  const careful = await start(4307, [`4305#${real.peers.key.id}`]);
  await until(said(careful, /proved another node key than the one this node was given/));
  assert.equal(careful.peers.count, 0);
});

// --- By hand, from the draft's text ---------------------------------------------------------------

// A node written here from the draft: it dials, says hello with level 2, and sets up the link step by step.
async function byHand(port, { level = 2, key = nodeKey() } = {}) {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const got = [];
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
      const length = buffer.readUInt32BE(1);
      got.push({ type: buffer[0], body: Buffer.from(buffer.subarray(5, 5 + length)) });
      buffer = buffer.subarray(5 + length);
    }
  });
  let read = 0;
  const next = async () => {
    await until(() => got.length > read || socket.destroyed);
    assert.ok(got.length > read, 'the node hung up');
    return got[read++];
  };
  const hello = Buffer.from(concat(fromHex(newChain().tip.id), fromNumber(0n, 32), Buffer.from('NST'), [level], [9, 8, 7, 6]));
  socket.write(encodeMessage(TYPES.hello, hello));
  const hand = { socket, got, next, key, hello, send: (type, body) => socket.write(encodeMessage(type, body)) };
  // The steps of the draft, one at a time.
  hand.link = async () => {
    const theirs = await next();
    assert.equal(theirs.type, TYPES.hello);
    const exchange = startExchange();
    hand.send(TYPES.linkOffer, exchange.offer);
    const answer = await next();
    assert.equal(answer.type, TYPES.linkAnswer);
    hand.sealed = exchange.finish(answer.body, { helloDialler: hello, helloListener: theirs.body });
    hand.say = (type, body) => hand.send(TYPES.sealed, hand.sealed.seal(type, body));
    hand.hear = async () => {
      const message = await next();
      assert.equal(message.type, TYPES.sealed);
      return hand.sealed.open(message.body);
    };
    return hand;
  };
  hand.prove = async () => {
    hand.say(TYPES.identity, proveIdentity(key, hand.sealed));
    const proof = await hand.hear();
    assert.equal(proof.type, TYPES.identity);
    return checkIdentity(proof.body, hand.sealed);
  };
  return hand;
}
const isDropped = hand => until(() => hand.socket.closed || hand.socket.destroyed || hand.socket.readableEnded);

test('a node written by hand from the draft sets up a link and is served like any node', async t => {
  const start = starter(t);
  const node = await start(4304, [], { banLoopback: true });
  mineMany(node.chain, 4);
  const hand = await (await byHand(4304)).link();
  assert.equal(node.peers.count, 0); // not a node to it before it proved a key
  assert.equal(await hand.prove(), node.peers.key.id);
  await until(() => node.peers.count === 1);
  assert.equal([...node.peers.connections][0].node, hand.key.id);
  const about = await hand.hear();
  assert.equal(about.type, TYPES.about);
  hand.say(TYPES.getHeaders, fromHex(node.chain.best[0].id));
  const headers = await hand.hear();
  assert.equal(headers.type, TYPES.headers);
  assert.equal(hex(headers.body.subarray(0, node.chain.best[1].header.length)), hex(node.chain.best[1].header));
  hand.say(TYPES.getBlock, fromHex(node.chain.best[2].id));
  const block = await hand.hear();
  assert.equal(block.type, TYPES.block);
  assert.equal(hex(block.body), hex(node.chain.store.read(node.chain.best[2].place)));
  assert.equal(node.peers.bans.size, 0);
});

test('breaking the order of a protected link gets a node dropped and banned', async t => {
  const start = starter(t);
  const node = await start(4304, [], { banLoopback: true, ban: 300 });
  const dropped = async (words, act) => {
    await until(() => !node.peers.banned('127.0.0.1')); // the ban from the step before is over
    node.lines.length = 0;
    const hand = await act();
    await isDropped(hand);
    await until(said(node, words));
    assert.ok(node.lines.some(line => /Banned a node/.test(line)), `banned for: ${words}`);
    assert.equal(node.peers.count, 0);
  };
  // It says it can, then goes on as if it hadn't.
  await dropped(/didn't go on with the protected link it offered/, async () => {
    const hand = await byHand(4304);
    hand.send(TYPES.tip, fromNumber(0n, 32));
    return hand;
  });
  // A sealed message before there are keys.
  await dropped(/didn't go on with the protected link it offered/, async () => {
    const hand = await byHand(4304);
    hand.send(TYPES.sealed, Buffer.alloc(40));
    return hand;
  });
  // An offer that is too short, and one that is too long.
  await dropped(/wrong size/, async () => {
    const hand = await byHand(4304);
    hand.send(TYPES.linkOffer, Buffer.alloc(OFFER_SIZE - 1));
    return hand;
  });
  await dropped(/too big or had an unknown type/, async () => {
    const hand = await byHand(4304);
    hand.send(TYPES.linkOffer, Buffer.alloc(OFFER_SIZE + 1));
    return hand;
  });
  // The link is up, and it asks for blocks before it proved a key.
  await dropped(/didn't prove its node key first/, async () => {
    const hand = await (await byHand(4304)).link();
    hand.say(TYPES.getHeaders, fromHex(node.chain.best[0].id));
    return hand;
  });
  // A proof made for another link.
  await dropped(/couldn't prove its node key/, async () => {
    const hand = await (await byHand(4304)).link();
    hand.say(TYPES.identity, proveIdentity(hand.key, pair().dialler));
    return hand;
  });
  // A second proof, a sealed message inside a sealed one, and a type nobody knows.
  for (const [type, body] of [[TYPES.identity, Buffer.alloc(IDENTITY_SIZE)], [TYPES.sealed, Buffer.alloc(40)], [TYPES.linkOffer, Buffer.alloc(OFFER_SIZE)], [99, Buffer.alloc(1)]]) {
    await dropped(type === TYPES.identity ? /no place here/ : /too big or had an unknown type/, async () => {
      const hand = await (await byHand(4304)).link();
      await hand.prove();
      hand.say(type, body);
      return hand;
    });
  }
  // A sealed message bigger than anything it could hold.
  await dropped(/too big or had an unknown type/, async () => {
    const hand = await byHand(4304);
    hand.socket.write(Buffer.concat([Buffer.from([TYPES.sealed]), Buffer.from(fromNumber(node.peers.limits[TYPES.sealed] + 1, 4))]));
    return hand;
  });
});

// Anyone on the way between two nodes can change a byte: the connection ends, and the honest node behind it isn't banned (1.2.7).
test('a message changed on the way ends the link without a ban', async t => {
  const node = await starter(t)(4304, [], { banLoopback: true, ban: 60_000 });
  const sealed = Buffer.from([TYPES.sealed]), long = Buffer.from(fromNumber(node.peers.limits[TYPES.sealed] + 1, 4));
  for (const [words, act] of [
    [/changed on the way, or came out of order/, hand => hand.send(TYPES.sealed, Buffer.alloc(80, 7))], // what is inside
    [/unprotected message on a protected link/, hand => hand.send(TYPES.tip, fromNumber(0n, 32))], // its type
    [/too big or had an unknown type/, hand => hand.socket.write(Buffer.concat([Buffer.from([99]), Buffer.from(fromNumber(80, 4))]))], // a type nobody knows
    [/too big or had an unknown type/, hand => hand.socket.write(Buffer.concat([sealed, long]))], // its length
  ]) {
    node.lines.length = 0;
    const hand = await (await byHand(4304)).link();
    await hand.prove();
    act(hand);
    await isDropped(hand);
    await until(said(node, words));
    assert.equal(node.peers.banned('127.0.0.1'), false);
    assert.ok(!node.lines.some(line => /Banned a node/.test(line)), String(words));
  }
});

test('a node with protected links off treats their messages as unknown, as older versions do', async t => {
  const start = starter(t);
  const node = await start(4304, [], { links: 'off', banLoopback: true });
  const hand = await byHand(4304);
  const theirs = await hand.next();
  assert.equal(theirs.body[67], 0x83); // level 3, without protected links
  await until(() => node.peers.count === 1); // a level 2 hello is welcome: it simply gets a plain link
  hand.send(TYPES.linkOffer, startExchange().offer);
  await isDropped(hand);
  assert.ok(node.lines.some(line => /too big or had an unknown type/.test(line)));
  assert.equal(node.peers.limits[TYPES.sealed], undefined);
});

test('a link that never finishes is dropped, and never counts as a node', async t => {
  const start = starter(t);
  const node = await start(4304, [], { patience: 300 });
  const hand = await byHand(4304); // says level 2, then nothing
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(node.peers.count, 0);
  assert.equal(node.peers.connections.size, 1);
  await isDropped(hand);
  assert.equal(node.peers.connections.size, 0);
  // A Peers made without a key gets one of its own.
  const peers = new Peers({ chain: newChain(), queue: { pick: () => [], all: () => [] }, port: 4397 });
  assert.match(peers.key.id, /^[0-9a-f]{64}$/);
});
