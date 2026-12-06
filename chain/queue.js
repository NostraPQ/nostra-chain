// Payments waiting to get into a block.
import { createHash } from 'node:crypto';
import { carried, checkSignatures, decodePayment, PAYMENT_SIZE } from './payment.js';
import { keyRules } from './chain.js';
import { Refused } from './refused.js';
import { HEADER_SIZE } from './block.js';
import { MAX_BLOCK_SIZE, minFee } from './rules.js';

// These aren't rules of the blockchain. They only stop this node's queue being filled for free.
export const MIN_FEE = minFee(PAYMENT_SIZE); // the lowest fee for a payment that carries its keys: 0.0013206 coins
export const MAX_PER_SENDER = 10;
const MAX_SIZE = 1000;
const MAX_REFUSED = 10_000; // fingerprints of payments whose signatures failed, so a repeat costs no new check
const ROOM = MAX_BLOCK_SIZE - HEADER_SIZE; // bytes for payments in one block

// True if `a` pays less for each byte than `b`. Miners are paid by fee, but space is what a block runs out of.
const cheaper = (a, b) => a.fee * BigInt(b.bytes.length) < b.fee * BigInt(a.bytes.length);

// `badSignature` lets the node count these against whoever sent them (peers.js).
function badSignature(cheat) {
  const error = new Refused("This payment doesn't have two valid signatures.", { cheat });
  error.badSignature = true;
  return error;
}

export class Queue {
  constructor(chain, { maxSize = MAX_SIZE } = {}) {
    this.chain = chain;
    this.maxSize = maxSize;
    this.payments = new Map(); // id -> payment
    this.lines = new Map(); // sender -> its payments, in order
    this.refused = new Set(); // sha256 of the whole bytes, signatures included, of payments with bad signatures
  }

  get size() { return this.payments.size; }
  get(id) { return this.payments.get(id); }
  nextNonce(address) { return this.chain.account(address).nonce + BigInt(this.lines.get(address)?.length ?? 0); }

  // `checked` payments come from our own blocks or queue, so their signatures are already known to be good,
  // as long as the account's keys haven't changed since.
  add(bytes, { checked = false } = {}) {
    // The whole bytes, not the id: the id leaves out the signatures, so a forgery must not block the real payment.
    const print = createHash('sha256').update(bytes).digest('hex');
    if (this.refused.has(print)) throw badSignature(false);
    const payment = decodePayment(Uint8Array.from(bytes), this.chain.network);
    const { id, from, amount, fee, nonce } = payment;
    if (this.payments.has(id) || this.chain.payment(id)) throw new Refused('This payment was already sent.');
    if (payment.expires && payment.expires <= this.chain.tip.height) throw new Refused(`This payment expired at block ${payment.expires}.`);
    const lowest = minFee(bytes.length);
    if (fee < lowest) throw new Refused(`The fee is too low. For ${bytes.length} bytes it must be at least ${lowest} units.`);
    const line = this.lines.get(from) ?? [];
    if (line.some(waiting => waiting.kind === 'keyChange')) throw new Refused('This account has a key change waiting. Send this after the next block.');
    if (payment.kind === 'keyChange' && line.length) throw new Refused('Payments from this account are still waiting. Change keys after the next block.');
    const next = this.nextNonce(from);
    if (nonce !== next) throw new Refused(`This payment's counter should be ${next}, not ${nonce}.`);
    const planned = line.reduce((sum, waiting) => sum + waiting.amount + waiting.fee, 0n);
    if (planned + amount + fee > this.chain.account(from).spendable) throw new Refused("This account doesn't have enough coins it can spend.");
    if (line.length >= MAX_PER_SENDER) throw new Refused('This account has too many payments waiting. Try again after the next block.');
    const worst = this.size >= this.maxSize ? this.cheapest(from) : null;
    if (this.size >= this.maxSize && !(worst && cheaper(worst, payment))) throw new Refused('The queue is full. Try a higher fee.');
    const { signer } = keyRules(payment, this.chain.account(from), reason => new Refused(reason));
    const own = carried(payment);
    if (!(checked && (own || payment.checkedWith === signer)) && !checkSignatures(payment, this.chain.network, signer)) {
      if (this.refused.size >= MAX_REFUSED) this.refused.delete(this.refused.values().next().value);
      this.refused.add(print);
      // Keys that come with the payment can't change, so a bad signature there is never an honest mistake.
      throw badSignature(Boolean(own));
    }
    payment.checkedWith = signer;
    if (worst) this.remove(worst);
    this.payments.set(id, payment);
    this.lines.set(from, [...line, payment]);
    return payment;
  }

  // The lowest fee that can go without leaving a gap: only the last payment of another sender.
  cheapest(exceptSender) {
    const last = [...this.lines].filter(([sender]) => sender !== exceptSender).map(([, line]) => line.at(-1));
    return last.reduce((lowest, payment) => (lowest && !cheaper(payment, lowest) ? lowest : payment), null);
  }

  remove(payment) {
    this.payments.delete(payment.id);
    const line = this.lines.get(payment.from).slice(0, -1);
    if (line.length) this.lines.set(payment.from, line);
    else this.lines.delete(payment.from);
  }

  // After the chain changes: keeps what's still possible, and takes back payments from a chain that lost.
  refresh(returned = []) {
    // Keys may have changed, so a payment refused before may be good now.
    this.refused.clear();
    const all = [...returned, ...this.payments.values()].sort((a, b) => (a.nonce < b.nonce ? -1 : a.nonce > b.nonce ? 1 : 0));
    this.payments.clear();
    this.lines.clear();
    for (const payment of all) {
      try {
        this.add(payment.bytes, { checked: true });
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
      }
    }
    return returned.filter(payment => this.payments.has(payment.id));
  }

  // The best fees per byte that fit in one block, keeping each sender's payments in order.
  pick() {
    const lines = [...this.lines.values()].map(line => [...line]);
    const picked = [];
    let room = ROOM;
    while (lines.length) {
      const best = lines.reduce((top, line) => (cheaper(top[0], line[0]) ? line : top));
      const payment = best.shift();
      if (payment.bytes.length <= room) {
        picked.push(payment);
        room -= payment.bytes.length;
      } else best.length = 0; // it doesn't fit, and the rest of this sender's line must wait behind it
      if (!best.length) lines.splice(lines.indexOf(best), 1);
    }
    return picked;
  }
}
