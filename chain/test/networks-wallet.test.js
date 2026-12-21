// One wallet file on two networks. A key change on the testnet must never decide the keys that sign on the mainnet:
// the wallet takes the key generation from each network's own chain, and a file from before 0.3.1, whose list of
// new keys can follow one network only, doesn't change or use changed keys on a network with the mainnet's rules.
import './home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exportBackup } from '../backup.js';
import { Chain } from '../chain.js';
import { createKeys, keysAddress, signKeyChange, signPayment } from '../payment.js';
import { addressFor, keysFor, newEntropy } from '../phrase.js';
import { mainnetLike, NETWORKS, REWARD_WAIT } from '../rules.js';
import { lockVault } from '../vault.js';
import { keyListProblem, openWallet } from '../wallet-file.js';
import { makeBlock, memoryStore, person } from './helpers.js';

const PASSWORD = 'only for this test 123';
const testnet = NETWORKS.instant;
const mainnet = mainnetLike('Nostra test, mainnet rules', 'nostra-test-main', testnet.startTime, { startWork: 1n, test: false, coin: 'N' });
const ben = person('ben');

function temp(t) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
const add = (chain, options) => chain.add(makeBlock(chain, options));
// A chain where `address` has mined one block and can spend its reward.
function funded(network, address) {
  const chain = new Chain({ network, store: memoryStore() });
  add(chain, { miner: address });
  for (let i = 0; i < REWARD_WAIT; i++) add(chain);
  return chain;
}
// What the wallet does before it signs (wallet.js send): the rule, then the keys for this chain's generation.
async function walletSigns(file, network, chain, address, nonce) {
  const { generation, keysStored } = chain.account(address);
  const problem = keyListProblem(JSON.parse(readFileSync(file, 'utf8')), network, generation);
  if (problem) throw new Error(problem);
  const keys = await openWallet(file, generation, PASSWORD);
  const fee = 2_000_000n; // above both networks' lowest fee for the long form
  // As the wallet does: once the chain keeps the account's keys, the payment names the address instead.
  return signPayment(keys, { to: ben.address, amount: 1n, fee, nonce, ...(keysStored && { from: address }) }, network);
}

test('24-word wallet: after a key change on the testnet, the mainnet still signs with its own current keys', async t => {
  const folder = temp(t);
  const entropy = newEntropy();
  const address = addressFor(entropy);
  const file = join(folder, 'wallet.json');
  writeFileSync(file, JSON.stringify(await lockVault({ address, secret: { kind: 'phrase', entropy, generation: 0 }, password: PASSWORD })));
  const onTestnet = funded(testnet, address);
  const onMainnet = funded(mainnet, address);

  // Keys change on the testnet only: generation 0 to 1 there.
  const change = signKeyChange(keysFor(entropy, 0), { next: keysFor(entropy, 1), generation: 0, fee: 2_000_000n, nonce: 0n }, testnet);
  add(onTestnet, { payments: [change] });
  assert.equal(onTestnet.account(address).generation, 1);
  assert.equal(onMainnet.account(address).generation, 0);

  // The mainnet payment is signed with generation 0 and goes into a mainnet block; the testnet one with generation 1.
  add(onMainnet, { payments: [await walletSigns(file, mainnet, onMainnet, address, 0n)] });
  assert.equal(onMainnet.account(ben.address).balance, 1n);
  add(onTestnet, { payments: [await walletSigns(file, testnet, onTestnet, address, 1n)] });
  assert.equal(onTestnet.account(ben.address).balance, 1n);

  // And the other way round: the testnet's new keys can't sign on the mainnet, where they were never registered.
  const wrong = signPayment(keysFor(entropy, 1), { from: address, to: ben.address, amount: 1n, fee: 2_000_000n, nonce: 1n }, mainnet);
  assert.throws(() => add(onMainnet, { payments: [wrong] }), /signature/i);
});

test('a wallet file from before 0.3.1: changed keys stay on the testnet, and the mainnet uses only its first keys', async t => {
  const folder = temp(t);
  const keys = createKeys();
  const address = keysAddress(keys);
  const file = join(folder, 'old.json');
  writeFileSync(file, JSON.stringify({ address, backup: JSON.parse(await exportBackup(keys, PASSWORD)) }));
  const old = JSON.parse(readFileSync(file, 'utf8'));

  // On the testnet everything is as before; on the mainnet's rules, no key change.
  assert.equal(keyListProblem(old, testnet, 0, true), null);
  assert.equal(keyListProblem(old, NETWORKS.testnet, 3), null);
  for (const network of [mainnet, NETWORKS.rehearsal]) {
    assert.equal(keyListProblem(old, network, 0), null, 'it still signs with its first keys');
    assert.match(keyListProblem(old, network, 0, true), /can't change keys/);
    assert.match(keyListProblem(old, network, 1), /can't sign for an account whose keys were changed/);
  }

  // Its key change on the testnet (new keys saved in `later`) leaves the mainnet signing with the first keys.
  const next = createKeys();
  writeFileSync(file, JSON.stringify({ ...old, later: [JSON.parse(await exportBackup(next, PASSWORD))] }));
  const onMainnet = funded(mainnet, address);
  add(onMainnet, { payments: [await walletSigns(file, mainnet, onMainnet, address, 0n)] });
  assert.equal(onMainnet.account(ben.address).balance, 1n);

  // The 24-word kind has no such rule on any network.
  const vault = { type: 'nostra-wallet' };
  assert.equal(keyListProblem(vault, mainnet, 4, true), null);
});
