import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { toHex } from '../bytes.js';
import { startNode } from '../node.js';
import { COIN, REWARD, REWARD_WAIT } from '../rules.js';
import { changeKeys, mine, mineMany, network, pay, payShort, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
let port = 4313; // each test gets its own, so fetch never reuses a closed connection

async function setUp(t) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4304, api: ++port });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  nodes.set(node.chain, node);
  return { folder, node };
}
const nodes = new Map();
const node = chain => nodes.get(chain);
async function get(path, options) {
  const response = await fetch(`http://127.0.0.1:${port}/api${path}`, options);
  return { code: response.status, headers: response.headers, ...await response.json().then(body => ({ body })) };
}
const post = body => get('/payments', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

test('the API answers everything the explorer and wallet app need', async t => {
  const { node: { chain } } = await setUp(t);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const status = (await get('/status')).body;
  assert.ok(Number.isInteger(status.uptime) && status.uptime >= 0);
  delete status.uptime;
  const work = String(chain.tip.work);
  assert.deepEqual(status, {
    sync: { work, best: work, height: 21, exact: true, pace: 0 }, // with no peers, the best known is this node's own chain (1.2.2: and its own height)
    network: network.name, genesis: network.genesis, height: 21, tip: chain.tip.id, mostKeyChanges: 0, difficulty: '1', peers: 0, peerVersions: {}, links: { mode: 'prefer', protected: 0, plain: 0 }, known: 0, nodeKey: node(chain).peers.key.id, synced: false, catchingUp: true, miningPaused: false, loading: false, mining: null, waiting: 0, refusedTries: 0, relayed: { in: 0, out: 0 }, public: false, veil: false, minFee: '132100', feePerKB: '10000', tagged: { last: 21, count: 0 },
    features: { keyChange: true, keysOnce: true },
  });

  // The leaderboard: blocks by address between two times. The helpers' miner found the 20 blocks after Ana's.
  const now = Math.floor(Date.now() / 1000);
  const board = (await get(`/miners?from=${now - 3600}&to=${now + 3600}`)).body;
  assert.deepEqual([board.from, board.to, board.blocks, board.total], [now - 3600, now + 3600, 21, 2]);
  assert.deepEqual(board.miners.map(row => [row.address, row.blocks, row.earned]), [[person('miner').address, 20, String(20n * REWARD)], [ana.address, 1, String(REWARD)]]);
  assert.deepEqual(Object.keys(board.miners[0]), ['address', 'blocks', 'earned', 'first', 'last']);
  assert.equal((await get(`/miners?from=${now - 3600}&to=${now + 3600}&limit=1`)).body.miners.length, 1);
  assert.equal((await get(`/miners?from=${now - 9000}&to=${now - 3600}`)).body.blocks, 0);

  const payment = pay(ana, ben, { amount: 2n * COIN });
  const { code, body: { id } } = await post({ payment: toHex(payment) });
  assert.equal(code, 200);
  const expected = { id, kind: 'payment', from: ana.address, to: ben.address, amount: '200000000', fee: '200000', nonce: '0' };
  assert.deepEqual((await get(`/payments/${id}`)).body, { ...expected, height: null, time: null, confirmations: 0 });
  expected.generation = 0; // once it's in a block: the key generation that signed it
  assert.equal((await get('/status')).body.waiting, 1);
  assert.equal((await get(`/accounts/${ana.address}`)).body.nextNonce, '1');

  mine(chain, { payments: [payment], miner: ben.address });
  mine(chain);
  assert.deepEqual((await get(`/payments/${id}`)).body, { ...expected, height: 22, time: chain.best[22].time, confirmations: 2 });
  const { balances, mined, ...account } = (await get(`/accounts/${ben.address}`)).body;
  assert.equal(balances.at(-1).balance, account.balance);
  assert.deepEqual([mined.count, mined.blocks[0].height], [1, 22]);
  assert.deepEqual(account, {
    address: ben.address, balance: String(2n * COIN + REWARD + 200_000n), spendable: String(2n * COIN), nonce: '0', nextNonce: '0',
    keysStored: false, generation: 0, keyChangeWaiting: false, refusedTries: 0, lastSent: null, count: 1, sent: '0', payments: [{ ...expected, height: 22, time: chain.best[22].time, confirmations: 2 }],
  });
  assert.deepEqual((await get(`/accounts/${ana.address}`)).body.lastSent, { ...expected, height: 22, time: chain.best[22].time, confirmations: 2 }, 'the newest payment Ana sent');
  assert.equal((await get(`/accounts/${ana.address}`)).body.sent, expected.amount, 'what Ana sent: the amount, without the fee');

  const blocks = (await get('/blocks?before=23&limit=2')).body;
  assert.deepEqual(blocks.map(block => block.height), [22, 21]);
  assert.deepEqual(blocks[0], {
    height: 22, id: chain.best[22].id, time: chain.best[22].time, miner: ben.address, payments: 1, size: 117 + 13210, difficulty: blocks[0].difficulty,
    reward: String(REWARD + 200_000n), took: blocks[0].took,
  });
  assert.equal((await get('/blocks')).body.length, 20);
  for (const key of ['22', chain.best[22].id]) assert.equal((await get(`/blocks/${key}`)).body.payments[0].id, id);
});

test('wrong requests get a plain error, and the node carries on', async t => {
  await setUp(t);
  assert.deepEqual(await post({ payment: toHex(pay(ana, ben)) }).then(({ code, body }) => [code, body]),
    [400, { error: "This account doesn't have enough coins it can spend." }]);
  for (const body of ['', '{', 'null', '[]', '{"payment":5}', '{"payment":"zz"}', { payment: 'AB' }, { payment: '' }]) {
    const answer = await post(body);
    assert.equal(answer.code, 400, JSON.stringify(body));
    assert.ok(answer.body.error);
  }
  for (const path of ['/blocks/0', '/blocks/99', '/blocks/constructor', '/payments/00', '/nothing', '/', '/%']) assert.equal((await get(path)).code, 404, path);
  for (const path of ['/accounts/0xwrong', '/accounts/%ff', '/blocks?limit=0', '/blocks?limit=1e9', '/blocks?before=-1', '/blocks?before=x']) {
    assert.equal((await get(path)).code, 400, path);
  }
  for (const path of ['/miners', '/miners?from=1', '/miners?from=5&to=5', '/miners?from=9&to=1', '/miners?from=x&to=9', '/miners?from=-5&to=9', '/miners?from=1.5&to=9', `/miners?from=1&to=${36 * 86400}`, '/miners?from=1&to=99999999999']) {
    const answer = await get(path);
    assert.equal(answer.code, 400, path);
    assert.match(answer.body.error, /from and to/);
  }
  assert.equal((await get('/status', { method: 'DELETE' })).code, 404);
  const huge = await post('x'.repeat(5_000_000)).catch(() => ({ code: 413 }));
  assert.equal(huge.code, 413);
  assert.equal((await get('/status')).code, 200);
});

test('only pages on this computer may read the API', async t => {
  await setUp(t);
  const allowed = async origin => (await get('/status', { headers: { origin } })).headers.get('access-control-allow-origin');
  assert.equal(await allowed('http://localhost:4181'), 'http://localhost:4181');
  assert.equal(await allowed('https://example.com'), null);
  assert.equal(await allowed('http://localhost.example.com'), null);
});

test('key changes have their own route, and short payments come with the keys that signed them', async t => {
  const { node: { chain } } = await setUp(t);
  const next = person('ana, second keys');
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const sendKeys = body => get('/keys', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await sendKeys({ change: toHex(pay(ana, ben)) })).code, 400, 'a payment is not a key change');
  assert.equal((await sendKeys({ nope: 1 })).code, 400);
  const first = (await sendKeys({ change: toHex(changeKeys(ana, next, { short: false })) })).body;
  assert.equal(first.generation, 1);
  assert.equal((await get(`/accounts/${ana.address}`)).body.keyChangeWaiting, true);
  assert.equal((await get(`/payments/${first.id}`)).body.kind, 'keyChange');
  mine(chain, { payments: [...node(chain).queue.pick()].map(payment => payment.bytes) });
  const account = (await get(`/accounts/${ana.address}`)).body;
  assert.deepEqual([account.keysStored, account.generation, account.keyChangeWaiting], [true, 1, false]);
  assert.equal((await get(`/signed/${first.id}`)).body.keys, undefined, 'it carries its keys');

  const short = payShort(ana, ben, { keys: next.keys, nonce: 1n });
  const { id } = (await post({ payment: toHex(short) })).body;
  mine(chain, { payments: [short] });
  const signed = (await get(`/signed/${id}`)).body;
  assert.equal(signed.payment, toHex(short));
  assert.deepEqual(signed.keys, { lattice: toHex(next.keys.lattice.publicKey), hash: toHex(next.keys.hash.publicKey) });
  const network = (await get('/network')).body;
  assert.deepEqual([network.features, network.blockSize], [{ keyChange: true, keysOnce: true }, '1 MB']);
});
