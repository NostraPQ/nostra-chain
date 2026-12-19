// The bridge rule: how every Nostra node checks a release from the reserve. Spec: bridge/SPEC.md §5–§8.
//
// The bridge's way in: $NOSTRA locked in the vault on Robinhood Chain → N out of the reserve, 2 $NOSTRA = 1 N. The way
// back runs outside this rule (vault v2's bridge-outs): there is no form, state or function for it here.
//
// Two item kinds go in a block body after the payments' forms 1–4, and only on a network whose rules have a `bridge`
// section, from its height `from`:
//
//   5  release batch:  5 | first 8 | epoch 4 | count 2 | signers 1 | count × (to 32 | amount 8) | T × (ML-DSA 3309 | SLH-DSA 7856)
//   6  control:        6 | action 1 | sequence 4 | voidFrom 8 | signers 1 | k × (ML-DSA 3309 | SLH-DSA 7856)
//
// `signers` is a bitmap (bit i = signer i). Signatures come in increasing signer order. A release carries exactly T
// signature pairs; a pause exactly `pause`, a resume exactly `resume`. Numbers are big-endian.
//
// A release's `epoch` is the number of controls (pauses and resumes) the chain had when it was signed. It is signed,
// and a release is taken only in its own epoch, so after a resume no batch signed before it can come back.
//
// The state is a frozen object. Every function returns a new one and never changes the old, so a node keeps the
// state before each block and a reorg puts it back as it was.
import {
  Refused, concat, decodeAddress, encodeAddress, fromHex, fromNumber, genesisOf, ml_dsa65, reserveOf, sha256,
  slh_dsa_sha2_128s, text, toHex, toNumber,
} from './bridge-deps.js';

// rules.js's COIN, written out here: the node's rules.js imports this file to set mainnet's bridge, so nothing from
// rules.js may be read while this file loads (genesisOf and reserveOf are only used later, inside functions).
const COIN = 100_000_000n;

export const RELEASE = 5;
export const CONTROL = 6;
export const PAUSE = 1;
export const RESUME = 2;
export const LATTICE_KEY = 1952;
export const HASH_KEY = 32;
export const LATTICE_SIGNATURE = 3309;
export const HASH_SIGNATURE = 7856;
export const PAIR = LATTICE_SIGNATURE + HASH_SIGNATURE; // 11,165 bytes: one signer's two signatures
export const ENTRY = 40; // to 32 | amount 8
export const RELEASE_HEAD = 16; // version 1 | first 8 | epoch 4 | count 2 | signers 1
export const CONTROL_HEAD = 15; // version 1 | action 1 | sequence 4 | voidFrom 8 | signers 1

// The numbers of bridge/SPEC.md §3. A network's `bridge` section may change any of them (the tests do).
export const DEFAULTS = Object.freeze({
  threshold: 5,
  pause: 2,
  resume: 5,
  wait: 30,
  window: 1440,
  limit: 50_000_000n * COIN,
  maxBatch: 256,
  perBlock: 4,
  minAmount: 50n * COIN, // the vault's MIN_LOCK, 100 $NOSTRA
  maxAmount: 500_000n * COIN, // the vault's MAX_LOCK, 1,000,000 $NOSTRA
  closeHeight: null, // no end, as the public pages say. A 2-year end would be `from + 1_051_200`
  // From 1.2.0. `startPaused`: the rule starts paused at `from`, so nothing can be released until a resume is in a block;
  // a network whose older nodes don't know the rule yet opens only when most of its miners run the new one.
  // `firstLock`: the first lock the rule may release (`next` and `credited` start there), so locks paid another way
  // before the rule (the interim service) are never paid again. The opening resume (control 0 of a bridge that started
  // paused) may move the start higher: its `voidFrom`, at least `firstLock`, becomes `next` and `credited`.
  startPaused: false,
  firstLock: 0n,
});

// A Robinhood vault's amount in token units (18 decimals) for an amount in N units (8 decimals): 2 tokens per N.
export const TOKEN_UNITS_PER_N_UNIT = 20_000_000_000n;

const fail = (message, kind) => Object.assign(new Refused(message, { cheat: kind === 'cheat' }), { bridge: kind });
// `stale`: honest but too late or too early (another batch got there first, the window is full). `cheat`: no honest
// node would send it. In a block, both make the block invalid.
const stale = message => fail(message, 'stale');
const cheat = message => fail(message, 'cheat');

const popcount = bits => { let count = 0; for (let b = bits; b; b >>= 1) count += b & 1; return count; };
const indexes = bits => Array.from({ length: 8 }, (_, i) => i).filter(i => (bits >> i) & 1);

// Checks a network's `bridge` section and fills in what it leaves out. Throws on anything that would make the rule
// unsafe: a release threshold that isn't a majority, or a pause the honest signers left over couldn't reach.
export function makeBridge(options) {
  const bridge = { ...DEFAULTS, ...options };
  const { signers, threshold, pause, resume, source } = bridge;
  if (!Array.isArray(signers) || signers.length < 1 || signers.length > 8) throw new Error('A bridge has 1 to 8 signers.');
  for (const signer of signers) {
    if (signer.lattice?.length !== LATTICE_KEY || signer.hash?.length !== HASH_KEY) throw new Error('Each signer has an ML-DSA-65 key (1952 bytes) and an SLH-DSA key (32 bytes).');
  }
  const n = signers.length;
  const keys = signers.flatMap(signer => [toHex(signer.lattice), toHex(signer.hash)]);
  if (new Set(keys).size !== keys.length) throw new Error('Two signers share a key: each signer needs keys of its own.');
  if (!Number.isInteger(threshold) || 2 * threshold <= n || threshold > n) throw new Error('The release threshold must be more than half the signers.');
  if (!Number.isInteger(pause) || pause < 1 || pause > n - threshold + (n === threshold ? 1 : 0)) throw new Error('The pause threshold must be reachable by the signers left when `threshold` of them are bad.');
  if (!Number.isInteger(resume) || resume < threshold || resume > n) throw new Error('Resuming needs at least the release threshold.');
  if (!Number.isInteger(bridge.from) || bridge.from < 1) throw new Error('A bridge starts at a block height of 1 or more.');
  if (!(typeof source?.chainId === 'bigint') || !/^0x[0-9a-f]{40}$/.test(source?.vault ?? '')) throw new Error('The source is { chainId: BigInt, vault: lowercase 0x + 40 hex }.');
  for (const key of ['limit', 'minAmount', 'maxAmount']) if (typeof bridge[key] !== 'bigint' || bridge[key] <= 0n) throw new Error(`${key} must be a positive BigInt.`);
  if (bridge.minAmount > bridge.maxAmount || bridge.maxAmount > bridge.limit) throw new Error('minAmount ≤ maxAmount ≤ limit.');
  for (const key of ['wait', 'window', 'maxBatch', 'perBlock']) if (!Number.isInteger(bridge[key]) || bridge[key] < 1) throw new Error(`${key} must be a whole number of 1 or more.`);
  if (bridge.maxBatch > DEFAULTS.maxBatch) throw new Error(`maxBatch is at most ${DEFAULTS.maxBatch}, so an item always fits a message (MAX_ITEM_SIZE).`);
  if (bridge.closeHeight !== null && (!Number.isInteger(bridge.closeHeight) || bridge.closeHeight < bridge.from)) throw new Error('closeHeight is null or a height after `from`.');
  if (typeof bridge.startPaused !== 'boolean') throw new Error('startPaused is true or false.');
  if (typeof bridge.firstLock !== 'bigint' || bridge.firstLock < 0n || bridge.firstLock >= 2n ** 64n) throw new Error('firstLock is a BigInt from 0 below 2^64.');
  bridge.setId = toHex(sha256(concat(
    text('Nostra bridge signers v1\n'), Uint8Array.of(threshold, pause, resume, n),
    ...signers.flatMap(signer => [signer.lattice, signer.hash]),
  )));
  return Object.freeze(bridge);
}

// What every signature covers besides its own fields: the Nostra network, the signer set, and where locks come from.
export const domainOf = (network, bridge) => concat(
  text(`${network.name}\n`), fromHex(genesisOf(network), 32), fromHex(bridge.setId, 32),
  fromNumber(bridge.source.chainId, 8), fromHex(bridge.source.vault.slice(2), 20),
);

const entryBytes = entries => concat(...entries.map(({ to, amount }) => concat(decodeAddress(to), fromNumber(amount, 8))));
export const releaseMessage = (network, bridge, { first, epoch, entries }) => concat(
  text('Nostra bridge release v2\n'), domainOf(network, bridge), fromNumber(epoch, 4), fromNumber(first, 8), fromNumber(entries.length, 2), entryBytes(entries),
);
export const controlMessage = (network, bridge, { action, sequence, voidFrom }) => concat(
  text('Nostra bridge control v1\n'), domainOf(network, bridge), Uint8Array.of(action), fromNumber(sequence, 4), fromNumber(voidFrom, 8),
);

// How many signature pairs a control of this action carries.
const controlSigners = (bridge, action) => (action === PAUSE ? bridge.pause : action === RESUME ? bridge.resume : undefined);

// The size of the bridge item starting at `at`, or undefined if it can't be one on this network.
export function bridgeSizeAt(body, at, network) {
  const bridge = network?.bridge;
  if (!bridge) return undefined;
  if (body[at] === RELEASE) {
    if (at + RELEASE_HEAD > body.length) return undefined;
    const count = Number(toNumber(body.subarray(at + 13, at + 15)));
    if (count < 1 || count > bridge.maxBatch) return undefined;
    return RELEASE_HEAD + ENTRY * count + bridge.threshold * PAIR;
  }
  if (body[at] === CONTROL) {
    if (at + 2 > body.length) return undefined;
    const pairs = controlSigners(bridge, body[at + 1]);
    return pairs === undefined ? undefined : CONTROL_HEAD + pairs * PAIR;
  }
  return undefined;
}

function signaturesFrom(bytes, at, bits, need, bridge) {
  if (bits >> bridge.signers.length) throw cheat('A bridge item names a signer that is not in the set.');
  if (popcount(bits) !== need) throw cheat(`A bridge item must carry exactly ${need} signers.`);
  return indexes(bits).map((index, i) => {
    const start = at + i * PAIR;
    return { index, lattice: bytes.subarray(start, start + LATTICE_SIGNATURE), hash: bytes.subarray(start + LATTICE_SIGNATURE, start + PAIR) };
  });
}

// Reads one bridge item. Throws Refused (cheat) if its bytes can't be a valid item. Checks no signature yet.
export function decodeBridgeItem(bytes, network) {
  const bridge = network?.bridge;
  if (!bridge) throw cheat('This network has no bridge.');
  if (bridgeSizeAt(bytes, 0, network) !== bytes.length) throw cheat('This bridge item has the wrong size.');
  if (bytes[0] === RELEASE) {
    const first = toNumber(bytes.subarray(1, 9));
    const epoch = Number(toNumber(bytes.subarray(9, 13)));
    const count = Number(toNumber(bytes.subarray(13, 15)));
    const bits = bytes[15];
    const entries = [];
    for (let i = 0; i < count; i++) {
      const at = RELEASE_HEAD + i * ENTRY;
      entries.push({ to: encodeAddress(bytes.subarray(at, at + 32)), amount: toNumber(bytes.subarray(at + 32, at + 40)) });
    }
    const signatures = signaturesFrom(bytes, RELEASE_HEAD + count * ENTRY, bits, bridge.threshold, bridge);
    const message = releaseMessage(network, bridge, { first, epoch, entries });
    return {
      kind: 'bridgeRelease', version: RELEASE, bytes, first, epoch, count, signers: bits, entries, signatures, message,
      total: entries.reduce((sum, entry) => sum + entry.amount, 0n),
      // The same batch signed by other signers has the same id: the signatures are left out.
      id: toHex(sha256(message)), fee: 0n, amount: 0n,
    };
  }
  const action = bytes[1];
  const sequence = Number(toNumber(bytes.subarray(2, 6)));
  const voidFrom = toNumber(bytes.subarray(6, 14));
  const bits = bytes[14];
  const signatures = signaturesFrom(bytes, CONTROL_HEAD, bits, controlSigners(bridge, action), bridge);
  if (action === PAUSE && voidFrom !== 0n) throw cheat('A pause voids nothing: its voidFrom is 0.');
  const message = controlMessage(network, bridge, { action, sequence, voidFrom });
  return {
    kind: 'bridgeControl', version: CONTROL, bytes, action, sequence, voidFrom, signers: bits, signatures, message,
    id: toHex(sha256(message)), fee: 0n, amount: 0n,
  };
}

const valid = check => { try { return check() === true; } catch { return false; } };
// True only if every signer named signed the item's message with both keys.
export function signaturesValid(item, bridge) {
  return item.signatures.every(({ index, lattice, hash }) => {
    const key = bridge.signers[index];
    return valid(() => ml_dsa65.verify(lattice, item.message, key.lattice)) && valid(() => slh_dsa_sha2_128s.verify(hash, item.message, key.hash));
  });
}

// ---- the state ----

// `bridge` (from 1.2.0): a network's bridge section, for `firstLock` and `startPaused`. Without one, the 1.1.0 start.
export const initialState = bridge => Object.freeze({
  next: bridge?.firstLock ?? 0n, credited: bridge?.firstLock ?? 0n, pending: Object.freeze([]), claimed: 0n, pendingAmount: 0n, voided: 0n,
  paused: bridge?.startPaused ?? false, controls: 0, recent: Object.freeze([]), batches: 0, // `batches`: in the block being applied
});

const freeze = state => Object.freeze({ ...state, pending: Object.freeze(state.pending), recent: Object.freeze(state.recent) });
export const reserveLeft = (state, network) => reserveOf(network) - state.claimed - state.pendingAmount;
// N released in blocks height − window + 1 … height (voided releases still count).
export const windowUsed = (state, height, bridge) => state.recent.reduce((sum, r) => (r.height > height - bridge.window ? sum + r.amount : sum), 0n);

// Runs first in every block at or above `from`: pays every pending batch whose wait is over, oldest first, unless the
// bridge is paused. Returns the new state and the credits [{ to, amount, lock }] for the node to add to balances.
export function startBlock(state, height, bridge) {
  const credits = [];
  let { credited, claimed, pendingAmount } = state;
  let pending = state.pending;
  if (!state.paused) {
    let due = 0;
    while (due < pending.length && pending[due].at + bridge.wait <= height) {
      const batch = pending[due++];
      batch.entries.forEach((entry, i) => credits.push({ to: entry.to, amount: entry.amount, lock: batch.first + BigInt(i) }));
      credited = batch.first + BigInt(batch.entries.length);
      claimed += batch.total;
      pendingAmount -= batch.total;
    }
    pending = pending.slice(due);
  }
  // Releases older than the window no longer count against the limit.
  const recent = state.recent.filter(r => r.height > height - bridge.window);
  // Nothing changed: the same object, so a node keeps no copy of it for this block.
  if (!credits.length && recent.length === state.recent.length && state.batches === 0) return { state, credits };
  return { state: freeze({ ...state, credited, claimed, pendingAmount, pending, recent, batches: 0 }), credits };
}

// The checks that cost nothing, in the order of SPEC §6, then the signatures (`verify`, so tests can count them).
export function applyRelease(state, item, height, network, { verify = signaturesValid } = {}) {
  const { bridge } = network;
  if (height < bridge.from) throw cheat('The bridge is not on yet at this height.');
  if (bridge.closeHeight !== null && height > bridge.closeHeight) throw stale('The bridge has closed.');
  if (state.paused) throw stale('The bridge is paused.');
  if (item.epoch !== state.controls) throw stale(`This batch was signed in epoch ${item.epoch}; the bridge is in epoch ${state.controls}.`);
  if (item.first !== state.next) throw stale(`The next lock to release is ${state.next}, not ${item.first}.`);
  if (state.batches >= bridge.perBlock) throw stale(`A block takes at most ${bridge.perBlock} release batches.`);
  for (const { to, amount } of item.entries) {
    if (amount < bridge.minAmount || amount > bridge.maxAmount) throw cheat('A release entry is outside the lock limits.');
    if (/^0x0{24}/.test(to)) throw cheat('A release entry pays an address the vault would refuse.');
  }
  const used = windowUsed(state, height, bridge);
  if (used + item.total > bridge.limit) throw stale(`The daily limit is full: ${used} of ${bridge.limit} used in the last ${bridge.window} blocks.`);
  if (item.total > reserveLeft(state, network)) throw stale('The reserve has too little left for this batch.');
  if (!verify(item, bridge)) throw cheat('A release batch does not have valid signatures from the signers it names.');
  const last = state.recent.at(-1);
  const recent = last?.height === height
    ? [...state.recent.slice(0, -1), { height, amount: last.amount + item.total }]
    : [...state.recent, { height, amount: item.total }];
  const batch = Object.freeze({ first: item.first, entries: Object.freeze(item.entries.map(e => Object.freeze({ ...e }))), total: item.total, at: height, id: item.id });
  return freeze({
    ...state, next: state.next + BigInt(item.count), pending: [...state.pending, batch],
    pendingAmount: state.pendingAmount + item.total, recent, batches: state.batches + 1,
  });
}

export function applyControl(state, item, height, network, { verify = signaturesValid } = {}) {
  const { bridge } = network;
  if (height < bridge.from) throw cheat('The bridge is not on yet at this height.');
  if (item.sequence !== state.controls) throw stale(`The next control is number ${state.controls}, not ${item.sequence}.`);
  if (item.action === PAUSE && state.paused) throw stale('The bridge is already paused.');
  if (item.action === RESUME && !state.paused) throw stale('The bridge is not paused.');
  // Stale, not cheat: whether voidFrom is in range depends on the node's chain, and an honest peer on another branch
  // may pass it on. In a block it still makes the block invalid.
  // The opening resume (1.2.0): control 0 of a bridge that started paused. Nothing was released yet, so nothing is
  // pending, and its `voidFrom` (at least the first lock) is where releases start.
  const opening = item.action === RESUME && bridge.startPaused && state.controls === 0;
  if (opening && item.voidFrom < state.next) throw stale(`The opening resume starts at lock ${state.next} or later.`);
  if (item.action === RESUME && !opening && (item.voidFrom < state.credited || item.voidFrom > state.next)) throw stale('A resume can only void pending locks.');
  if (!verify(item, bridge)) throw cheat('A control does not have valid signatures from the signers it names.');
  if (item.action === PAUSE) return freeze({ ...state, paused: true, controls: state.controls + 1 });
  if (opening) return freeze({ ...state, next: item.voidFrom, credited: item.voidFrom, paused: false, controls: 1 });
  // Resume: every pending entry from lock `voidFrom` on goes back to the reserve, and is released again later (in the
  // new epoch). Every batch it keeps waits the full `wait` again from this block: a resume can't make anything pay
  // sooner, so after any resume the honest signers have the whole wait to pause again (even if the resume was signed
  // with stolen keys).
  let voided = 0n;
  const pending = [];
  for (const batch of state.pending) {
    const end = batch.first + BigInt(batch.entries.length);
    if (end <= item.voidFrom) { pending.push(Object.freeze({ ...batch, at: height })); continue; }
    const keep = batch.first >= item.voidFrom ? 0 : Number(item.voidFrom - batch.first);
    const kept = batch.entries.slice(0, keep);
    voided += batch.entries.slice(keep).reduce((sum, entry) => sum + entry.amount, 0n);
    if (kept.length) pending.push(Object.freeze({ ...batch, at: height, entries: Object.freeze(kept), total: kept.reduce((sum, entry) => sum + entry.amount, 0n) }));
  }
  return freeze({
    ...state, pending, pendingAmount: state.pendingAmount - voided, voided: state.voided + voided,
    next: item.voidFrom, paused: false, controls: state.controls + 1,
  });
}

// For /api/bridge and /api/supply.
export function bridgeView(state, height, network) {
  const { bridge } = network;
  const n = value => String(value);
  return {
    height, // the tip
    active: height + 1 >= bridge.from && (bridge.closeHeight === null || height + 1 <= bridge.closeHeight), // for the next block
    from: bridge.from, closeHeight: bridge.closeHeight, setId: bridge.setId,
    signers: bridge.signers.map(signer => toHex(sha256(concat(signer.lattice, signer.hash)))),
    threshold: bridge.threshold, pause: bridge.pause, resume: bridge.resume,
    source: { chainId: n(bridge.source.chainId), vault: bridge.source.vault },
    startPaused: bridge.startPaused, firstLock: n(bridge.firstLock), // from 1.2.0
    wait: bridge.wait, next: n(state.next), credited: n(state.credited), paused: state.paused, controls: state.controls,
    window: { blocks: bridge.window, limit: n(bridge.limit), used: n(windowUsed(state, height + 1, bridge)) },
    reserve: reserveView(state, network),
    pending: state.pending.map(batch => ({ first: n(batch.first), count: batch.entries.length, total: n(batch.total), at: batch.at, paysAt: batch.at + bridge.wait, id: batch.id })),
  };
}
export const reserveView = (state, network) => ({
  set: String(reserveOf(network)), claimed: String(state.claimed), pending: String(state.pendingAmount),
  left: String(reserveLeft(state, network)), voided: String(state.voided),
});

// What a node keeps of each bridge item in its chain: no signatures, no block bytes.
export const slimItem = (item, height) => (item.kind === 'bridgeRelease'
  ? { kind: item.kind, height, id: item.id, first: item.first, epoch: item.epoch, signers: item.signers, entries: item.entries.map(({ to, amount }) => ({ to, amount })) }
  : { kind: item.kind, height, id: item.id, action: item.action, sequence: item.sequence, voidFrom: item.voidFrom, signers: item.signers });

// For /api/bridge/releases: every batch in the chain from lock `from` on, each entry paid, pending or voided, and
// every control. `log` is the node's list of slim items, oldest first.
export function releasesView(log, state, { from = 0n, limit = 100 } = {}) {
  // A resume voids the pending entries from its voidFrom on (pending entries are never below `credited`). So an entry
  // is voided if any later resume has voidFrom ≤ its lock: the lowest voidFrom after each item, found in one pass back.
  const lowestVoidAfter = new Array(log.length);
  let lowest = null;
  for (let i = log.length - 1; i >= 0; i--) {
    lowestVoidAfter[i] = lowest;
    const item = log[i];
    if (item.kind === 'bridgeControl' && item.action === RESUME && (lowest === null || item.voidFrom < lowest)) lowest = item.voidFrom;
  }
  const batches = [];
  log.forEach((item, i) => {
    if (item.kind !== 'bridgeRelease' || batches.length >= limit) return;
    if (item.first + BigInt(item.entries.length) <= from) return;
    const voidFrom = lowestVoidAfter[i];
    batches.push({
      height: item.height, id: item.id, first: String(item.first), epoch: item.epoch, count: item.entries.length, signers: indexes(item.signers),
      entries: item.entries.map(({ to, amount }, j) => {
        const lock = item.first + BigInt(j);
        const status = voidFrom !== null && voidFrom <= lock ? 'voided' : lock < state.credited ? 'paid' : 'pending';
        return { lock: String(lock), to, amount: String(amount), status };
      }),
    });
  });
  const controls = log.filter(item => item.kind === 'bridgeControl').map(item => ({
    height: item.height, id: item.id, action: item.action === PAUSE ? 'pause' : 'resume', sequence: item.sequence,
    voidFrom: String(item.voidFrom), signers: indexes(item.signers),
  }));
  return { credited: String(state.credited), next: String(state.next), paused: state.paused, batches, controls };
}

// The largest bridge item any network can have: 256 locks and 8 signature pairs. For message size limits.
export const MAX_ITEM_SIZE = RELEASE_HEAD + ENTRY * DEFAULTS.maxBatch + 8 * PAIR;

// ---- signing (signers and tests) ----

// One signer's two signatures over a message. `keys` = { lattice: { secretKey }, hash: { secretKey } }.
export const signPart = (keys, index, message) => ({
  index, lattice: ml_dsa65.sign(message, keys.lattice.secretKey), hash: slh_dsa_sha2_128s.sign(message, keys.hash.secretKey),
});

// start | signers bitmap | middle | the signature pairs in increasing signer order.
function assemble(start, middle, parts) {
  const sorted = [...parts].sort((a, b) => a.index - b.index);
  if (new Set(sorted.map(part => part.index)).size !== sorted.length) throw new Error('Each signer once.');
  const bits = sorted.reduce((sum, part) => sum | (1 << part.index), 0);
  return concat(start, Uint8Array.of(bits), middle, ...sorted.flatMap(part => [part.lattice, part.hash]));
}

// The bytes of a release batch from its entries and signature parts (each part from signPart over releaseMessage).
export const encodeRelease = ({ first, epoch, entries }, parts) =>
  assemble(concat(Uint8Array.of(RELEASE), fromNumber(first, 8), fromNumber(epoch, 4), fromNumber(entries.length, 2)), entryBytes(entries), parts);

export const encodeControl = ({ action, sequence, voidFrom = 0n }, parts) =>
  assemble(concat(Uint8Array.of(CONTROL, action), fromNumber(sequence, 4), fromNumber(voidFrom, 8)), new Uint8Array(0), parts);

// N units for a vault amount (token units), or null if it is not a whole number of N units.
export const nUnitsOf = tokenAmount => (tokenAmount % TOKEN_UNITS_PER_N_UNIT === 0n ? tokenAmount / TOKEN_UNITS_PER_N_UNIT : null);
