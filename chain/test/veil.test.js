import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { startNode } from '../node.js';
import { readProxy, socksConnect } from '../socks.js';
import { freePort, mine, network, person, until } from './helpers.js';

const ana = person('ana');

// A small SOCKS5 proxy for the tests. It writes down what it was asked for, and sends every request to the node
// in `target` (so a made-up node name still ends up at a real node on this computer).
async function fakeProxy({ port: listen = 0, target, answer = 0, extra = Buffer.alloc(0), skipMethod = false } = {}) {
  const asked = [];
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let state = 0;
    let held = Buffer.alloc(0);
    socket.on('data', chunk => {
      if (state === 2) return;
      held = Buffer.concat([held, chunk]);
      if (state === 0 && held.length >= 3) {
        held = held.subarray(3);
        state = 1;
        socket.write(skipMethod ? Buffer.from([4, 0]) : Buffer.from([5, 0]));
      }
      if (state === 1 && held.length >= 4) {
        const kind = held[3];
        const size = kind === 1 ? 4 : kind === 3 ? 1 + held[4] : 16;
        if (held.length < 4 + size + 2) return;
        const host = kind === 1 ? [...held.subarray(4, 8)].join('.') : held.subarray(5, 5 + held[4]).toString();
        const port = held.readUInt16BE(4 + size);
        asked.push({ kind, host, port });
        state = 2;
        if (answer !== 0) return void socket.end(Buffer.from([5, answer, 0, 1, 0, 0, 0, 0, 0, 0]));
        const out = connect(target ?? port, '127.0.0.1');
        out.on('error', () => socket.destroy());
        socket.on('close', () => out.destroy());
        out.once('connect', () => {
          socket.write(Buffer.concat([Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]), extra]));
          socket.pipe(out);
          out.pipe(socket);
        });
      }
    });
  });
  server.listen(listen, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return { port, asked, close: () => { for (const socket of sockets) socket.destroy(); server.close(); } };
}

function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  return async (options = {}) => {
    const port = await freePort();
    const node = await startNode({ network, folder: join(root, String(port)), port, retry: 100, ...options });
    const { close } = node;
    node.close = () => (running.delete(node), close());
    running.add(node);
    return Object.assign(node, { listensOn: port });
  };
}

test('--proxy takes only socks5h://host:port', () => {
  assert.deepEqual(readProxy('socks5h://127.0.0.1:9050'), { host: '127.0.0.1', port: 9050 });
  assert.deepEqual(readProxy('socks5h://tor.local:1'), { host: 'tor.local', port: 1 });
  // socks5:// would let this computer look the names up itself. http and a missing port are not SOCKS5.
  for (const bad of ['socks5://127.0.0.1:9050', 'http://127.0.0.1:9050', '127.0.0.1:9050', 'socks5h://127.0.0.1', 'socks5h://127.0.0.1:0', 'socks5h://127.0.0.1:70000', '', undefined]) {
    assert.throws(() => readProxy(bad), /socks5h:\/\/127\.0\.0\.1:9050/, String(bad));
  }
});

test('socksConnect asks the proxy for the name, and keeps bytes the node sent right away', async t => {
  const target = createServer(socket => socket.on('error', () => {}).end('hello')); // a reset after the test is no error
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  const proxy = await fakeProxy({ target: target.address().port, extra: Buffer.from('early') });
  t.after(() => { proxy.close(); target.close(); });
  const socket = await socksConnect({ host: '127.0.0.1', port: proxy.port }, 'seed.example.org', 4200);
  const chunks = [];
  for await (const chunk of socket) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'earlyhello');
  assert.deepEqual(proxy.asked, [{ kind: 3, host: 'seed.example.org', port: 4200 }]); // a name, never looked up here
  const raw = await socksConnect({ host: '127.0.0.1', port: proxy.port }, '203.0.113.7', 4201).catch(error => error);
  assert.equal(proxy.asked[1].kind, 1);
  assert.deepEqual(proxy.asked[1], { kind: 1, host: '203.0.113.7', port: 4201 });
  raw.destroy?.();
});

test('socksConnect says in words what went wrong', async t => {
  const refused = await fakeProxy({ answer: 5 });
  const notSocks = await fakeProxy({ skipMethod: true });
  t.after(() => { refused.close(); notSocks.close(); });
  await assert.rejects(socksConnect({ host: '127.0.0.1', port: refused.port }, 'x.example.org', 1), /could not reach x\.example\.org:1: the node refused/);
  await assert.rejects(socksConnect({ host: '127.0.0.1', port: notSocks.port }, 'x.example.org', 1), /not a SOCKS5 proxy/);
  const closed = await freePort();
  await assert.rejects(socksConnect({ host: '127.0.0.1', port: closed }, 'x.example.org', 1), error => error.code === 'ECONNREFUSED');
  const silent = createServer(socket => socket.on('error', () => {})); // says nothing; a reset is no error
  silent.listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => silent.close());
  await assert.rejects(socksConnect({ host: '127.0.0.1', port: silent.address().port }, 'x.example.org', 1, { timeout: 200 }), /did not answer/);
});

test('a node with --proxy syncs through it, and the proxy was asked for the name', async t => {
  const start = await starter(t);
  const a = await start();
  mine(a.chain, { miner: ana.address });
  const proxy = await fakeProxy({ target: a.listensOn });
  t.after(() => proxy.close());
  const b = await start({ peers: [`a.node.test:${a.listensOn}`], proxy: { host: '127.0.0.1', port: proxy.port } });
  await until(() => b.chain.tip.id === a.chain.tip.id);
  assert.equal(b.chain.tip.height, 1);
  assert.deepEqual(proxy.asked.map(({ kind, host, port }) => [kind, host, port]), [[3, 'a.node.test', a.listensOn]]);
  // A block mined later also arrives through the same connection.
  mine(a.chain, { miner: ana.address });
  await until(() => b.chain.tip.id === a.chain.tip.id);
  assert.equal(proxy.asked.length, 1);
});

test('nodes on this computer are not sent through the proxy', async t => {
  const start = await starter(t);
  const a = await start();
  mine(a.chain, { miner: ana.address });
  const proxy = await fakeProxy({ target: a.listensOn });
  t.after(() => proxy.close());
  const b = await start({ peers: [a.listensOn], proxy: { host: '127.0.0.1', port: proxy.port } });
  await until(() => b.chain.tip.id === a.chain.tip.id);
  assert.equal(proxy.asked.length, 0);
});

test('with the proxy down the node says so once, keeps trying, and connects when the proxy is back', async t => {
  const start = await starter(t);
  const a = await start();
  mine(a.chain, { miner: ana.address });
  const lines = [];
  const proxyPort = await freePort();
  const b = await start({ peers: [`a.node.test:${a.listensOn}`], proxy: { host: '127.0.0.1', port: proxyPort }, log: line => lines.push(line) });
  await until(() => lines.some(line => line.startsWith('Proxy:')), 5);
  await new Promise(resolve => setTimeout(resolve, 500)); // several tries go by
  assert.equal(lines.filter(line => line.startsWith('Proxy:')).length, 1, lines.join('\n'));
  assert.equal(b.chain.tip.height, 0);
  // The proxy starts on the port the node already uses.
  const proxy = await fakeProxy({ port: proxyPort, target: a.listensOn });
  t.after(() => proxy.close());
  await until(() => b.chain.tip.id === a.chain.tip.id, 8);
});

test('--proxy and a node that accepts others cannot be combined', async t => {
  const start = await starter(t);
  await assert.rejects(start({ open: true, proxy: { host: '127.0.0.1', port: 9050 } }), /--public and --proxy do not go together/);
});

// A node in Veil mode never falls back to a direct connection. Here the other node
// is on this computer's own network address (not 127.x or localhost, which skip the proxy on purpose), so a direct dial
// would reach it at once. The proxy is down: the node must stay without that node, however long it tries.
test('with the proxy down, a node in Veil mode never dials directly, even a node it could reach', async t => {
  const own = Object.values(networkInterfaces()).flat().find(face => face && face.family === 'IPv4' && !face.internal)?.address;
  if (!own) return t.skip('this computer has no network address besides 127.0.0.1');
  const start = await starter(t);
  const a = await start({ open: true }); // listens on every address of this computer
  mine(a.chain, { miner: ana.address });
  const lines = [];
  const b = await start({ peers: [`${own}:${a.listensOn}`], proxy: { host: '127.0.0.1', port: await freePort() }, log: line => lines.push(line) });
  await until(() => lines.some(line => line.startsWith('Proxy:')), 5);
  await new Promise(resolve => setTimeout(resolve, 1500)); // many tries, 100 ms apart
  assert.equal(a.peers.connections.size, 0, 'no connection reached the other node');
  assert.equal(b.peers.count, 0);
  assert.equal(b.chain.tip.height, 0);
});

// --- 1.2.2: Veil mode's default seeds are the network's onion seeds -------------------------------------------------------
import { spawn } from 'node:child_process';
import { NETWORKS, TESTNET_ONION_SEEDS } from '../rules.js';

test('(1.2.2) with --proxy and no --peer, nostra dials the onion seeds through the proxy, and only them', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  // A testnet "seed" on this computer: the proxy hands every request to it, so the onion name ends at a real node.
  let seedPort, seed; // a free port can be taken by another test before the seed listens: then another one
  for (let tries = 0; !seed; tries++) {
    seedPort = await freePort();
    try { seed = await startNode({ network: NETWORKS.testnet, folder: join(root, `seed${tries}`), port: seedPort, open: true, log: () => {} }); } catch (error) { if (error.code !== 'EADDRINUSE' || tries >= 4) throw error; }
  }
  const proxy = await fakeProxy({ target: seedPort });
  const port = await freePort(), api = await freePort();
  const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'start.js'), '--network', 'testnet', '--proxy', `socks5h://127.0.0.1:${proxy.port}`,
    '--port', String(port), '--api', String(api), '--plain', '--folder', join(root, 'veil')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: root } });
  let said = '';
  child.stdout.on('data', chunk => { said += chunk; });
  t.after(async () => { child.kill('SIGINT'); await once(child, 'exit'); proxy.close(); await seed.close(); rmSync(root, { recursive: true, force: true }); });
  await until(() => seed.peers.count >= 1, 30);
  const [onion, onionPort] = TESTNET_ONION_SEEDS[0].split(':');
  assert.ok(proxy.asked.length >= 1);
  assert.deepEqual([...new Set(proxy.asked.map(({ kind, host, port: p }) => `${kind} ${host}:${p}`))], [`3 ${onion}:${onionPort}`], 'only the onion seed, asked for by name');
  assert.match(said, /Veil mode on/);
});
