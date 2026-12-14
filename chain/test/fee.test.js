// The lowest fee: set per network, node policy only. Mainnet's rules ask 10 times the testnet's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FORMS } from '../payment.js';
import { FEE_PER_KB, feePerKBOf, MAINNET_FEE_PER_KB, mainnetLike, minFee, NETWORKS } from '../rules.js';

test('the testnet keeps its fee, and mainnet\'s rules ask 10 times as much', () => {
  assert.equal(feePerKBOf(NETWORKS.testnet), FEE_PER_KB);
  assert.equal(minFee(FORMS[1].size), 132_100n); // with no network: the testnet's, as before
  assert.equal(minFee(FORMS[1].size, NETWORKS.testnet), 132_100n);
  assert.equal(minFee(FORMS[2].size, NETWORKS.testnet), 112_580n);
  assert.equal(MAINNET_FEE_PER_KB, 10n * FEE_PER_KB);
  assert.equal(minFee(FORMS[2].size, NETWORKS.rehearsal), 1_125_800n); // 0.011258 N, a usual payment
  assert.equal(minFee(FORMS[1].size, NETWORKS.rehearsal), 1_321_000n); // 0.01321 N, a first payment with its keys
});

test('the fee is not part of the first block: changing it makes no new network', () => {
  assert.equal(NETWORKS.testnet.genesis, '881fecc45740a67df2500d23f90f1b94585047bb95a993954d31859586539826');
  const other = mainnetLike('x', 'nostra-rehearsal-1', NETWORKS.rehearsal.startTime, { port: 4250, api: 4260, feePerKB: 1n });
  assert.equal(other.genesis, NETWORKS.rehearsal.genesis);
});
