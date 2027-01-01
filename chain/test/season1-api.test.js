// 1.2.3, the API: a website made to point at 127.0.0.1 (DNS rebinding) could read the
// local API, because the node didn't look at the Host header. And /api/charts?span=week answered the day.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { hostAllowed } from '../api.js';
import { startNode } from '../node.js';
import { Stats } from '../stats.js';
import { freePort, mineMany, network } from './helpers.js';

async function api(t, options) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network, folder, port: await freePort(), api: port, ...options });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  // node:http, since fetch doesn't let a program choose the Host header.
  const get = (path, host) => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: `/api${path}`, headers: host === undefined ? {} : { host } }, response => {
      let body = '';
      response.on('data', part => { body += part; }).on('end', () => resolve({ code: response.statusCode, body: JSON.parse(body) }));
    }).on('error', reject).end();
  });
  return { node, get, port };
}

test('(1.2.3) only this computer\'s names reach the API, and the --site\'s; behind a web server (--trust-proxy) any', async t => {
  assert.equal(hostAllowed('localhost:4201'), true);
  assert.equal(hostAllowed('127.0.0.1:4201'), true);
  assert.equal(hostAllowed('[::1]:4201'), true);
  assert.equal(hostAllowed('wallet.localhost'), true);
  assert.equal(hostAllowed(undefined), true, 'old programs send none');
  assert.equal(hostAllowed('evil.example:4201'), false);
  assert.equal(hostAllowed('localhost.evil.example'), false);
  assert.equal(hostAllowed('127.0.0.1.evil.example'), false);
  assert.equal(hostAllowed('wallet.nostra.sh', 'https://wallet.nostra.sh'), true);
  assert.equal(hostAllowed('nostra.sh', 'https://wallet.nostra.sh'), false);

  const { get, port } = await api(t);
  assert.equal((await get('/status', `127.0.0.1:${port}`)).code, 200);
  assert.equal((await get('/status', `localhost:${port}`)).code, 200);
  const rebound = await get('/status', `evil.example:${port}`);
  assert.equal(rebound.code, 421);
  assert.match(rebound.body.error, /answers only to localhost/);
  assert.equal(rebound.body.key, undefined, 'nothing about the node');
  assert.equal((await get(`/accounts/0x${'00'.repeat(20)}`, 'evil.example')).code, 421);

  const proxied = await api(t, { trustProxy: true });
  assert.equal((await proxied.get('/status', 'explorer.example')).code, 200, 'a web server in front passes the visitor\'s Host');
});

test('(1.2.3) /api/charts takes the span after the path or as ?span=', async t => {
  // Which span the charts are made for (on a fresh test chain day and week can look the same).
  const asked = [];
  const real = Stats.prototype.charts;
  Stats.prototype.charts = function (span) { asked.push(span); return real.call(this, span); };
  t.after(() => { Stats.prototype.charts = real; });
  const { node, get } = await api(t);
  mineMany(node.chain, 3);
  const local = `127.0.0.1`;
  const day = await get('/charts', local), week = await get('/charts?span=week', local), all = await get('/charts?span=all', local);
  assert.equal(day.code, 200);
  assert.deepEqual(week.body, (await get('/charts/week', local)).body, '?span=week is /charts/week');
  assert.deepEqual(all.body, (await get('/charts/all', local)).body);
  assert.deepEqual(asked, ['day', 'week', 'all', 'week', 'all'], 'and not the day');
  assert.equal((await get('/charts?span=year', local)).code, 400);
});

test('(1.2.5) addresses: nothing may follow a name that takes nothing, HEAD is answered, and a big number is a big number', async t => {
  const { node, get, port } = await api(t);
  mineMany(node.chain, 3);
  const local = '127.0.0.1';
  for (const name of ['status', 'network', 'supply', 'stats', 'reorgs', 'search', 'miners', 'work']) assert.equal((await get(`/${name}/height`, local)).code, 404, name);
  for (const path of ['/status', '/status/', '/blocks/1', '/charts/week']) assert.equal((await get(path, local)).code, 200, path);
  const all = (await get('/blocks', local)).body;
  for (const big of ['9999999999', '99999999999', '9'.repeat(400)]) {
    assert.deepEqual((await get(`/blocks?before=${big}`, local)).body, all, 'as every number above the newest block');
    assert.equal((await get(`/accounts?page=${big}`, local)).code, 200);
    assert.equal((await get(`/payments?limit=${big}`, local)).code, 200);
  }
  for (const wrong of ['0', '000', '-1', '1.5', 'abc', '']) assert.equal((await get(`/blocks?before=${wrong}`, local)).code, 400, wrong);
  const head = await fetch(`http://127.0.0.1:${port}/api/status`, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/nothing`, { method: 'HEAD' })).status, 404);
});

test('(1.2.4) the signature routes share one budget across all visitors, charged only right before a signature check', async t => {
  const { node, port } = await api(t, { trustProxy: true }); // each X-Forwarded-For is another visitor
  const { pay, person } = await import('./helpers.js');
  const { REWARD_WAIT } = await import('../rules.js');
  const ana = person('budget-ana'), ben = person('ben');
  mineMany(node.chain, 3, { miner: ana.address });
  mineMany(node.chain, REWARD_WAIT);
  const post = (body, who) => fetch(`http://127.0.0.1:${port}/api/payments`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': who }, body }).then(r => r.status);
  // Junk, and payments the free checks refuse (no coins), are never charged, however many and from whomever.
  const batches = async (count, make) => { const out = []; for (let at = 0; at < count; at += 20) out.push(...await Promise.all(Array.from({ length: Math.min(20, count - at) }, (_, i) => make(at + i)))); return out; };
  const broken = n => { const bytes = Buffer.from(pay(ana, ben, { nonce: 0n, amount: 1000n + BigInt(n) })); bytes[bytes.length - 1] ^= 1; return JSON.stringify({ payment: bytes.toString('hex') }); };
  const empty = person('budget-empty'); // all bodies are signed first: signing is slow, and the sends must be quick
  const junkBodies = Array.from({ length: 60 }, (_, n) => (n % 2 ? '{"payment":""}' : JSON.stringify({ payment: Buffer.from(pay(empty, ben, { nonce: 0n, amount: 1n + BigInt(n) })).toString('hex') })));
  const brokenBodies = Array.from({ length: 43 }, (_, n) => broken(n));
  const junk = await batches(60, n => post(junkBodies[n], `198.51.100.${n}`));
  assert.equal(junk.includes(503), false, junk.join(' '));
  // Payments that pass every free check and reach the signature check (each with a broken signature).
  const forty = await batches(40, n => post(brokenBodies[n], `203.0.113.${n}`));
  assert.equal(forty.includes(503), false, 'the second\'s budget');
  assert.equal(await post(brokenBodies[40], '192.0.2.1'), 400, 'past it, a visitor still has its own one every 10 s');
  assert.equal(await post(brokenBodies[41], '192.0.2.1'), 503, 'but not two');
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(await post(brokenBodies[42], '192.0.2.2'), 400, 'a second later: room again');
});

// Every route that checks signatures or hashes is charged, the held path
// too; 40 a second for signatures, 10 for work, then each visitor's own one every 10 s, then 503.
async function budgetRun(t, { network: net, bodies, path, extra }) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network: net ?? network, folder, port: await freePort(), api: port, trustProxy: true });
  t.after(async () => { await node.close(); rmSync(folder, { recursive: true, force: true }); });
  await extra?.(node);
  const made = await bodies(node, port);
  const post = (body, who) => fetch(`http://127.0.0.1:${port}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': who }, body }).then(r => r.status);
  const limit = made.length - 2;
  const codes = [];
  for (let at = 0; at < limit; at += 20) codes.push(...await Promise.all(made.slice(at, Math.min(limit, at + 20)).map((body, i) => post(body, `203.0.113.${at + i}`))));
  return { codes, own: await post(made[limit], '192.0.2.1'), over: await post(made[limit + 1], '192.0.2.1') };
}
const flip = (bytes, at) => { const b = Buffer.from(bytes); b[b.length - 1 - at] ^= 1; return b.toString('hex'); };

test('(1.2.4) a held payment (counter one ahead) is charged too', async t => {
  const { pay, person } = await import('./helpers.js');
  const { REWARD_WAIT } = await import('../rules.js');
  const ana = person('held-ana'), ben = person('ben');
  const r = await budgetRun(t, { path: 'payments',
    extra: node => { mineMany(node.chain, 3, { miner: ana.address }); mineMany(node.chain, REWARD_WAIT); },
    bodies: () => { const base = pay(ana, ben, { nonce: 1n }); return Array.from({ length: 42 }, (_, n) => JSON.stringify({ payment: flip(base, n) })); } });
  assert.equal(r.codes.includes(503), false, r.codes.join(' '));
  assert.equal(r.own, 400, 'past the budget a visitor has its own one');
  assert.equal(r.over, 503);
});

test('(1.2.4) key changes are charged', async t => {
  const { changeKeys, person } = await import('./helpers.js');
  const { REWARD_WAIT } = await import('../rules.js');
  const ana = person('keys-ana');
  const r = await budgetRun(t, { path: 'keys',
    extra: node => { mineMany(node.chain, 3, { miner: ana.address }); mineMany(node.chain, REWARD_WAIT); },
    bodies: () => { const base = changeKeys(ana, person('keys-ana-next'), { nonce: 0n, short: false }); return Array.from({ length: 42 }, (_, n) => JSON.stringify({ change: flip(base, n) })); } });
  assert.equal(r.codes.includes(503), false, r.codes.join(' '));
  assert.equal(r.own, 400);
  assert.equal(r.over, 503);
});

test('(1.2.4) bridge items are charged', async t => {
  const { release, entry, testBridge, testNetwork, stopSigning } = await import('./bridge-kit.js');
  t.after(stopSigning);
  const net = testNetwork(testBridge({ from: 3, wait: 3 }));
  // An amount inside the limits: one outside is refused by the free checks and costs no budget (1.2.7).
  const base = await release(net, 0, [entry('alice', 1000n * 10n ** 8n)]);
  // Damaged in the first signer's signature: refused at the first check, which keeps this quick.
  const r = await budgetRun(t, { network: net, path: 'bridge',
    extra: node => mineMany(node.chain, 3),
    bodies: () => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); // the budget's second stands still, however busy this computer is
      return Array.from({ length: 42 }, (_, n) => JSON.stringify({ item: flip(base, base.length - 201 - n) }));
    } });
  assert.equal(r.codes.includes(503), false, r.codes.join(' '));
  assert.equal(r.own, 400);
  assert.equal(r.over, 503);
});

test('(1.2.4) mined work is charged right before its hash, after the free checks', async () => {
  const { Work } = await import('../work.js');
  const { Queue } = await import('../queue.js');
  const { newChain, person } = await import('./helpers.js');
  const chain = newChain();
  mineMany(chain, 2);
  const work = new Work({ chain, queue: new Queue(chain), paused: () => false });
  const { header } = work.give(person('budget-miner').address);
  let charged = 0;
  const beforeHash = () => { charged++; };
  const old = Uint8Array.from(header); old[10] ^= 1; // another `previous`: refused before any hash
  assert.throws(() => work.take(old, { beforeHash }), /mined this block first|too old/);
  assert.equal(charged, 0, 'not charged');
  assert.throws(() => work.take(header, { beforeHash: () => { throw new Error('busy'); } }), /busy/, 'the budget\'s answer stops it before the hash');
  assert.equal(chain.tip.height, 2, 'nothing was added');
  try { work.take(header, { beforeHash }); } catch {} // last: on this easy network it may well be a block
  assert.equal(charged, 1, 'a header for the tip: charged once, before the hash');
});
