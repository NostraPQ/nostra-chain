// Refused tries (tries.js): how many payments from an address were refused for their signatures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toHex } from '../bytes.js';
import { startNode } from '../node.js';
import { Queue } from '../queue.js';
import { COIN, REWARD_WAIT } from '../rules.js';
import { Tries } from '../tries.js';
import { mine, mineMany, network, newChain, pay, payShort, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');
const address = n => `0x${n.toString(16).padStart(64, '0')}`;
const print = n => n.toString(16).padStart(64, '0');
// A payment with one bit of its last signature changed: everything is right but the signature.
const forge = (bytes, at = 0) => { const forged = bytes.slice(); forged[forged.length - 1 - at] ^= 1; return forged; };

function counter(t, options = {}) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const world = { time: 1_800_000_000_000, logs: [], folder, file: join(folder, 'refused.json') };
  world.open = () => new Tries({ file: world.file, log: line => world.logs.push(line), now: () => world.time, saveAfter: 0, ...options });
  world.tries = world.open();
  return world;
}

test('tries are counted for each address, the same bytes once, and the count is saved and read again', t => {
  const world = counter(t);
  const { tries } = world;
  assert.equal(existsSync(world.file), false); // no file before the first try
  tries.close();
  assert.equal(existsSync(world.file), false);
  assert.equal(tries.add(address(1), print(1)), true);
  world.time += 90_000;
  assert.equal(tries.add(address(1), print(2)), true);
  assert.equal(tries.add(address(1), print(1)), false); // the same bytes again
  assert.equal(tries.add(address(2), print(3)), true);
  assert.deepEqual([tries.count(address(1)), tries.count(address(2)), tries.count(address(3)), tries.total], [2, 1, 0, 3]);
  assert.deepEqual(JSON.parse(readFileSync(world.file, 'utf8')), {
    version: 1, total: 3,
    addresses: { [address(1)]: { tries: 2, first: 1_800_000_000, last: 1_800_000_090 }, [address(2)]: { tries: 1, first: 1_800_000_090, last: 1_800_000_090 } },
  });
  assert.doesNotMatch(readFileSync(world.file, 'utf8'), /127\.0\.0\.1|::1/);
  const again = world.open();
  assert.deepEqual([again.count(address(1)), again.count(address(2)), again.total], [2, 1, 3]);
  assert.equal(again.add(address(1), print(4)), true);
  assert.equal(again.count(address(1)), 3);
  // An unreadable file is put aside, and the count starts empty.
  for (const text of ['{ not json', '{"version":2,"total":1,"addresses":{}}', `{"version":1,"total":1,"addresses":{"${address(1)}":{"tries":"many","first":1,"last":1}}}`]) {
    writeFileSync(world.file, text);
    const fresh = world.open();
    assert.equal(fresh.total, 0);
    assert.equal(existsSync(world.file), false);
    world.time += 1000;
  }
  assert.equal(readdirSync(world.folder).filter(name => name.startsWith('refused.json.unreadable-')).length, 3);
  assert.equal(world.logs.filter(line => /couldn't be read/.test(line)).length, 3);
});

test('the list has a limit: the address with the fewest tries makes room, and the total keeps counting', t => {
  const world = counter(t, { maxAddresses: 3, maxSeen: 4 });
  const { tries } = world;
  let n = 0;
  const hit = (who, times) => { for (let i = 0; i < times; i++) tries.add(address(who), print(++n)); world.time += 1000; };
  hit(1, 5);
  hit(2, 1);
  hit(3, 1);
  hit(4, 1); // full: 2 and 3 have one try each, 2 was tried longer ago
  assert.deepEqual([...tries.addresses.keys()], [address(1), address(3), address(4)]);
  hit(3, 2);
  hit(5, 1); // 4 goes
  assert.deepEqual([...tries.addresses.keys()].sort(), [address(1), address(3), address(5)]);
  assert.equal(tries.count(address(1)), 5);
  assert.equal(tries.total, 11);
  assert.equal(JSON.parse(readFileSync(world.file, 'utf8')).total, 11);
  // Only the newest fingerprints are remembered.
  assert.equal(tries.seen.size, 4);
  assert.equal(tries.add(address(1), print(1)), true);
  assert.equal(tries.add(address(1), print(n)), false);
});

test('writes wait a moment after a try, so a burst is one write, and closing saves', async t => {
  const world = counter(t, { saveAfter: 50 });
  const { tries } = world;
  for (let i = 0; i < 20; i++) tries.add(address(1), print(i));
  assert.equal(existsSync(world.file), false);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(JSON.parse(readFileSync(world.file, 'utf8')).total, 20);
  tries.add(address(1), print(99));
  tries.close();
  assert.equal(JSON.parse(readFileSync(world.file, 'utf8')).total, 21);
});

test('only a payment that fails at its signatures is counted, and not twice, also after the next block', t => {
  const world = counter(t);
  const chain = newChain();
  const queue = new Queue(chain);
  queue.onBadSignature = (from, bytes) => world.tries.add(from, bytes);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mine(chain, { miner: ana.address });
  mine(chain, { miner: ben.address });
  mineMany(chain, REWARD_WAIT - 1);
  const count = () => [world.tries.count(ana.address), world.tries.count(ben.address), world.tries.count(cat.address), world.tries.total];
  const good = pay(ana, cat);
  assert.throws(() => queue.add(forge(good)), error => error.badSignature);
  assert.deepEqual(count(), [1, 0, 0, 1]);
  assert.throws(() => queue.add(forge(good)), error => error.badSignature); // the same bytes
  assert.deepEqual(count(), [1, 0, 0, 1]);
  mine(chain); // the queue forgets what it refused, the count doesn't
  assert.throws(() => queue.add(forge(good)), error => error.badSignature);
  assert.deepEqual(count(), [1, 0, 0, 1]);
  assert.throws(() => queue.add(forge(good, 3)), error => error.badSignature); // other bytes: another try
  assert.deepEqual(count(), [2, 0, 0, 2]);
  // These stop before the signature check, forged or not.
  assert.throws(() => queue.add(forge(pay(ana, cat, { nonce: 30n }))), /counter/); // too far ahead to be held (a held one is checked first)
  assert.throws(() => queue.add(forge(pay(ana, cat, { amount: 1000n * COIN }))), /enough coins/);
  assert.throws(() => queue.add(forge(pay(cat, ana))), /enough coins/); // Cat holds nothing
  assert.throws(() => queue.add(payShort(ana, cat, { keys: ben.keys })), error => !error.badSignature); // the short form, before Ana's keys are on the chain
  assert.deepEqual(count(), [2, 0, 0, 2]);
  // A real payment is not a try, and neither is one the queue checks again after a block.
  queue.add(good);
  queue.add(pay(ben, cat));
  mine(chain, { payments: [good] });
  assert.equal(queue.size, 1);
  assert.deepEqual(count(), [2, 0, 0, 2]);
  // Once the keys are on the chain, a short payment signed with other keys is a try too.
  assert.throws(() => queue.add(payShort(ana, cat, { keys: ben.keys, nonce: 1n })), error => error.badSignature);
  assert.deepEqual(count(), [3, 0, 0, 3]);
});

test('the API shows the tries on an address and the total, and they are still there after a restart', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const read = async (port, path) => (await fetch(`http://127.0.0.1:${port}/api${path}`)).json();
  const send = async (port, bytes) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/payments`, { method: 'POST', body: JSON.stringify({ payment: toHex(bytes) }) });
    return [response.status, (await response.json()).error];
  };
  let node = await startNode({ network, folder, port: 4304, api: 4355 });
  t.after(() => node.close());
  mine(node.chain, { miner: ana.address });
  mineMany(node.chain, REWARD_WAIT);
  assert.equal((await read(4355, `/accounts/${ana.address}`)).refusedTries, 0);
  assert.equal((await read(4355, '/status')).refusedTries, 0);
  assert.equal(existsSync(join(folder, 'refused.json')), false);
  const good = pay(ana, ben);
  assert.deepEqual(await send(4355, forge(good)), [400, "This payment doesn't have two valid signatures."]);
  assert.deepEqual(await send(4355, forge(good)), [400, "This payment doesn't have two valid signatures."]);
  assert.deepEqual(await send(4355, forge(good, 5)), [400, "This payment doesn't have two valid signatures."]);
  assert.equal((await read(4355, `/accounts/${ana.address}`)).refusedTries, 2);
  assert.equal((await read(4355, `/accounts/${ben.address}`)).refusedTries, 0);
  assert.equal((await read(4355, '/status')).refusedTries, 2);
  assert.equal((await send(4355, good))[0], 200); // the real payment still goes through
  await node.close();
  assert.equal(JSON.parse(readFileSync(join(folder, 'refused.json'), 'utf8')).addresses[ana.address].tries, 2);
  node = await startNode({ network, folder, port: 4304, api: 4356 }); // another port: fetch would reuse the closed connection
  assert.equal((await read(4356, `/accounts/${ana.address}`)).refusedTries, 2);
  assert.equal((await read(4356, '/status')).refusedTries, 2);
});
