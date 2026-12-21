// Lets someone else's program, such as a web page, mine one block. We hand out a header to work on and keep
// the payments ourselves, so they only send the small header back.
import { decodeHeader, encodeHeader, paymentsHash } from './block.js';
import { concat } from './bytes.js';
import { Refused } from './refused.js';

export const MAX_WORK = 120; // requests for work, for one visitor in a minute
export const MAX_WORK_SENT = 20;
const REFRESH = 10; // seconds before new payments are added
const MAX_KEPT = 20; // sets of payments, at most 1 MB each

export class Work {
  constructor({ chain, queue, paused = () => false }) {
    Object.assign(this, { chain, queue, paused, tip: null, latest: null });
    this.bodies = new Map(); // payments hash -> payments, for the current tip only
  }

  give(miner) {
    const { chain } = this;
    const why = this.paused();
    if (why === 'loading') throw new Refused('This node is still loading the chain. Mining starts when it is complete.');
    if (why) throw new Refused('No peers, mining paused. This node has no other node to talk to, so a block mined now could end up on a branch of its own.');
    const now = chain.now();
    if (this.tip !== chain.tip) {
      this.tip = chain.tip;
      this.bodies.clear();
      this.latest = null;
    }
    if (!this.latest || now - this.latest.time >= REFRESH) {
      const body = concat(...this.queue.pick().map(payment => payment.bytes));
      this.latest = { time: now, payments: paymentsHash(body) };
      this.bodies.set(this.latest.payments, body);
      if (this.bodies.size > MAX_KEPT) this.bodies.delete(this.bodies.keys().next().value);
    }
    const time = Math.max(now, chain.earliestTime(chain.tip));
    const height = chain.tip.height + 1;
    const header = encodeHeader({ height, previous: chain.tip.id, payments: this.latest.payments, miner, time, nonce: 0 });
    // Past the network's RandomX switch, the page needs the key too (randomx.js); before it, null: scrypt.
    const switched = chain.network.randomx;
    const key = switched && height >= switched.from ? chain.keyFor(height, chain.tip) : null;
    return { header, target: chain.nextTarget(chain.tip, time), key };
  }

  // `beforeHash`: called right before the header's work is hashed, after the free checks (the API's budget, 1.2.4).
  take(bytes, { beforeHash } = {}) {
    const header = decodeHeader(bytes);
    if (header.previous !== this.chain.tip.id) throw new Refused('Someone else mined this block first.');
    const body = this.bodies.get(header.payments);
    if (!body) throw new Refused('This work is too old. Ask for new work.');
    // The header's work first, before the body is copied and read (1.2.4).
    const tip = this.chain.tip;
    beforeHash?.();
    if (this.chain.workHash(bytes, tip.height + 1, tip) > this.chain.nextTarget(tip, header.time)) throw new Refused('This block does not have enough work.');
    return this.chain.add(concat(bytes, body));
  }
}
