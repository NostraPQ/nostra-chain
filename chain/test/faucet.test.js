import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Faucet, GIFT, PER_VISITOR } from '../faucet.js';
import { startNode } from '../node.js';
import { home } from '../limits.js';
import { Queue } from '../queue.js';
import { REWARD_WAIT } from '../rules.js';
import { balance, makeBlock, mine, mineMany, network, newChain, person } from './helpers.js';

const tap = person('tap');
const people = ['ana', 'ben', 'cat', 'dan'].map(person);
const DAY = 24 * 60 * 60 * 1000;

function setUp() {
  const chain = newChain();
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  const clock = { now: 0 };
  const faucet = new Faucet({ chain, queue, submit: bytes => queue.add(bytes), keys: tap.keys, now: () => clock.now });
  const mineAll = () => mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  return { chain, queue, faucet, clock, mineAll, fill: () => { mineMany(chain, 3, { miner: tap.address }); mineMany(chain, REWARD_WAIT); } };
}

test('the faucet sends mined coins, also to several people at once', async () => {
  const { chain, faucet, mineAll, fill } = setUp();
  await assert.rejects(faucet.give(people[0].address, '1.1.1.1'), /empty/);
  fill();
  // The failed try didn't count, so the same person can ask again.
  const answers = await Promise.all(people.slice(0, 3).map((who, i) => faucet.give(who.address, `1.1.1.${i}`)));
  assert.equal(new Set(answers.map(answer => answer.id)).size, 3);
  assert.equal(answers[0].amount, GIFT);
  mineAll();
  for (const who of people.slice(0, 3)) assert.equal(balance(chain, who), GIFT);
});

test('one address can ask once a day, even twice at the same moment', async () => {
  const { faucet, clock, mineAll, fill } = setUp();
  fill();
  const results = await Promise.allSettled([faucet.give(people[0].address, '1.1.1.1'), faucet.give(people[0].address, '2.2.2.2')]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  mineAll();
  clock.now = DAY - 1;
  await assert.rejects(faucet.give(people[0].address, '3.3.3.3'), /day/);
  clock.now = DAY;
  await faucet.give(people[0].address, '3.3.3.3');
});

test('one visitor can ask a few times a day', async () => {
  const { faucet, fill } = setUp();
  fill();
  for (let i = 0; i < PER_VISITOR; i++) await faucet.give(people[i].address, home(`2001:db8:1:2::${i}`)); // one home connection
  await assert.rejects(faucet.give(people[PER_VISITOR].address, home('2001:db8:1:2:9:9:9:9')), /day/);
  await faucet.give(people[PER_VISITOR].address, home('2001:db8:1:3::1'));
});

test('the API gives coins, and describes the network for the testnet page', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4304, api: 4318, faucet: tap.keys, site: 'https://nostra.sh' });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  mine(node.chain, { miner: tap.address });
  mineMany(node.chain, REWARD_WAIT);
  const ask = async (body, headers = { 'content-type': 'application/json' }) => {
    const response = await fetch('http://127.0.0.1:4318/api/faucet', { method: 'POST', headers, body: JSON.stringify(body) });
    return { code: response.status, ...await response.json() };
  };
  const given = await ask({ address: people[0].address });
  assert.deepEqual(given, { code: 200, id: node.queue.pick()[0].id, amount: String(GIFT) });
  for (const body of [{}, null, { address: 5 }, { address: '0xwrong' }, { address: '0x52908400098527886e0f7030069857d2e4169ee7' }]) assert.equal((await ask(body)).code, 400);
  // Another website can't use a visitor's turn: browsers send this type without asking first.
  assert.equal((await ask({ address: people[1].address }, { 'content-type': 'text/plain' })).code, 400);
  assert.equal((await ask({ address: people[0].address })).code, 429);

  const response = await fetch('http://127.0.0.1:4318/api/network', { headers: { origin: 'https://nostra.sh' } });
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://nostra.sh');
  assert.deepEqual(await response.json(), {
    name: 'Nostra test', id: 'nostra-instant', prefix: '0x', blockTime: 'About 60 seconds', mining: 'Proof of work, scrypt',
    reward: '10 testnet N a block', fees: 'At least 0.0001 N for each 1,000 bytes. All of it goes to the miner',
    signatures: 'ML-DSA-65 and SLH-DSA-SHA2-128s', unit: '0.00000001 N', blockSize: '1 MB', features: { keyChange: true, keysOnce: true },
    version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version,
  });
  node.chain.add(makeBlock(node.chain)); // still running
});

test('a node without a faucet says so', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4304, api: 4319 });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const response = await fetch('http://127.0.0.1:4319/api/faucet', { method: 'POST', body: '{}' });
  assert.equal(response.status, 404);
  assert.match((await response.json()).error, /faucet/);
});
