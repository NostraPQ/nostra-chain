// Gives free testnet N from its own wallet, which is filled by mining.
import { Worker } from 'node:worker_threads';
import { decodeAddress } from './address.js';
import { Limits } from './limits.js';
import { keysAddress, PAYMENT_SIZE, SHORT_PAYMENT_SIZE } from './payment.js';
import { MAX_PER_SENDER } from './queue.js';
import { Refused, TooMany } from './refused.js';
import { COIN, expiryFrom, minFee } from './rules.js';

// Not rules of the blockchain: each faucet can choose its own.
export const GIFT = 2n * COIN; // coins given each time
export const PER_ADDRESS = 1; // a day
export const PER_VISITOR = 3; // a day, for one IP address
const DAY = 24 * 60 * 60 * 1000;

export class Faucet {
  constructor({ chain, queue, submit, keys, now }) {
    Object.assign(this, { chain, queue, submit, keys });
    this.address = keysAddress(keys);
    this.limits = new Limits(now);
    this.turn = Promise.resolve();
    this.waiting = 0;
  }

  async give(address, visitor) {
    decodeAddress(address);
    if (this.waiting + (this.queue.lines.get(this.address)?.length ?? 0) >= MAX_PER_SENDER) {
      throw new TooMany('Many people are asking right now. Try again after the next block.');
    }
    const giveBack = [this.limits.take(`address ${address}`, PER_ADDRESS, DAY), this.limits.take(visitor, PER_VISITOR, DAY)];
    const undo = () => giveBack.forEach(give => give?.());
    if (giveBack.includes(null)) {
      undo();
      throw new TooMany('You already had testnet N today. Try again in a day.');
    }
    this.waiting++;
    // One at a time, because each payment needs the next counter.
    const sent = this.turn.then(() => this.send(address));
    this.turn = sent.catch(() => {});
    try {
      return { id: (await sent).id, amount: GIFT };
    } catch (error) {
      undo(); // a failed try doesn't count
      throw error;
    } finally {
      this.waiting--;
    }
  }

  async send(to) {
    const planned = (this.queue.lines.get(this.address) ?? []).reduce((sum, payment) => sum + payment.amount + payment.fee, 0n);
    // Once the chain keeps the faucet's keys, it sends the short form, which is about 2 KB smaller and cheaper.
    const short = this.chain.account(this.address).keysStored;
    const fee = minFee(short ? SHORT_PAYMENT_SIZE : PAYMENT_SIZE);
    if (this.chain.account(this.address).spendable < planned + GIFT + fee) {
      throw new Refused('The faucet is empty right now. Mining fills it again, so try later.');
    }
    const payment = { to, amount: GIFT, fee, nonce: this.queue.nextNonce(this.address), expires: expiryFrom(this.chain.network, this.chain.tip.height) };
    if (short) payment.from = this.address;
    return this.submit(await sign({ keys: this.keys, payment, network: this.chain.network }));
  }
}

// Signing takes over a second, so it has its own thread and the node keeps working.
const sign = workerData => new Promise((resolve, reject) => {
  new Worker(new URL('./faucet-thread.js', import.meta.url), { workerData }).once('message', resolve).once('error', reject);
});
