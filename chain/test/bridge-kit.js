// Shared by the rule's tests. Every key comes from a fixed seed: worthless on purpose, never for real use.
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { COIN, ml_dsa65, slh_dsa_sha2_128s } from '../bridge-deps.js';
import { NETWORKS } from '../rules.js';
import {
  CONTROL, PAUSE, RESUME, controlMessage, decodeBridgeItem, encodeControl, encodeRelease, makeBridge, releaseMessage, signPart,
} from '../bridge.js';

export { COIN, PAUSE, RESUME };
export const N = COIN; // one N in units

const keys = new Map();
// Signer i's keys, from fixed seeds.
export function signerKeys(i, tag = 'signer') {
  const name = `${tag}-${i}`;
  if (!keys.has(name)) {
    const seed = (length, salt) => Uint8Array.from({ length }, (_, k) => (k * 31 + i * 7 + salt + tag.length) % 256);
    keys.set(name, { lattice: ml_dsa65.keygen(seed(32, 1)), hash: slh_dsa_sha2_128s.keygen(seed(48, 2)) });
  }
  return keys.get(name);
}
export const publicKeysOf = k => ({ lattice: k.lattice.publicKey, hash: k.hash.publicKey });

export const VAULT = '0x1111111111111111111111111111111111111111';
// A bridge section with the spec's numbers and 7 test signers, unless told otherwise.
export function testBridge({ n = 7, tag = 'signer', ...overrides } = {}) {
  return makeBridge({
    from: 1, signers: Array.from({ length: n }, (_, i) => publicKeysOf(signerKeys(i, tag))),
    source: { chainId: 46630n, vault: VAULT }, ...overrides,
  });
}

// The tests' quick network with mainnet's reserve and a bridge.
export function testNetwork(bridge = testBridge(), base = NETWORKS.instant) {
  return { ...base, reserve: 500_000_000n * COIN, bridge };
}

// A Nostra address from a name (not a real key).
export const addr = name => `0x${Array.from({ length: 32 }, (_, k) => ((name.charCodeAt(k % name.length) + k * 13) % 255) + 1).map(b => b.toString(16).padStart(2, '0')).join('')}`;

// ---- signing in parallel ----

let pool;
let jobs = 0;
const waiting = new Map();
function workers() {
  if (!pool) {
    const size = Math.max(1, Math.min(4, availableParallelism() - 2));
    pool = Array.from({ length: size }, () => {
      const worker = new Worker(new URL('./bridge-sign-worker.mjs', import.meta.url));
      worker.on('message', ({ id, error, lattice, hash }) => {
        const { resolve, reject, index } = waiting.get(id);
        waiting.delete(id);
        if (error) reject(new Error(error)); else resolve({ index, lattice, hash });
      });
      return worker;
    });
  }
  return pool;
}
export function stopSigning() {
  for (const worker of pool ?? []) worker.terminate();
  pool = undefined;
}

// Signature parts of signers `indexes` over `message`, signed in worker threads.
export function sign(message, indexes, tag = 'signer') {
  const all = workers();
  return Promise.all(indexes.map(index => new Promise((resolve, reject) => {
    const id = ++jobs;
    const k = signerKeys(index, tag);
    waiting.set(id, { resolve, reject, index });
    all[id % all.length].postMessage({ id, message, lattice: k.lattice.secretKey, hash: k.hash.secretKey });
  })));
}

export const FIRST_FIVE = [0, 1, 2, 3, 4];

// A release batch's bytes, signed by `by` (signers of `tag`, over `signedOn`'s domain unless told otherwise), in
// `epoch` (the chain's count of controls when it is signed; 0 before any pause).
export async function release(network, first, entries, { by = FIRST_FIVE, tag = 'signer', signedOn = network, epoch = 0 } = {}) {
  const batch = { first: BigInt(first), epoch, entries };
  return encodeRelease(batch, await sign(releaseMessage(signedOn, signedOn.bridge, batch), by, tag));
}
export async function control(network, action, sequence, { voidFrom = 0n, by, tag = 'signer' } = {}) {
  const signers = by ?? (action === PAUSE ? [5, 6] : FIRST_FIVE);
  const item = { action, sequence, voidFrom: BigInt(voidFrom) };
  return encodeControl(item, await sign(controlMessage(network, network.bridge, item), signers, tag));
}

// The same, decoded. With `unsigned`, the signatures are zero bytes: for state tests that inject `verify`.
export const decode = (bytes, network) => decodeBridgeItem(bytes, network);
export function unsigned(network, first, entries, epoch = 0, by = FIRST_FIVE) {
  const zero = { lattice: new Uint8Array(3309), hash: new Uint8Array(7856) };
  return decode(encodeRelease({ first: BigInt(first), epoch, entries }, by.map(index => ({ index, ...zero }))), network);
}
export function unsignedControl(network, action, sequence, voidFrom = 0n) {
  const zero = { lattice: new Uint8Array(3309), hash: new Uint8Array(7856) };
  const by = action === PAUSE ? [5, 6] : FIRST_FIVE;
  return decode(encodeControl({ action, sequence, voidFrom: BigInt(voidFrom) }, by.map(index => ({ index, ...zero }))), network);
}
export const yes = () => true; // `verify` for state tests: the signatures are tested on their own (R03–R09)

export const entry = (name, amount) => ({ to: addr(name), amount: BigInt(amount) });
export { CONTROL };
