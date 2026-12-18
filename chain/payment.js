// Payments and key changes: their one valid byte form, their two signatures, and the checks that need no blockchain.
// Every field has a fixed size, and the first byte says which form it is, so there is only one way to write each.
// Works in a browser too.
//
// 1  payment, keys included:     version | ML-DSA key 1952 | SLH-DSA key 32 | to 32 | amount 8 | fee 8 | counter 8 | expires 4
// 2  payment, keys on chain:     version | from 32 | to 32 | amount 8 | fee 8 | counter 8 | expires 4
// 3  key change, keys on chain:  version | from 32 | generation 4 | new ML-DSA key 1952 | new SLH-DSA key 32 | fee 8 | counter 8 | expires 4
// 4  key change, keys included:  version | ML-DSA key 1952 | SLH-DSA key 32 | generation 4 | new ML-DSA key | new SLH-DSA key | fee 8 | counter 8 | expires 4
//    then, for every form:       ML-DSA signature 3309 | SLH-DSA signature 7856
//
// `expires` is the last block height it may go into (0: never expires). Both signatures cover a label, the network
// name and its genesis id, which commits to every consensus setting, so nothing signed works on another network.
//
// Forms 1 and 4 carry the keys, so the address is their fingerprint. Forms 2 and 3 name the address, and nodes check
// the signatures against the keys the chain keeps for it. An account's first payment stores its keys, and a key
// change replaces them while the address stays the same.
import { sha256 } from '../vendor/hashes/sha2.js';
import { ml_dsa65 } from '../vendor/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '../vendor/post-quantum/slh-dsa.js';
import { decodeAddress, encodeAddress } from './address.js';
import { concat, fromHex, fromNumber, text, toHex, toNumber } from './bytes.js';
import { Refused } from './refused.js';
import { genesisOf } from './rules.js';
import { bridgeSizeAt, decodeBridgeItem } from './bridge.js';

const LATTICE_KEY = 1952;
const HASH_KEY = 32;
const SIGNATURES = { latticeSignature: 3309, hashSignature: 7856 };
const keys = { latticeKey: LATTICE_KEY, hashKey: HASH_KEY };
const newKeys = { newLatticeKey: LATTICE_KEY, newHashKey: HASH_KEY };
const ends = { fee: 8, nonce: 8, expires: 4 };

export const FORMS = {
  1: { kind: 'payment', label: 'Nostra payment v1', fields: { version: 1, ...keys, to: 32, amount: 8, ...ends } },
  2: { kind: 'payment', label: 'Nostra payment v2', fields: { version: 1, from: 32, to: 32, amount: 8, ...ends } },
  3: { kind: 'keyChange', label: 'Nostra key change v1', fields: { version: 1, from: 32, generation: 4, ...newKeys, ...ends } },
  4: { kind: 'keyChange', label: 'Nostra key change v1', fields: { version: 1, ...keys, generation: 4, ...newKeys, ...ends } },
};
for (const form of Object.values(FORMS)) {
  form.signed = Object.values(form.fields).reduce((sum, size) => sum + size);
  form.size = form.signed + SIGNATURES.latticeSignature + SIGNATURES.hashSignature;
}

export const PAYMENT_SIZE = FORMS[1].size; // 13,210 bytes, keys included
export const SIGNED_SIZE = FORMS[1].signed;
export const SHORT_PAYMENT_SIZE = FORMS[2].size; // 11,258 bytes, keys on chain
export const MAX_PAYMENT_SIZE = Math.max(...Object.values(FORMS).map(form => form.size));
export const MIN_PAYMENT_SIZE = Math.min(...Object.values(FORMS).map(form => form.size));
export const sizeOf = version => (Object.hasOwn(FORMS, version) ? FORMS[version].size : undefined);
// The size of whatever starts at `at` in a block body: a payment (forms 1–4) or, on a network with a bridge, a
// bridge item (forms 5 and 6, whose size depends on their count of locks or their action).
export const sizeAt = (body, at, network) => sizeOf(body[at]) ?? bridgeSizeAt(body, at, network);

export function createKeys(latticeSeed, hashSeed) {
  return { lattice: ml_dsa65.keygen(latticeSeed), hash: slh_dsa_sha2_128s.keygen(hashSeed) };
}

export const addressOf = (latticeKey, hashKey) => encodeAddress(sha256(concat(text('Nostra address v1\n'), latticeKey, hashKey)));
export const keysAddress = keys => addressOf(keys.lattice.publicKey, keys.hash.publicKey);

// Both signatures cover all of this. The label and network name stop a signature being used elsewhere.
const message = (label, signed, network) => concat(text(`${label}\n${network.name}\n`), fromHex(genesisOf(network), 32), signed);
// The exact bytes both signatures of `bytes` cover.
export const messageOf = (bytes, network) => message(FORMS[bytes[0]].label, bytes.subarray(0, FORMS[bytes[0]].signed), network);

function sign(keys, version, parts, network) {
  const { label, fields } = FORMS[version];
  const signed = concat(...Object.keys(fields).map(name => parts[name]));
  const covered = message(label, signed, network);
  return concat(signed, ml_dsa65.sign(covered, keys.lattice.secretKey), slh_dsa_sha2_128s.sign(covered, keys.hash.secretKey));
}
const own = keys => ({ latticeKey: keys.lattice.publicKey, hashKey: keys.hash.publicKey });

// Without `from`, the payment carries both public keys (form 1): needed for an account's first payment.
// With `from`, it leaves them out (form 2): for an account whose keys the chain already keeps, or after a key change.
// `expires` is the last block it may go into, or 0 for never.
export function signPayment(keys, { to, amount, fee, nonce, from, expires = 0 }, network) {
  if (BigInt(amount) === 0n) throw new Refused('The amount must be more than zero.');
  const common = { to: decodeAddress(to), amount: fromNumber(amount, 8), fee: fromNumber(fee, 8), nonce: fromNumber(nonce, 8), expires: fromNumber(expires, 4) };
  return from === undefined
    ? sign(keys, 1, { version: [1], ...own(keys), ...common }, network)
    : sign(keys, 2, { version: [2], from: decodeAddress(from), ...common }, network);
}

// Swaps both keys for `next`, signed by both current keys. `generation` counts the key changes made before this one.
// Without `from`, it carries the current keys (form 4), for an account that never paid and is on its first keys.
export function signKeyChange(keys, { next, generation = 0, fee, nonce, from, expires = 0 }, network) {
  const common = {
    generation: fromNumber(generation, 4), newLatticeKey: next.lattice.publicKey, newHashKey: next.hash.publicKey,
    fee: fromNumber(fee, 8), nonce: fromNumber(nonce, 8), expires: fromNumber(expires, 4),
  };
  if (from === undefined && generation !== 0) throw new Refused('After a key change, the address must be named.');
  return from === undefined
    ? sign(keys, 4, { version: [4], ...own(keys), ...common }, network)
    : sign(keys, 3, { version: [3], from: decodeAddress(from), ...common }, network);
}

export function decodePayment(bytes, network) {
  const wrong = reason => new Refused(reason, { cheat: true });
  const version = bytes[0];
  if (!Object.hasOwn(FORMS, version)) throw wrong(bytes.length ? 'This payment has an unknown version.' : 'This payment has the wrong size.');
  const form = FORMS[version];
  if (bytes.length !== form.size) throw wrong(`This kind of payment has a size of exactly ${form.size} bytes.`);
  const part = {};
  let at = 0;
  for (const [name, size] of Object.entries({ ...form.fields, ...SIGNATURES })) part[name] = bytes.subarray(at, (at += size));
  const from = part.from ? encodeAddress(part.from) : addressOf(part.latticeKey, part.hashKey);
  const payment = {
    bytes,
    version,
    kind: form.kind,
    label: form.label,
    signedSize: form.signed,
    // Leaves out the signatures, so signing the same payment again gives the same id.
    id: toHex(sha256(message(form.label, bytes.subarray(0, form.signed), network))),
    from,
    to: part.to ? encodeAddress(part.to) : from, // a key change stays with its own account
    amount: part.amount ? toNumber(part.amount) : 0n,
    fee: toNumber(part.fee),
    nonce: toNumber(part.nonce),
    expires: Number(toNumber(part.expires)), // the last block it may go into, or 0 for never
    latticeKey: part.latticeKey, // only in forms 1 and 4
    hashKey: part.hashKey,
    latticeSignature: part.latticeSignature,
    hashSignature: part.hashSignature,
  };
  if (form.kind === 'payment' && payment.amount === 0n) throw wrong('The amount must be more than zero.');
  if (form.kind === 'keyChange') {
    payment.generation = Number(toNumber(part.generation));
    payment.newLatticeKey = part.newLatticeKey;
    payment.newHashKey = part.newHashKey;
    if (version === 4 && payment.generation !== 0) throw wrong('A key change that carries its keys must be the first one.');
    if (sameKeys({ lattice: part.newLatticeKey, hash: part.newHashKey }, carried(payment) ?? {})) throw wrong('A key change must bring new keys.');
  }
  return payment;
}

// The public keys a payment carries itself, or undefined if the chain keeps them.
export const carried = payment => (payment.latticeKey ? { lattice: payment.latticeKey, hash: payment.hashKey } : undefined);

const equal = (a, b) => a?.length === b?.length && a.every((byte, i) => byte === b[i]);
export const sameKeys = (a, b) => equal(a.lattice, b.lattice) && equal(a.hash, b.hash);

const valid = check => {
  try {
    return check() === true;
  } catch {
    return false; // the library throws on some malformed keys
  }
};
const covers = (payment, network) => message(payment.label, payment.bytes.subarray(0, payment.signedSize), network);
// `keys` are { lattice, hash } public keys. Forms 1 and 4 bring their own; for 2 and 3, pass the keys the chain keeps.
export const checkLattice = (payment, network, keys = carried(payment)) =>
  valid(() => ml_dsa65.verify(payment.latticeSignature, covers(payment, network), keys.lattice));
export const checkHash = (payment, network, keys = carried(payment)) =>
  valid(() => slh_dsa_sha2_128s.verify(payment.hashSignature, covers(payment, network), keys.hash));

// True only if both signatures are valid. There is no other way to allow a payment.
export const checkSignatures = (payment, network, keys) => checkLattice(payment, network, keys) && checkHash(payment, network, keys);

// Reads the payments in a block body, one after another.
export function decodePayments(body, network) {
  const payments = [];
  for (let at = 0; at < body.length;) {
    const size = sizeAt(body, at, network);
    if (!size || at + size > body.length) throw new Refused('A payment in this block has an unknown version or the wrong size.', { cheat: true });
    const bytes = body.subarray(at, at + size);
    payments.push(sizeOf(body[at]) ? decodePayment(bytes, network) : decodeBridgeItem(bytes, network));
    at += size;
  }
  return payments;
}
