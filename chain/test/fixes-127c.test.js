// 1.2.7, the third round: what the reports of 24 December found. Ports are free ones the system picks.
import './home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { powHash } from '../block.js';
import { propose } from '../checkpoint.js';
import { check } from '../check.js';
import { Faucet } from '../faucet.js';
import { fromNumber } from '../bytes.js';
import { Miner } from '../miner.js';
import { tryWorth, worthWords } from '../odds.js';
import { Peers } from '../peers.js';
import { Queue } from '../queue.js';
import { COIN } from '../rules.js';
import { freePort, mine, network, newChain, person } from './helpers.js';

const [ana, tap] = ['ana', 'tap'].map(person), CHAIN = join(import.meta.dirname, '..');
const temp = t => { const folder = mkdtempSync(join(import.meta.dirname, '.tmp-')); t.after(() => rmSync(folder, { recursive: true, force: true })); return folder; };
const run = (program, words, env = {}) => new Promise(done => execFile(process.execPath, [join(CHAIN, program), ...words],
  { env: { ...process.env, NOSTRA_WALLETS: '', NOSTRA_API: '', NOSTRA_ALARM_URL: '', NO_COLOR: '1', NOSTRA_PASSWORD: 'only for this test 123', NOSTRA_LAUNCHER: '1', ...env }, timeout: 60_000 },
  (error, out, err) => done({ code: error ? error.code : 0, out, err })));
const serve = async (t, handle) => {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    const answer = handle(request.url, body);
    response.writeHead(typeof answer === 'number' ? answer : answer === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? {}));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
};

// --- The miner ----------------------------------------------------------------------------------------------------------

test('(1.2.7) a block found while the work was refreshed on the same tip still counts, one for an older tip doesn\'t', async t => {
  const chain = newChain(), logs = [];
  const miner = new Miner({ chain, queue: new Queue(chain), address: ana.address, threads: 0, log: line => logs.push(line) });
  t.after(() => miner.close());
  const jobs = [];
  miner.workers.push({ postMessage: message => jobs.push(message), terminate() {} });
  const solve = ({ job, header, target }) => {
    const block = Uint8Array.from(header);
    for (let nonce = 0n; ; nonce++) { block.set(fromNumber(nonce, 8), block.length - 8); if (powHash(block) <= target) return { job, header: block }; }
  };
  miner.update();
  const found = solve(jobs.at(-1));
  miner.update(); miner.update(); // the refresh every 10 seconds, and a peer that came
  miner.found(found);
  assert.equal(chain.tip.height, 1, 'it was thrown away before');
  assert.equal(miner.mined.has(chain.tip.id), true);
  // The chain has moved on: work from before is too late, and says nothing.
  miner.update();
  const late = solve(jobs.at(-1));
  mine(chain); miner.update();
  assert.equal(chain.tip.height, 2);
  const before = chain.entries.size;
  miner.found(late);
  assert.equal(chain.entries.size, before);
  // Only the last jobs are kept.
  for (let i = 0; i < 50; i++) miner.update();
  assert.ok(miner.bodies.jobs.size <= 20);
  assert.deepEqual(logs, ['Mined block 1.']);
});

test('(1.2.7) a try just short of a block is never called one', () => {
  const target = 10n ** 60n;
  assert.equal(tryWorth(target, target + target / 2500n), 99.9);
  assert.equal(worthWords(tryWorth(target, target + 1n)), '99.9%');
  assert.equal(worthWords(tryWorth(target, target)), 'a block');
  assert.equal(tryWorth(target, target * 2n), 50);
});

// --- The node -----------------------------------------------------------------------------------------------------------

test('(1.2.7) what a node from the address book only claims doesn\'t make this one "not synced", what it proves does', () => {
  const known = connections => Object.getOwnPropertyDescriptor(Peers.prototype, 'knownWork').get.call({ connections });
  const claim = 10n ** 30n;
  assert.equal(known([{ ready: true, dialled: 'a:1', once: true, work: claim }]), 0n);
  assert.equal(known([{ ready: true, dialled: 'a:1', once: true, work: claim, sync: { last: { work: 7n } } }]), 7n);
  assert.equal(known([{ ready: true, dialled: 'seed:1', work: claim }]), claim);
  assert.equal(known([{ ready: true, once: true, dialled: 'a:1', reserved: true, work: claim }]), claim);
  assert.equal(known([{ ready: true, work: claim }]), 0n);
});

test('(1.2.7) the faucet signs nothing while its node is behind, and the turn is not used up', async () => {
  const chain = newChain();
  let behind = true, signed = 0;
  const faucet = new Faucet({ chain, queue: new Queue(chain), submit: () => ({ id: 'x' }), keys: tap.keys, behind: () => behind });
  faucet.send = async () => { signed++; return { id: 'x' }; };
  await assert.rejects(faucet.give(ana.address, 'visitor'), /still catching up/);
  assert.equal(signed, 0);
  behind = false;
  assert.equal((await faucet.give(ana.address, 'visitor')).id, 'x');
  await assert.rejects(faucet.give(ana.address, 'visitor'), /already had/);
});

// --- The wallet ---------------------------------------------------------------------------------------------------------

const incoming = (to, amount) => ({ id: 'ab'.repeat(32), from: `0x${'11'.repeat(32)}`, to, amount: String(amount), fee: '1', nonce: '0' });
async function wallets(t, { waiting }) {
  const folder = temp(t), env = { NOSTRA_WALLET: join(folder, 'wallet.json') };
  const wallet = (...words) => run('wallet.js', words, env);
  assert.equal((await wallet('new')).code, 0);
  const { address } = JSON.parse(readFileSync(env.NOSTRA_WALLET, 'utf8'));
  const node = { waiting, spendable: '900000000' };
  const port = await serve(t, url => {
    if (url === '/api/status') return { network: network.name, height: 100, synced: true, peers: 2 };
    if (url.startsWith('/api/accounts/')) return { address, balance: '900000000', spendable: node.spendable, nonce: '0', nextNonce: '0', keysStored: false, generation: 0, count: 0, payments: [] };
    if (url.startsWith('/api/payments?')) return typeof node.waiting === 'function' ? node.waiting(address) : node.waiting;
    return undefined;
  });
  const on = ['--network', 'instant', '--api', String(port)];
  return { folder, env, wallet, node, address, ask: async word => { const r = await wallet(word, '--json', ...on); return { ...r, json: r.code ? null : JSON.parse(r.out) }; }, see: word => wallet(word, ...on) };
}

test('(1.2.7) "coming in" is never 0 when the node didn\'t say, or when its list is full', async t => {
  const w = await wallets(t, { waiting: 500 });
  let { json } = await w.ask('balance');
  assert.equal(json.pendingIn, null); assert.equal(json.pendingInComplete, false);
  assert.match((await w.see('balance')).out, /Coming in.*not known/);
  w.node.waiting = { waiting: Array.from({ length: 100 }, () => incoming(tap.address, COIN)) };
  ({ json } = await w.ask('balance'));
  assert.equal(json.pendingInComplete, false);
  assert.match((await w.see('balance')).out, /Coming in.*maybe more/);
  assert.match((await w.see('overview')).out, /Coming in: maybe more/);
  // The usual answer looks as before.
  w.node.waiting = address => ({ waiting: [incoming(address, COIN)] });
  ({ json } = await w.ask('balance'));
  assert.equal(Number(json.pendingIn), 1); assert.equal('pendingInComplete' in json, false);
  assert.doesNotMatch((await w.see('balance')).out, /maybe more|not known/);
  // A node that says more can be spent than there is.
  w.node.spendable = '900000001';
  assert.match((await w.ask('balance')).err, /isn’t right \(spendable\)/);
});

test('(1.2.7) the overview says which wallet file can\'t be read, and that the total is without it', async t => {
  const w = await wallets(t, { waiting: { waiting: [] } });
  assert.equal((await w.ask('overview')).json.unreadable, undefined);
  mkdirSync(join(w.folder, 'wallets'), { recursive: true });
  writeFileSync(join(w.folder, 'wallets', 'savings.json'), '{"type":"nostra-wa');
  const { json } = await w.ask('overview');
  assert.deepEqual(json.unreadable.map(x => x.name), ['savings']); assert.equal(json.wallets.length, 1);
  const { out } = await w.see('overview');
  assert.match(out, /savings.*can’t be read/); assert.match(out, /The total is without savings/);
  writeFileSync(w.env.NOSTRA_WALLET, 'broken');
  const none = await w.see('overview');
  assert.equal(none.code, 1); assert.match(none.err, /No wallet file here can be read/);
});

// --- The tools ----------------------------------------------------------------------------------------------------------

test('(1.2.7) nostra watch --frame ends with 1 when no node answers', async t => {
  const none = await run('watch.js', ['--frame', '80', '--api', String(await freePort())]);
  assert.equal(none.code, 1); assert.match(none.out, /./);
});

const good = { network: network.name, genesis: 'g', height: 500, synced: true, peers: 3 };
test('(1.2.7) an alarm that can\'t compare its two nodes is an alarm', async () => {
  const get = async url => { if (url.endsWith('/status')) return good; if (url === 'node/blocks/490') return { id: 'a' }; throw new Error('404'); };
  const { problems, details } = await check({ url: 'node', compare: 'other', now: 1_800_000_000, get });
  assert.ok(problems.some(line => /couldn't be compared.*block 490/.test(line)));
  assert.equal(details.find(one => /compared/.test(one.text)).event, false);
  // A status without a height can't be compared either, and one question that fails once is asked again.
  const odd = async url => (url === 'other/status' ? { ...good, height: undefined } : url.endsWith('/status') ? good : { id: 'a' });
  assert.ok((await check({ url: 'node', compare: 'other', now: 1_800_000_000, get: odd })).problems.some(line => /gave no block height/.test(line)));
  let failed = false;
  const once = async url => { if (url.endsWith('/status')) return good; if (url === 'other/blocks/490' && !failed) { failed = true; throw new Error('timeout'); } if (url.includes('/blocks/')) return { id: 'a' }; throw new Error('404'); };
  assert.ok(!(await check({ url: 'node', compare: 'other', now: 1_800_000_000, get: once })).problems.some(line => /compared/.test(line)));
});

test('(1.2.7) a test push is only sent when the alarm\'s other options are right', async t => {
  let pushed = 0;
  const port = await serve(t, () => { pushed++; return {}; }), env = { NOSTRA_ALARM_URL: `http://127.0.0.1:${port}/topic` };
  for (const wrong of [['--late', 'soon'], ['--network', 'nowhere'], ['--url', 'example.org'], ['--again', '-1']]) {
    assert.equal((await run('check.js', ['--push-test', ...(wrong[1].startsWith('-') ? [`${wrong[0]}=${wrong[1]}`] : wrong)], env)).code, 2, wrong.join(' '));
  }
  assert.equal(pushed, 0);
  assert.equal((await run('check.js', ['--push-test', '--late', '30'], env)).code, 0);
  assert.equal(pushed, 1);
});

test('(1.2.7) a chain change that reached the phone is not pushed again because the push after it failed', async t => {
  const folder = temp(t), state = join(folder, 'state.json'), now = Math.floor(Date.now() / 1000), titles = [];
  writeFileSync(state, JSON.stringify({ seen: now - 100, at: now - 100, alarm: null }));
  const node = await serve(t, url => (url === '/api/status' ? { ...good, peers: 0 } : url === '/api/reorgs' ? { now, since: now - 9000, tip: { height: 500, time: now }, tipSince: now, limit: 30, reorgs: [{ time: now - 10, from: 498, depth: 3 }], refused: [] } : undefined));
  let answers = [200, 500, 200];
  const phone = await serve(t, (url, body) => { titles.push(body); return answers.shift() === 500 ? 500 : {}; });
  const once = () => run('check.js', ['--url', `http://127.0.0.1:${node}/api`, '--state', state], { NOSTRA_ALARM_URL: `http://127.0.0.1:${phone}/topic` });
  assert.match((await once()).out, /push to the phone failed/);
  await once();
  assert.equal(titles.filter(body => /The chain changed/.test(body)).length, 1);
  assert.equal(titles.filter(body => /other nodes/.test(body)).length, 2, 'the one that failed is tried again');
});

test('(1.2.7) a checkpoint is never made from an answer that is not a block id', async () => {
  const get = async url => (url.endsWith('/status') ? { ...good } : { id: '\u001b[2Jnot an id', work: '1' });
  await assert.rejects(propose({ url: 'a', second: 'b', get }), /didn't give a block id/);
});
