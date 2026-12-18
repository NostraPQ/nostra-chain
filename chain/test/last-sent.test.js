import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startNode } from '../node.js';
import { COIN, REWARD_WAIT } from '../rules.js';
import { freePort, mine, mineMany, network, pay, person } from './helpers.js';

// A wallet checks an account's next counter against the account's newest payment in a block. That payment can be older
// than the newest 50 in `payments`, so GET /api/accounts/:address gives it apart: `lastSent`.
test('lastSent is the newest payment an address sent that is in a block, also past the 50 in payments, or null', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const api = await freePort();
  const node = await startNode({ network, folder: join(root, 'a'), port: await freePort(), api });
  t.after(() => node.close());
  const get = async path => (await fetch(`http://127.0.0.1:${api}/api/${path}`)).json();
  const [ana, ben, dan] = [person('ana'), person('ben'), person('dan')]; // the helper's keys come from the sum of the letters
  mine(node.chain, { miner: ana.address });
  mine(node.chain, { miner: ben.address });
  mineMany(node.chain, REWARD_WAIT);
  const sent = node.submit(pay(ana, ben, { amount: COIN }));
  mine(node.chain, { payments: node.queue.pick().map(payment => payment.bytes) });
  node.submit(pay(ben, ana, { amount: COIN }));
  node.submit(pay(ben, ana, { amount: COIN, nonce: 1n }));
  mine(node.chain, { payments: node.queue.pick().map(payment => payment.bytes) });

  let account = await get(`accounts/${ana.address}`);
  assert.equal(account.lastSent.id, sent.id);
  assert.equal(account.lastSent.from, ana.address);
  assert.equal(account.lastSent.nonce, '0');
  assert.notEqual(account.payments[0].id, sent.id, 'the newest in payments is one that came in');
  assert.equal((await get(`accounts/${ben.address}`)).lastSent.nonce, '1');
  assert.equal((await get(`accounts/${dan.address}`)).lastSent, null, 'never sent');

  // 60 more that came in (records in the chain's history: signing 60 payments takes over a minute). `payments` holds
  // the newest 50, none of them sent by Ana; `lastSent` is still hers.
  const history = node.chain.history.get(ana.address);
  const incoming = history.at(-1);
  for (let i = 0; i < 60; i++) history.push({ ...incoming, id: i.toString(16).padStart(64, '0') });
  account = await get(`accounts/${ana.address}`);
  assert.equal(account.payments.length, 50);
  assert.ok(account.payments.every(payment => payment.from !== ana.address));
  assert.equal(account.lastSent.id, sent.id);
});
