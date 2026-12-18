// Shared by the tests. Keys come from fixed seeds, so they are worthless on purpose.
import { encodeHeader, paymentsHash } from '../block.js';
import { concat } from '../bytes.js';
import { Chain } from '../chain.js';
import { createKeys, keysAddress, signKeyChange, signPayment } from '../payment.js';
import { NETWORKS } from '../rules.js';
import { createServer } from 'node:net';

export const network = NETWORKS.instant;

// A port nothing listens on right now, chosen by the system, so a test never collides with another program on the
// same computer (a local preview server, say).
export async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

const made = new Map();
export function person(name) {
  if (!made.has(name)) {
    const seed = length => new Uint8Array(length).fill([...name].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % 256);
    const keys = createKeys(seed(32), seed(48));
    made.set(name, { keys, address: keysAddress(keys) });
  }
  return made.get(name);
}

export const pay = (from, to, { amount = 100n, fee = 200_000n, nonce = 0n, expires = 0, on = network } = {}) =>
  signPayment(from.keys, { to: to.address ?? to, amount, fee, nonce, expires }, on);

// The short form, for an account whose keys the chain keeps. `keys` signs it: the account's current keys.
export const payShort = (from, to, { keys = from.keys, amount = 100n, fee = 200_000n, nonce = 0n, on = network } = {}) =>
  signPayment(keys, { from: from.address, to: to.address ?? to, amount, fee, nonce }, on);

// Swaps `who`'s keys for `next`'s, signed by `keys`. `short` names the address instead of carrying the keys.
export const changeKeys = (who, next, { keys = who.keys, generation = 0, fee = 200_000n, nonce = 0n, short = true, on = network } = {}) =>
  signKeyChange(keys, { next: next.keys ?? next, generation, fee, nonce, ...(short && { from: who.address }) }, on);

// Keeps blocks in memory. The real one is ../store.js.
export function memoryStore(saved = []) {
  return {
    saved,
    *load() { for (const [place, bytes] of saved.entries()) yield { place, bytes }; },
    append: bytes => saved.push(bytes) - 1,
    read: place => saved[place],
  };
}

export const newChain = (options = {}) => new Chain({ network, store: memoryStore(), ...options });

// Mines one block on top of `parent` without checking it, so tests can make bad ones too.
export function makeBlock(chain, { parent = chain.tip, miner = person('miner').address, payments = [], time, change = {}, body } = {}) {
  const header = {
    height: parent.height + 1,
    previous: parent.id,
    payments: paymentsHash(body ?? concat(...payments)),
    miner,
    time: time ?? Math.max(Math.floor(Date.now() / 1000), chain.earliestTime(parent)),
    ...change,
  };
  const target = chain.nextTarget(parent, header.time);
  for (let nonce = 0n; ; nonce++) {
    const bytes = encodeHeader({ ...header, nonce });
    if (chain.workHash(bytes, parent.height + 1, parent) <= target) return concat(bytes, body ?? concat(...payments));
  }
}

export const mine = (chain, options) => chain.add(makeBlock(chain, options));
export function mineMany(chain, count, options) {
  for (let i = 0; i < count; i++) mine(chain, options);
  return chain.tip;
}
export const balance = (chain, who) => chain.account(who.address).balance;

export async function until(check, seconds = 15) {
  for (const end = Date.now() + seconds * 1000; !(await check());) {
    if (Date.now() > end) throw new Error(`Waited ${seconds} seconds for: ${check}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
