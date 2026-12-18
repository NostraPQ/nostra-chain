// The bridge rule on its own. Test names carry the ids in bridge/THREATS.md (R01 … R21).
// Tests with real signatures sign in worker threads (SLH-DSA signing takes ~2 s). State tests inject `verify`, and
// say so: the signatures themselves are tested in R03–R09 and again in the node (N) and end-to-end (E) tests.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { NETWORKS } from '../rules.js';
import { Refused } from '../bridge-deps.js';
import {
  PAIR, applyControl, applyRelease, bridgeSizeAt, decodeBridgeItem, encodeRelease, initialState, makeBridge, releasesView,
  reserveLeft, reserveView, signaturesValid, startBlock, windowUsed,
} from '../bridge.js';
import {
  COIN, FIRST_FIVE, N, PAUSE, RESUME, VAULT, addr, control, decode, entry, publicKeysOf, release, signerKeys, stopSigning,
  testBridge, testNetwork, unsigned, unsignedControl, yes,
} from './bridge-kit.js';

const testBridgeWith = signers => makeBridge({ from: 1, signers, source: { chainId: 46630n, vault: VAULT } });

after(stopSigning);

const net = testNetwork();
const bridge = net.bridge;
const two = [entry('alice', 500n * N), entry('bob', 50n * N)];
const refusedAs = (kind, pattern) => error => error instanceof Refused && error.bridge === kind && (!pattern || pattern.test(error.message));
const at = (state, height, network = net) => startBlock(state, height, network.bridge).state;
const reserveHolds = (state, network = net) => assert.equal(
  BigInt(reserveView(state, network).set),
  state.claimed + state.pendingAmount + reserveLeft(state, network),
);

describe('format and signatures', () => {
  test('R01 a release round-trips; its size and id are fixed', async () => {
    const bytes = await release(net, 0, two);
    assert.equal(bytes.length, 16 + 40 * 2 + 5 * PAIR);
    assert.equal(bridgeSizeAt(bytes, 0, net), bytes.length);
    const item = decode(bytes, net);
    assert.equal(item.first, 0n);
    assert.deepEqual(item.entries, two);
    assert.equal(item.total, 550n * N);
    assert.equal(item.signers, 0b11111);
    // Other signers, same batch: same id (the id leaves out signatures).
    const other = decode(await release(net, 0, two, { by: [2, 3, 4, 5, 6] }), net);
    assert.equal(other.id, item.id);
    assert.notDeepEqual(other.bytes, item.bytes);
    assert.ok(signaturesValid(item, bridge) && signaturesValid(other, bridge));
  });

  test('R02 random and mutated bytes never crash and never pass', async () => {
    const good = await release(net, 3, two);
    let seed = 12345;
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 400; i++) {
      const bytes = Uint8Array.from(good);
      const at = Math.floor(random() * bytes.length);
      bytes[at] ^= 1 + Math.floor(random() * 255);
      try {
        const item = decodeBridgeItem(bytes, net);
        assert.equal(signaturesValid(item, bridge), false, `a flip at byte ${at} passed`);
      } catch (error) {
        assert.ok(error instanceof Refused, `byte ${at}: ${error}`);
      }
    }
    for (let i = 0; i < 3000; i++) {
      const length = Math.floor(random() * 200);
      const bytes = Uint8Array.from({ length }, () => Math.floor(random() * 256));
      if (length) bytes[0] = random() < 0.5 ? 5 : 6;
      try { decodeBridgeItem(bytes, net); assert.fail('random bytes decoded'); } catch (error) { assert.ok(error instanceof Refused, String(error)); }
    }
  });

  test('R03 a batch signed by 5 of 7 applies', async () => {
    const item = decode(await release(net, 0, two), net);
    const state = applyRelease(at(initialState(), 5), item, 5, net);
    assert.equal(state.next, 2n);
    assert.equal(state.pendingAmount, 550n * N);
    assert.equal(reserveLeft(state, net), 500_000_000n * N - 550n * N);
    reserveHolds(state);
  });

  test('R04 four signers, six signers, or a signer outside the set: refused', async () => {
    const four = await release(net, 0, two, { by: [0, 1, 2, 3] });
    assert.throws(() => decode(four, net), refusedAs('cheat', /size/));
    const six = await release(net, 0, two, { by: [0, 1, 2, 3, 4, 5] });
    assert.throws(() => decode(six, net), refusedAs('cheat', /size/));
    const outside = Uint8Array.from(await release(net, 0, two));
    outside[15] = 0b10001111; // bit 7: an eighth signer the set doesn't have
    assert.throws(() => decode(outside, net), refusedAs('cheat', /not in the set/));
    // The bitmap names signers 0–4, but signer 5 signed in signer 4's place.
    const swapped = Uint8Array.from(await release(net, 0, two, { by: [0, 1, 2, 3, 5] }));
    swapped[15] = 0b11111;
    assert.equal(signaturesValid(decode(swapped, net), bridge), false);
    assert.throws(() => applyRelease(at(initialState(), 5), decode(swapped, net), 5, net), refusedAs('cheat', /signatures/));
  });

  test('R05 forged signatures: refused', async () => {
    const good = await release(net, 0, two);
    const latticeZero = Uint8Array.from(good);
    const start = 16 + 80 + 2 * PAIR; // the third signer's pair
    latticeZero.fill(0, start, start + 3309);
    assert.equal(signaturesValid(decode(latticeZero, net), bridge), false, 'ML-DSA signature zeroed');
    const hashFromElsewhere = Uint8Array.from(good);
    const otherBatch = await release(net, 0, [entry('carol', 60n * N), entry('dan', 70n * N)]);
    hashFromElsewhere.set(otherBatch.subarray(start + 3309, start + PAIR), start + 3309);
    assert.equal(signaturesValid(decode(hashFromElsewhere, net), bridge), false, 'SLH-DSA signature from another batch');
    const strangers = await release(net, 0, two, { tag: 'stranger' }); // 5 keys that are not the set's
    assert.equal(signaturesValid(decode(strangers, net), bridge), false);
  });

  test('R07 signed for another network (testnet, rehearsal): refused', async () => {
    for (const base of [NETWORKS.local, NETWORKS.rehearsal]) {
      const elsewhere = testNetwork(bridge, base);
      const bytes = await release(net, 0, two, { signedOn: elsewhere });
      assert.equal(signaturesValid(decode(bytes, net), bridge), false, base.name);
      assert.equal(signaturesValid(decode(bytes, elsewhere), bridge), true, 'valid where it was signed');
    }
  });

  test('R08 signed for another source chain, vault or signer set: refused', async () => {
    const otherChain = testNetwork(testBridge({ source: { chainId: 4663n, vault: VAULT } }));
    const otherVault = testNetwork(testBridge({ source: { chainId: 46630n, vault: '0x2222222222222222222222222222222222222222' } }));
    const otherSet = testNetwork(testBridge({ resume: 6 })); // same keys, other thresholds: another set id
    for (const elsewhere of [otherChain, otherVault, otherSet]) {
      const bytes = await release(net, 0, two, { signedOn: elsewhere });
      assert.equal(signaturesValid(decode(bytes, net), bridge), false);
    }
  });

  test('R09 an entry, the first lock, the epoch or the count changed after signing: refused', async () => {
    const good = await release(net, 0, two);
    const amount = Uint8Array.from(good);
    amount[16 + 39] ^= 1; // the first entry's amount, lowest byte
    assert.equal(signaturesValid(decode(amount, net), bridge), false);
    const to = Uint8Array.from(good);
    to[16 + 40] ^= 1; // the second entry's address
    assert.equal(signaturesValid(decode(to, net), bridge), false);
    const first = Uint8Array.from(good);
    first[8] = 1; // first lock 1 instead of 0
    assert.equal(signaturesValid(decode(first, net), bridge), false);
    const epoch = Uint8Array.from(good);
    epoch[12] = 2; // epoch 2 instead of 0
    assert.equal(signaturesValid(decode(epoch, net), bridge), false);
    const count = Uint8Array.from(good);
    count[14] = 1; // count 1: the size no longer fits
    assert.throws(() => decode(count, net), refusedAs('cheat', /size/));
  });
});

describe('order, limits and the reserve (state; signatures injected)', () => {
  test('R06 replay: the same batch twice, an older one, or one ahead of its turn: refused', () => {
    let state = at(initialState(), 5);
    const a = unsigned(net, 0, two);
    const lockZeroOnly = unsigned(net, 0, [two[0]]); // another valid batch over the same lock (C6)
    state = applyRelease(state, a, 5, net, { verify: yes });
    assert.throws(() => applyRelease(state, a, 5, net, { verify: yes }), refusedAs('stale', /next lock to release is 2/));
    assert.throws(() => applyRelease(at(state, 6), a, 6, net, { verify: yes }), refusedAs('stale'));
    assert.throws(() => applyRelease(state, lockZeroOnly, 5, net, { verify: yes }), refusedAs('stale'));
    assert.throws(() => applyRelease(state, unsigned(net, 5, two), 5, net, { verify: yes }), refusedAs('stale'));
    assert.equal(applyRelease(state, unsigned(net, 2, two), 5, net, { verify: yes }).next, 4n);
  });

  test('R10 entries outside the lock limits, or to a padded Ethereum address: refused', () => {
    const state = at(initialState(), 5);
    for (const bad of [entry('a', 50n * N - 1n), entry('a', 500_000n * N + 1n), entry('a', 0n)]) {
      assert.throws(() => applyRelease(state, unsigned(net, 0, [bad]), 5, net, { verify: yes }), refusedAs('cheat', /limits/));
    }
    const padded = { to: `0x${'0'.repeat(24)}${'ab'.repeat(20)}`, amount: 100n * N };
    assert.throws(() => applyRelease(state, unsigned(net, 0, [padded]), 5, net, { verify: yes }), refusedAs('cheat', /address/));
    for (const ok of [entry('a', 50n * N), entry('a', 500_000n * N)]) applyRelease(state, unsigned(net, 0, [ok]), 5, net, { verify: yes });
  });

  test('R11 daily limit: exactly full works, one unit over waits, frees 1,440 blocks later, voided still count', () => {
    const full = Array.from({ length: 100 }, (_, i) => entry(`h${i}`, 500_000n * N)); // 50,000,000 N
    let state = applyRelease(at(initialState(), 10), unsigned(net, 0, full), 10, net, { verify: yes });
    assert.equal(windowUsed(state, 10, bridge), bridge.limit);
    const small = unsigned(net, 100, [entry('late', 50n * N)]);
    assert.throws(() => applyRelease(state, small, 10, net, { verify: yes }), refusedAs('stale', /daily limit/));
    assert.throws(() => applyRelease(at(state, 1449), small, 1449, net, { verify: yes }), refusedAs('stale', /daily limit/));
    const freed = applyRelease(at(state, 1450), small, 1450, net, { verify: yes });
    assert.equal(freed.next, 101n);
    // Voided releases still count: void the 100 and they still fill the window.
    state = applyControl(state, unsignedControl(net, PAUSE, 0), 11, net, { verify: yes });
    state = applyControl(state, unsignedControl(net, RESUME, 1, 0n), 12, net, { verify: yes });
    assert.equal(state.next, 0n);
    assert.equal(state.voided, bridge.limit);
    assert.throws(() => applyRelease(at(state, 13), unsigned(net, 0, [entry('x', 50n * N)], 2), 13, net, { verify: yes }), refusedAs('stale', /daily limit/));
  });

  test('R12 a batch larger than what is left of the reserve: refused', () => {
    const small = testNetwork(bridge);
    small.reserve = 100n * N;
    let state = applyRelease(at(initialState(), 5, small), unsigned(small, 0, [entry('a', 50n * N), entry('b', 50n * N)]), 5, small, { verify: yes });
    assert.equal(reserveLeft(state, small), 0n);
    assert.throws(() => applyRelease(state, unsigned(small, 2, [entry('c', 50n * N)]), 5, small, { verify: yes }), refusedAs('stale', /reserve/));
    state = startBlock(state, 35, small.bridge).state; // paid: still nothing left
    assert.equal(state.claimed, 100n * N);
    assert.throws(() => applyRelease(state, unsigned(small, 2, [entry('c', 50n * N)]), 35, small, { verify: yes }), refusedAs('stale', /reserve/));
  });

  test('R13 paid after 30 blocks, not before, in lock order', () => {
    let state = applyRelease(at(initialState(), 10), unsigned(net, 0, two), 10, net, { verify: yes });
    state = applyRelease(at(state, 11), unsigned(net, 2, [entry('carol', 70n * N)]), 11, net, { verify: yes });
    const early = startBlock(state, 39, bridge);
    assert.deepEqual(early.credits, []);
    const due = startBlock(early.state, 40, bridge);
    assert.deepEqual(due.credits.map(c => [c.lock, c.to, c.amount]), [[0n, two[0].to, two[0].amount], [1n, two[1].to, two[1].amount]]);
    assert.equal(due.state.credited, 2n);
    assert.equal(due.state.claimed, 550n * N);
    const next = startBlock(due.state, 41, bridge);
    assert.deepEqual(next.credits.map(c => c.lock), [2n]);
    assert.equal(next.state.pending.length, 0);
    assert.equal(next.state.pendingAmount, 0n);
    reserveHolds(next.state);
  });

  test('R15 resume voids the pending locks from voidFrom on, and they are released again', () => {
    let state = applyRelease(at(initialState(), 10), unsigned(net, 0, [entry('a', 60n * N), entry('b', 70n * N), entry('c', 80n * N)]), 10, net, { verify: yes });
    state = applyRelease(at(state, 11), unsigned(net, 3, [entry('thief', 500_000n * N), entry('thief', 500_000n * N)]), 11, net, { verify: yes });
    state = applyControl(state, unsignedControl(net, PAUSE, 0), 12, net, { verify: yes });
    assert.throws(() => applyControl(state, unsignedControl(net, RESUME, 1, 6n), 13, net, { verify: yes }), refusedAs('stale', /pending/)); // past next
    const resumed = applyControl(state, unsignedControl(net, RESUME, 1, 3n), 13, net, { verify: yes });
    assert.equal(resumed.next, 3n);
    assert.equal(resumed.voided, 1_000_000n * N);
    assert.equal(resumed.pendingAmount, 210n * N);
    reserveHolds(resumed);
    // Lock 1 voided from the middle of the first batch: entries 1 and 2 go, entry 0 stays.
    const middle = applyControl(state, unsignedControl(net, RESUME, 1, 1n), 13, net, { verify: yes });
    assert.equal(middle.next, 1n);
    assert.equal(middle.pending.length, 1);
    assert.equal(middle.pending[0].entries.length, 1);
    // The true locks 3 and 4 are released again and paid.
    let fixed = applyRelease(at(resumed, 14), unsigned(net, 3, [entry('d', 90n * N), entry('e', 95n * N)], 2), 14, net, { verify: yes });
    assert.deepEqual(startBlock(fixed, 42, bridge).credits, [], 'the kept batch waits 30 blocks from the resume (13), not from 10');
    const paid = startBlock(startBlock(fixed, 40, bridge).state, 44, bridge);
    assert.equal(paid.state.credited, 5n);
    assert.equal(paid.state.claimed, 395n * N);
    // A resume can't void what was already paid.
    fixed = applyControl(paid.state, unsignedControl(net, PAUSE, 2), 45, net, { verify: yes });
    assert.throws(() => applyControl(fixed, unsignedControl(net, RESUME, 3, 4n), 46, net, { verify: yes }), refusedAs('stale', /pending/));
  });

  test('R17 at most 4 batches a block, at most 256 locks a batch', () => {
    let state = at(initialState(), 5);
    for (let k = 0; k < 4; k++) state = applyRelease(state, unsigned(net, k, [entry(`p${k}`, 50n * N)]), 5, net, { verify: yes });
    assert.throws(() => applyRelease(state, unsigned(net, 4, [entry('p4', 50n * N)]), 5, net, { verify: yes }), refusedAs('stale', /at most 4/));
    state = applyRelease(at(state, 6), unsigned(net, 4, [entry('p4', 50n * N)]), 6, net, { verify: yes }); // a new block resets it
    const many = Array.from({ length: 257 }, (_, i) => entry(`m${i}`, 50n * N));
    const zero = { lattice: new Uint8Array(3309), hash: new Uint8Array(7856) };
    const bytes = encodeRelease({ first: 0n, epoch: 0, entries: many }, FIRST_FIVE.map(index => ({ index, ...zero })));
    assert.equal(bridgeSizeAt(bytes, 0, net), undefined);
    assert.throws(() => decode(bytes, net), refusedAs('cheat', /size/));
    assert.equal(unsigned(net, 0, many.slice(0, 256)).count, 256);
  });

  test('R18 before `from`, or on a network without a bridge: refused', () => {
    const later = testNetwork(testBridge({ from: 100 }));
    assert.throws(() => applyRelease(initialState(), unsigned(later, 0, two), 99, later, { verify: yes }), refusedAs('cheat', /not on yet/));
    assert.throws(() => applyControl(initialState(), unsignedControl(later, PAUSE, 0), 99, later, { verify: yes }), refusedAs('cheat', /not on yet/));
    applyRelease(initialState(), unsigned(later, 0, two), 100, later, { verify: yes });
    const bytes = unsigned(net, 0, two).bytes;
    assert.equal(bridgeSizeAt(bytes, 0, NETWORKS.instant), undefined);
    assert.throws(() => decodeBridgeItem(bytes, NETWORKS.instant), refusedAs('cheat', /no bridge/));
  });

  test('R19 after the close height (only if one is set): refused', () => {
    const closing = testNetwork(testBridge({ closeHeight: 50 }));
    applyRelease(at(initialState(), 50, closing), unsigned(closing, 0, two), 50, closing, { verify: yes });
    assert.throws(() => applyRelease(at(initialState(), 51, closing), unsigned(closing, 0, two), 51, closing, { verify: yes }), refusedAs('stale', /closed/));
    assert.equal(bridge.closeHeight, null, 'the default is no end');
  });

  test('R20 the cheap checks run before any signature check', () => {
    let calls = 0;
    const counting = () => { calls++; return true; };
    const state = applyRelease(at(initialState(), 5), unsigned(net, 0, two), 5, net, { verify: counting });
    assert.equal(calls, 1);
    const paused = applyControl(state, unsignedControl(net, PAUSE, 0), 5, net, { verify: counting });
    assert.equal(calls, 2);
    for (const [s, item] of [
      [state, unsigned(net, 0, two)], // replay
      [state, unsigned(net, 9, two)], // ahead of its turn
      [paused, unsigned(net, 2, two)], // paused
      [state, unsigned(net, 2, two, 1)], // another epoch
      [state, unsigned(net, 2, [entry('x', 1n)])], // below the smallest lock
      [state, unsigned(net, 2, Array.from({ length: 101 }, (_, i) => entry(`w${i}`, 500_000n * N)))], // over the limit
    ]) assert.throws(() => applyRelease(s, item, 5, net, { verify: counting }));
    assert.throws(() => applyControl(paused, unsignedControl(net, PAUSE, 1), 5, net, { verify: counting }));
    assert.throws(() => applyControl(state, unsignedControl(net, RESUME, 0, 0n), 5, net, { verify: counting }));
    assert.equal(calls, 2, 'no signature was checked for any refused item');
  });
});

describe('pause and resume', () => {
  test('R14 pause needs 2 real signers; it stops releases and freezes payment; resume pays', async () => {
    const one = await control(net, PAUSE, 0, { by: [6] });
    assert.throws(() => decode(one, net), refusedAs('cheat', /size/));
    const pause = decode(await control(net, PAUSE, 0), net);
    assert.ok(signaturesValid(pause, bridge));
    let state = applyRelease(at(initialState(), 10), unsigned(net, 0, two), 10, net, { verify: yes });
    state = applyControl(state, pause, 11, net);
    assert.equal(state.paused, true);
    assert.throws(() => applyRelease(at(state, 12), unsigned(net, 2, two), 12, net, { verify: yes }), refusedAs('stale', /paused/));
    const frozen = startBlock(state, 100, bridge);
    assert.deepEqual(frozen.credits, [], 'nothing is paid while paused, even when due');
    const resume = decode(await control(net, RESUME, 1, { voidFrom: 2n }), net);
    assert.ok(signaturesValid(resume, bridge));
    state = applyControl(frozen.state, resume, 100, net);
    assert.equal(state.paused, false);
    assert.equal(state.voided, 0n, 'voidFrom = next voids nothing');
    assert.deepEqual(startBlock(state, 129, bridge).credits, [], 'a resume restarts the wait');
    assert.deepEqual(startBlock(state, 130, bridge).credits.map(c => c.lock), [0n, 1n]);
    // A pause signed by strangers in the set's slots: refused.
    const strangers = decode(await control(net, PAUSE, 2, { tag: 'stranger' }), net);
    assert.throws(() => applyControl(state, { ...strangers, sequence: state.controls }, 102, net), refusedAs('cheat', /signatures/));
  });

  test('R16 a control used twice, a pause while paused, a resume while running: refused', () => {
    let state = at(initialState(), 5);
    const pause = unsignedControl(net, PAUSE, 0);
    assert.throws(() => applyControl(state, unsignedControl(net, RESUME, 0, 0n), 5, net, { verify: yes }), refusedAs('stale', /not paused/));
    state = applyControl(state, pause, 5, net, { verify: yes });
    assert.throws(() => applyControl(state, pause, 5, net, { verify: yes }), refusedAs('stale', /next control is number 1/));
    assert.throws(() => applyControl(state, unsignedControl(net, PAUSE, 1), 5, net, { verify: yes }), refusedAs('stale', /already paused/));
    const resume = unsignedControl(net, RESUME, 1, 0n);
    state = applyControl(state, resume, 6, net, { verify: yes });
    assert.throws(() => applyControl(state, resume, 7, net, { verify: yes }), refusedAs('stale'));
    assert.equal(state.controls, 2);
  });
});

describe('random runs', () => {
  test('R21 any sequence keeps the books right, pays each lock once, and undo restores exactly', () => {
    for (let run = 0; run < 40; run++) {
      let seed = 1000 + run;
      const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      const pick = n => Math.floor(random() * n);
      const network = testNetwork(testBridge({ wait: 3 + pick(5), window: 20 + pick(30), limit: 2_000_000n * N, maxAmount: 500_000n * N }));
      network.reserve = 20_000_000n * N;
      const { bridge: b } = network;
      let state = initialState();
      const truth = new Map(); // lock -> the entry the honest signers would sign
      const truthOf = k => truth.get(k) ?? (truth.set(k, entry(`holder${k % 7n}`, BigInt(50 + pick(400_000)) * N)), truth.get(k));
      const paidTo = new Map(); // lock -> what was paid
      const history = []; // [height, state before the block]
      const sent = []; // every batch item tried so far
      let height = 1;
      for (let step = 0; step < 250; step++) {
        const before = state;
        let block = startBlock(state, height, b);
        state = block.state;
        const credits = block.credits;
        for (let item = pick(4); item > 0; item--) {
          const roll = random();
          try {
            if (roll < 0.6) {
              const count = 1 + pick(5);
              const first = random() < 0.85 ? state.next : BigInt(pick(Number(state.next) + 3));
              // Mostly the true locks; sometimes a thief's batch (as if 5 keys were stolen).
              const thief = random() < 0.1;
              const entries = Array.from({ length: count }, (_, i) => (thief ? entry('thief', 400_000n * N) : truthOf(first + BigInt(i))));
              const epoch = random() < 0.9 ? state.controls : pick(state.controls + 2);
              const item = unsigned(network, first, entries, epoch);
              const before = state.controls;
              state = applyRelease(state, item, height, network, { verify: yes });
              assert.equal(item.epoch, before, 'a batch is only ever taken in its own epoch');
              sent.push(item);
            } else if (roll < 0.66 && sent.length) {
              // Anyone re-sends an old batch: only possible in its own epoch, at its own place in line.
              const old = sent[pick(sent.length)];
              const before = state;
              state = applyRelease(state, old, height, network, { verify: yes });
              assert.ok(old.epoch === before.controls && old.first === before.next, 'an old batch came back out of its epoch or place');
            } else if (roll < 0.75) {
              state = applyControl(state, unsignedControl(network, PAUSE, state.controls), height, network, { verify: yes });
            } else if (roll < 0.9 && state.paused) {
              // The honest signers void from the first pending lock that isn't the truth.
              let voidFrom = state.next;
              for (const batch of state.pending) batch.entries.forEach((e, i) => {
                const k = batch.first + BigInt(i);
                if (k < voidFrom && (e.to !== truthOf(k).to || e.amount !== truthOf(k).amount)) voidFrom = k;
              });
              state = applyControl(state, unsignedControl(network, RESUME, state.controls, voidFrom), height, network, { verify: yes });
            }
          } catch (error) {
            assert.ok(error instanceof Refused, String(error.stack));
          }
        }
        // The books, after every block.
        assert.equal(reserveLeft(state, network) + state.claimed + state.pendingAmount, network.reserve);
        assert.ok(reserveLeft(state, network) >= 0n);
        assert.equal(state.pendingAmount, state.pending.reduce((sum, batch) => sum + batch.total, 0n));
        let expect = state.credited;
        for (const batch of state.pending) { assert.equal(batch.first, expect); expect += BigInt(batch.entries.length); }
        assert.equal(expect, state.next, 'pending locks run from credited to next with no gap');
        assert.ok(windowUsed(state, height, b) <= b.limit);
        for (const credit of credits) {
          assert.ok(!paidTo.has(credit.lock), `lock ${credit.lock} paid twice`);
          paidTo.set(credit.lock, credit);
        }
        assert.equal([...paidTo.values()].reduce((sum, c) => sum + c.amount, 0n), state.claimed);
        history.push([height, before, credits]);
        // Sometimes the chain changes: undo the last few blocks; the state before them comes back exactly.
        if (random() < 0.08 && history.length > 3) {
          const depth = 1 + pick(3);
          const back = history.splice(history.length - depth, depth);
          for (const [, , undone] of back) for (const credit of undone) paidTo.delete(credit.lock);
          state = back[0][1];
          height = back[0][0];
          continue;
        }
        height++;
      }
    }
  });
});

describe('the fixes of the chain review (15 Dec)', () => {
  test('R22 a voided batch can never come back: after a resume its old bytes are refused (real signatures)', async () => {
    const thief = decode(await release(net, 0, [entry('thief', 500_000n * N)]), net);
    let state = applyRelease(at(initialState(), 10), thief, 10, net);
    state = applyControl(state, decode(await control(net, PAUSE, 0), net), 11, net);
    state = applyControl(state, decode(await control(net, RESUME, 1, { voidFrom: 0n }), net), 12, net);
    assert.equal(state.next, 0n);
    assert.equal(state.voided, 500_000n * N);
    // The same bytes, sent again by anyone: lock 0 is next again, but the batch is from epoch 0 and the bridge is in 2.
    assert.throws(() => applyRelease(at(state, 13), decode(thief.bytes, net), 13, net), refusedAs('stale', /epoch/));
    assert.throws(() => applyRelease(state, decode(thief.bytes, net), 12, net), refusedAs('stale', /epoch/), 'not even in the resume\'s own block');
    // The true lock 0, signed again in epoch 2, goes in.
    const fixed = decode(await release(net, 0, [entry('alice', 500n * N)], { epoch: 2 }), net);
    state = applyRelease(at(state, 13), fixed, 13, net);
    assert.equal(state.next, 1n);
  });

  test('R23 five stolen keys can\'t time a resume to make a false batch pay: the resume restarts its wait', () => {
    // The thief's batch at 10 would pay at 40. Honest signers pause at 11. The thief resumes at 39, voiding nothing.
    let state = applyRelease(at(initialState(), 10), unsigned(net, 0, [entry('thief', 500_000n * N)]), 10, net, { verify: yes });
    state = applyControl(at(state, 11), unsignedControl(net, PAUSE, 0), 11, net, { verify: yes });
    state = applyControl(at(state, 39), unsignedControl(net, RESUME, 1, state.next), 39, net, { verify: yes });
    assert.equal(state.paused, false);
    assert.equal(state.pending[0].at, 39, 'its wait starts again at the resume');
    assert.deepEqual(startBlock(state, 40, bridge).credits, [], 'nothing pays at 40');
    assert.deepEqual(startBlock(state, 68, bridge).credits, [], 'nor before 69');
    // The honest signers have the whole wait to pause again, and do.
    state = applyControl(at(state, 41), unsignedControl(net, PAUSE, 2), 41, net, { verify: yes });
    assert.deepEqual(startBlock(state, 500, bridge).credits, [], 'paused: nothing pays');
  });

  test('R24 a signer set with a key used twice is refused', () => {
    const one = publicKeysOf(signerKeys(0));
    const base = Array.from({ length: 7 }, (_, i) => publicKeysOf(signerKeys(i)));
    assert.throws(() => testBridgeWith([one, ...base.slice(1, 6), one]), /share a key/);
    assert.throws(() => testBridgeWith([...base.slice(0, 6), { lattice: base[6].lattice, hash: one.hash }]), /share a key/);
    testBridgeWith(base);
  });

  test('R25 a block where nothing happens keeps the very same state (no copy kept per block)', () => {
    const quiet = at(initialState(), 5);
    assert.equal(startBlock(quiet, 6, bridge).state, quiet);
    const busy = applyRelease(quiet, unsigned(net, 0, two), 6, net, { verify: yes });
    const after = startBlock(busy, 7, bridge).state;
    assert.notEqual(after, busy, 'batches resets: a new state');
    assert.equal(startBlock(after, 8, bridge).state, after);
    assert.equal(startBlock(after, 36, bridge).credits.length, 2, 'and it still pays when due');
  });

  test('R26 /api/bridge/releases in one pass gives the same answer as checking every later resume', () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let run = 0; run < 200; run++) {
      const log = [];
      let next = 0n;
      for (let i = 0; i < 30; i++) {
        if (random() < 0.7) {
          const count = 1 + Math.floor(random() * 3);
          log.push({ kind: 'bridgeRelease', height: i, id: String(i), first: next, epoch: 0, signers: 31, entries: Array.from({ length: count }, () => ({ to: addr('x'), amount: 1n })) });
          next += BigInt(count);
        } else {
          const voidFrom = BigInt(Math.floor(random() * (Number(next) + 1)));
          log.push({ kind: 'bridgeControl', height: i, id: String(i), action: RESUME, sequence: i, voidFrom, signers: 31 });
          next = voidFrom;
        }
      }
      const state = { credited: BigInt(Math.floor(random() * 5)), next, paused: false };
      const fast = releasesView(log, state, { limit: 1000 });
      const naive = log.flatMap((item, i) => (item.kind !== 'bridgeRelease' ? [] : item.entries.map((e, j) => {
        const lock = item.first + BigInt(j);
        const voided = log.slice(i + 1).some(later => later.kind === 'bridgeControl' && later.action === RESUME && later.voidFrom <= lock);
        return voided ? 'voided' : lock < state.credited ? 'paid' : 'pending';
      })));
      assert.deepEqual(fast.batches.flatMap(batch => batch.entries.map(e => e.status)), naive);
    }
  });
});


describe("mainnet's signer set: 8 keys, 6 of 8", () => {
  test('R27 the team servers (0–4) alone can neither release nor resume; the separate machine (5–7) alone can only pause; with 3 of the team they release, even with 2 team servers down', async () => {
    // Mainnet's numbers (bridge/nostra-rule/mainnet-set.js; in the release, rules.js). check-release.mjs checks they agree.
    const [count, threshold, pause, resume] = [8, 6, 2, 6];
    const set = testNetwork(testBridge({ n: count, threshold, pause, resume }));
    const TEAM = [0, 1, 2, 3, 4];
    // A release must carry exactly 6 signatures: the team's 5 is the wrong size, so is the machine's 3.
    const byTeam = await release(set, 0, two, { by: TEAM });
    assert.throws(() => decode(byTeam, set), refusedAs('cheat', /size/));
    const byMachine = await release(set, 0, two, { by: [5, 6, 7] });
    assert.throws(() => decode(byMachine, set), refusedAs('cheat', /size/));
    // The machine's 3 keys + 3 team servers (2 team servers down): it applies, with every signature checked.
    const both = decode(await release(set, 0, two, { by: [0, 1, 2, 5, 6, 7] }), set);
    assert.ok(signaturesValid(both, set.bridge));
    let state = applyRelease(at(initialState(), 10, set), both, 10, set);
    assert.equal(state.next, 2n);
    // One key can't pause (one flaky signer never stops the bridge); the machine alone can (2 of its 3 keys).
    const alone = await control(set, PAUSE, 0, { by: [3] });
    assert.throws(() => decode(alone, set), refusedAs('cheat', /size/));
    state = applyControl(state, decode(await control(set, PAUSE, 0, { by: [6, 7] }), set), 11, set);
    assert.equal(state.paused, true);
    // The team's 5 keys can't resume (6 needed); the machine + 3 team servers can.
    const teamResume = await control(set, RESUME, 1, { by: TEAM, voidFrom: 2n });
    assert.throws(() => decode(teamResume, set), refusedAs('cheat', /size/));
    state = applyControl(state, decode(await control(set, RESUME, 1, { by: [2, 3, 4, 5, 6, 7], voidFrom: 2n }), set), 12, set);
    assert.equal(state.paused, false);
    // Any 2 team servers can pause too.
    state = applyControl(state, decode(await control(set, PAUSE, 2, { by: [0, 4] }), set), 13, set);
    assert.equal(state.paused, true);
  });
});

describe('1.2.0: a bridge that starts paused, from a first lock', () => {
  const paused = testNetwork(testBridge({ startPaused: true, firstLock: 40n }));
  const start = () => at(initialState(paused.bridge), 5, paused);

  test('R28 it starts paused at the first lock: nothing is released or paid, and a pause first is refused', () => {
    const state = start();
    assert.equal(state.paused, true);
    assert.equal(state.next, 40n);
    assert.equal(state.credited, 40n);
    assert.throws(() => applyRelease(state, unsigned(paused, 40, two), 5, paused, { verify: yes }), refusedAs('stale', /paused/));
    assert.throws(() => applyControl(state, unsignedControl(paused, PAUSE, 0), 5, paused, { verify: yes }), refusedAs('stale', /already paused/));
    assert.deepEqual(startBlock(state, 500, paused.bridge).credits, []);
    // Before `from` (H2), any bridge item is refused, the opening resume too.
    const later = testNetwork(testBridge({ from: 100, startPaused: true, firstLock: 40n }));
    assert.throws(() => applyControl(initialState(later.bridge), unsignedControl(later, RESUME, 0, 40n), 99, later, { verify: yes }), refusedAs('cheat', /not on yet/));
    assert.throws(() => applyRelease(initialState(later.bridge), unsigned(later, 40, two), 99, later, { verify: yes }), refusedAs('cheat', /not on yet/));
    applyControl(initialState(later.bridge), unsignedControl(later, RESUME, 0, 40n), 100, later, { verify: yes });
    // Without the two settings, the start of 1.1.0: open, from lock 0.
    assert.deepEqual([initialState(bridge).paused, initialState(bridge).next], [false, 0n]);
    assert.deepEqual(initialState(), initialState(bridge));
    assert.throws(() => testBridge({ startPaused: 'yes' }), /startPaused/);
    assert.throws(() => testBridge({ firstLock: -1n }), /firstLock/);
    assert.throws(() => testBridge({ firstLock: 3 }), /firstLock/);
  });

  test('R29 the opening resume sets where releases start: at the first lock or later, never below', () => {
    const state = start();
    assert.throws(() => applyControl(state, unsignedControl(paused, RESUME, 0, 39n), 6, paused, { verify: yes }), refusedAs('stale', /lock 40 or later/));
    const atFirst = applyControl(state, unsignedControl(paused, RESUME, 0, 40n), 6, paused, { verify: yes });
    assert.deepEqual([atFirst.paused, atFirst.next, atFirst.credited, atFirst.controls, atFirst.voided], [false, 40n, 40n, 1, 0n]);
    const later = applyControl(state, unsignedControl(paused, RESUME, 0, 57n), 6, paused, { verify: yes });
    assert.deepEqual([later.next, later.credited], [57n, 57n]);
    // Releases then go in lock order from there, and are paid after the wait.
    assert.throws(() => applyRelease(at(later, 7, paused), unsigned(paused, 40, two, 1), 7, paused, { verify: yes }), refusedAs('stale', /next lock to release is 57/));
    assert.throws(() => applyRelease(at(later, 7, paused), unsigned(paused, 58, two, 1), 7, paused, { verify: yes }), refusedAs('stale', /next lock to release is 57/));
    const released = applyRelease(at(later, 7, paused), unsigned(paused, 57, two, 1), 7, paused, { verify: yes });
    assert.equal(released.next, 59n);
    const paid = startBlock(released, 37, paused.bridge);
    assert.deepEqual(paid.credits.map(c => c.lock), [57n, 58n]);
    assert.equal(paid.state.credited, 59n);
    reserveHolds(paid.state, paused);
  });

  test('R30 after the opening, pauses and resumes are as in 1.1.0: a resume only voids pending locks', () => {
    let state = applyControl(start(), unsignedControl(paused, RESUME, 0, 50n), 6, paused, { verify: yes });
    state = applyRelease(at(state, 7, paused), unsigned(paused, 50, two, 1), 7, paused, { verify: yes });
    state = applyControl(state, unsignedControl(paused, PAUSE, 1), 8, paused, { verify: yes });
    assert.throws(() => applyControl(state, unsignedControl(paused, RESUME, 2, 53n), 9, paused, { verify: yes }), refusedAs('stale', /only void pending/));
    assert.throws(() => applyControl(state, unsignedControl(paused, RESUME, 2, 49n), 9, paused, { verify: yes }), refusedAs('stale', /only void pending/));
    state = applyControl(state, unsignedControl(paused, RESUME, 2, 51n), 9, paused, { verify: yes });
    assert.deepEqual([state.next, state.voided, state.controls], [51n, 50n * N, 3]);
    // On a bridge that started open (1.1.0), control 0 can't be a resume, and a later one can't skip locks.
    const open = at(initialState(bridge), 5);
    assert.throws(() => applyControl(open, unsignedControl(net, RESUME, 0, 9n), 5, net, { verify: yes }), refusedAs('stale', /not paused/));
    const pausedOpen = applyControl(open, unsignedControl(net, PAUSE, 0), 5, net, { verify: yes });
    assert.throws(() => applyControl(pausedOpen, unsignedControl(net, RESUME, 1, 9n), 6, net, { verify: yes }), refusedAs('stale', /only void pending/));
  });

  test('R31 the opening resume needs real signatures of the resume threshold, signed for this network', async () => {
    const resume = decode(await control(paused, RESUME, 0, { voidFrom: 44n }), paused);
    assert.ok(signaturesValid(resume, paused.bridge));
    const state = applyControl(start(), resume, 6, paused);
    assert.deepEqual([state.paused, state.next], [false, 44n]);
    // Signed for the same set on another vault (as 1.1.0's vault v1): refused.
    const elsewhere = testNetwork(testBridge({ startPaused: true, firstLock: 40n, source: { chainId: 46630n, vault: '0x2222222222222222222222222222222222222222' } }));
    const wrong = decode(await control(elsewhere, RESUME, 0, { voidFrom: 44n }), paused);
    assert.throws(() => applyControl(start(), wrong, 6, paused), refusedAs('cheat', /signatures/));
    // A release signed for the other vault: refused too, also once the bridge is open.
    const v1 = decode(await release(elsewhere, 44, two, { epoch: 1 }), paused);
    assert.throws(() => applyRelease(at(state, 7, paused), v1, 7, paused), refusedAs('cheat', /signatures/));
    assert.ok(signaturesValid(decode(await release(paused, 44, two, { epoch: 1 }), paused), paused.bridge));
  });
});

describe("1.2.0: mainnet's bridge", () => {
  // The dev form has no mainnet (its start is set by the release build): this runs in the release tree's suite.
  test('R32 the mainnet rule names vault v2, starts paused at its first lock, and keeps 1.1.0\'s signer set', { skip: !NETWORKS.mainnet && 'dev form: no mainnet' }, () => {
    const main = NETWORKS.mainnet.bridge;
    assert.equal(main.source.vault, '0x3f44b762c7aabcfbc766149102e111d9b61ca1fb');
    assert.equal(main.source.chainId, 4663n);
    assert.equal(main.startPaused, true);
    assert.equal(typeof main.firstLock, 'bigint');
    assert.equal(main.setId, '2894789e1c648e96e9520b5a2e4e76a6988ac129c9edc9f04814c7c674bf71e7');
    assert.deepEqual([main.signers.length, main.threshold, main.pause, main.resume, main.wait, main.window, main.limit], [8, 6, 2, 6, 30, 1440, 50_000_000n * COIN]);
    const state = initialState(main);
    assert.deepEqual([state.paused, state.next, state.credited], [true, main.firstLock, main.firstLock]);
    assert.ok(main.from < 17180, 'H2 comes before the RandomX switch');
    // RandomX stays as 1.1.0 set it.
    assert.deepEqual([NETWORKS.mainnet.randomx.from, NETWORKS.mainnet.randomx.startWork], [17180, 1_200_000n]);
  });
});
