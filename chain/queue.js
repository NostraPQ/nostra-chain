// Payments waiting to get into a block.
import { createHash } from 'node:crypto';
import { carried, checkSignatures, decodePayment, MAX_PAYMENT_SIZE, PAYMENT_SIZE } from './payment.js';
import { keyRules } from './chain.js';
import { Refused } from './refused.js';
import { HEADER_SIZE } from './block.js';
import { maxBlockSizeOf, minFee } from './rules.js';
import { CONTROL, RELEASE, applyControl, applyRelease, decodeBridgeItem, signaturesValid, startBlock } from './bridge.js';

// These aren't rules of the blockchain. They only stop this node's queue being filled for free.
export const MIN_FEE = minFee(PAYMENT_SIZE); // the testnet's lowest fee for a payment that carries its keys: 0.0013206 coins
export const MAX_PER_SENDER = 10;
const MAX_SIZE = 1000;
// How many bytes of a block a miner fills, header included, unless told otherwise (`fill`): 1 MB, also on a network
// whose rule allows more (mainnet: 4 MB). Not a rule of blocks, so a miner may choose more, up to the network's limit.
// Full 4 MB blocks every minute would add 5.8 GB a day to every node for a few tenths of a coin in fees a block.
export const DEFAULT_FILL = 1_000_000;
const MAX_REFUSED = 10_000; // fingerprints of payments whose signatures failed, so a repeat costs no new check
// A payment that comes before the ones ahead of it in its sender's line (they are still on their way, or the block
// that makes room for it hasn't arrived) is held, not dropped: nodes pass a payment on once, so a dropped one is gone
// for this node's miner. Held payments wait outside the queue until their turn, within these limits.
export const HELD_PER_SENDER = MAX_PER_SENDER;
export const MAX_HELD = 200; // all senders together
export const HELD_FOR = 10 * 60_000; // milliseconds
const HOLD_AHEAD = 2n * BigInt(MAX_PER_SENDER); // counters up to this far past the sender's last one in a block
// After each block, a node offers this many waiting payments again (the first of each sender's line, best fee first),
// for nodes that missed one. Nodes that have it already turn it away at no cost.
export const OFFER_AGAIN = 8;
// Bridge items waiting at most. They are few: the next release batches and controls.
export const MAX_BRIDGE = 16;
const isBridge = item => item.kind === 'bridgeRelease' || item.kind === 'bridgeControl';

// True if `a` pays less for each byte than `b`. Miners are paid by fee, but space is what a block runs out of.
const cheaper = (a, b) => a.fee * BigInt(b.bytes.length) < b.fee * BigInt(a.bytes.length);
// True if `payment` pays for each byte at least the network's lowest fee a byte more than `worst` (1.2.8).
const outbids = (payment, worst, network) =>
  payment.fee * BigInt(worst.bytes.length) >= (worst.fee + minFee(worst.bytes.length, network)) * BigInt(payment.bytes.length);

// Signed with the keys its account had until a key change of the last STALE_BLOCKS blocks: refused, never a strike (1.2.4).
const staleKeys = () => Object.assign(new Refused('This payment was signed with keys its account changed a few blocks ago.'), { stale: true });

// `badSignature` lets the node count these against whoever sent them (peers.js).
// Refused only because there is no room for it at the moment: the queue may hold it and try again (1.2.7).
function later(reason) {
  return Object.assign(new Refused(reason), { later: true });
}

// Refused only for something an earlier payment brings: the coins, or the keys of the account's first payment. After a lost block that
// payment may be waiting again, so the queue holds this one (`refresh`, 1.2.7).
const needsEarlier = refused => Object.assign(refused, { needsEarlier: true });

function badSignature(cheat) {
  const error = new Refused("This payment doesn't have two valid signatures.", { cheat });
  error.badSignature = true;
  return error;
}

export const STALE_BLOCKS = 10; // blocks after a key change in which old-key payments are refused without a strike (1.2.4)
const STALE_KEYS = 3; // ... and how many of the keys changed in that time are tried

// `held`: refused for now, but this node keeps it, and it can go in by itself.
const kept = refused => { refused.message += ' It is held for up to 10 minutes, and goes in when the payments before it do.'; refused.held = true; };

export class Queue {
  constructor(chain, { maxSize = MAX_SIZE, fill = DEFAULT_FILL, maxHeld = MAX_HELD } = {}) {
    if (!Number.isSafeInteger(fill) || fill < HEADER_SIZE + MAX_PAYMENT_SIZE) throw new Error(`A block must be filled to at least ${HEADER_SIZE + MAX_PAYMENT_SIZE} bytes, enough for one payment.`);
    this.chain = chain;
    this.maxSize = maxSize;
    this.checks = 0;
    this.room = Math.min(fill, maxBlockSizeOf(chain.network)) - HEADER_SIZE; // bytes for payments in one block
    this.payments = new Map(); // id -> payment
    this.lines = new Map(); // sender -> its payments, in order
    this.refused = new Map(); // sha256 of the whole bytes, signatures included, of payments with bad signatures -> { from, generations }
    this.stale = new Set(); // sha256 of payments refused as signed with keys their account changed a few blocks ago (1.2.4)
    this.onBadSignature = null; // (sender, sha256 of the bytes): called once for each payment refused for its signatures (tries.js)
    this.maxHeld = maxHeld;
    this.held = new Map(); // sender -> Map(counter -> { bytes, at })
    this.fresh = []; // held payments that went into the queue since takeFresh(), in order: to pass on
    this.bridgeItems = new Map(); // id -> bridge item waiting (bridge.js)
  }

  get size() { return this.payments.size; }
  get heldCount() { return [...this.held.values()].reduce((sum, mine) => sum + mine.size, 0); }
  get(id) { return this.payments.get(id) ?? this.bridgeItems.get(id); }
  nextNonce(address) { return this.chain.account(address).nonce + BigInt(this.lines.get(address)?.length ?? 0); }

  // `checked` payments come from our own blocks or queue, so their signatures are already known to be good,
  // as long as the account's keys haven't changed since. Held payments of the same sender that can follow it go
  // in after it (takeFresh() gives them, to pass on).
  // `beforeCheck`: called right before signatures are checked, after every free check passed (the API's budget, 1.2.4).
  add(bytes, { checked = false, beforeCheck } = {}) {
    if (bytes[0] === RELEASE || bytes[0] === CONTROL) return this.addBridge(bytes, beforeCheck);
    const payment = this.accept(bytes, { checked, beforeCheck });
    this.promote(payment.from);
    return payment;
  }

  // `checkedWith`: the keys a payment's signatures were already checked with (from our own queue), kept across a refresh.
  accept(bytes, { checked = false, checkedWith, beforeCheck } = {}) {
    // The whole bytes, not the id: the id leaves out the signatures, so a forgery must not block the real payment.
    const print = createHash('sha256').update(bytes).digest('hex');
    // Refused before for its signatures, while the account had the keys it has now: the same answer, without checking again.
    // After a key change it is checked again: it may have been signed with keys this node didn't have yet (1.2.4).
    const known = this.refused.get(print);
    if (known && this.chain.account(known.from).keys.length === known.generations) throw badSignature(false);
    if (known) this.refused.delete(print);
    if (this.stale.has(print)) throw staleKeys();
    const payment = decodePayment(Uint8Array.from(bytes), this.chain.network);
    if (checked && checkedWith) payment.checkedWith = checkedWith;
    const { id, from, amount, fee, nonce } = payment;
    if (this.payments.has(id) || this.chain.payment(id)) throw new Refused('This payment was already sent.');
    if (payment.expires && payment.expires <= this.chain.tip.height) throw new Refused(`This payment expired at block ${payment.expires}.`);
    const lowest = minFee(bytes.length, this.chain.network); // the network's own lowest fee (rules.js)
    if (fee < lowest) throw new Refused(`The fee is too low. For ${bytes.length} bytes it must be at least ${lowest} units.`);
    const line = this.lines.get(from) ?? [];
    if (line.some(waiting => waiting.kind === 'keyChange')) throw later('This account has a key change waiting. Send this after the next block.');
    if (payment.kind === 'keyChange' && line.length) throw later('Payments from this account are still waiting. Change keys after the next block.');
    const next = this.nextNonce(from);
    if (nonce !== next) {
      const refused = new Refused(`This payment's counter should be ${next}, not ${nonce}.`);
      if (nonce > next && !checked) this.hold(payment, print, refused, beforeCheck);
      throw refused;
    }
    const planned = line.reduce((sum, waiting) => sum + waiting.amount + waiting.fee, 0n);
    if (planned + amount + fee > this.chain.account(from).spendable) throw needsEarlier(new Refused("This account doesn't have enough coins it can spend."));
    if (line.length >= MAX_PER_SENDER) {
      const refused = later('This account has too many payments waiting. Try again after the next block.');
      if (!checked) this.hold(payment, print, refused, beforeCheck);
      throw refused;
    }
    const worst = this.size >= this.maxSize ? this.cheapest(from) : null;
    // To push one out, a payment pays at least the network's lowest fee more than it, for its size (1.2.8): with +1
    // unit, two accounts could push each other out without end, each time costing this node a signature check and its sender nothing.
    if (this.size >= this.maxSize && !(worst && outbids(payment, worst, this.chain.network))) throw later('The queue is full. Try a higher fee.');
    this.verify(payment, print, checked, beforeCheck);
    if (worst) this.remove(worst);
    this.payments.set(id, payment);
    this.lines.set(from, [...line, payment]);
    return payment;
  }

  // The keys `address` had until a key change of the last STALE_BLOCKS blocks, newest first. From 1.2.5 all of them, at most
  // STALE_KEYS: an account can change keys more than once in that time, and a node one block behind doesn't know any of it.
  recentKeys(address) {
    const history = this.chain.history.get(address) ?? [], since = this.chain.tip.height - STALE_BLOCKS;
    let changes = 0;
    for (let at = history.length - 1; at >= 0 && history[at].height > since; at--) if (history[at].kind === 'keyChange' && history[at].from === address) changes++;
    return changes ? this.chain.account(address).keys.slice(-1 - Math.min(changes, STALE_KEYS), -1).reverse() : [];
  }

  verify(payment, print, checked, beforeCheck) {
    const account = this.chain.account(payment.from), own = carried(payment);
    const { signer } = keyRules(payment, account, reason => (own || account.keys.length ? new Refused(reason) : needsEarlier(new Refused(reason))));
    if (checked && (own || payment.checkedWith === signer)) {
      payment.checkedWith = signer;
      return;
    }
    beforeCheck?.();
    this.checks++; // signature checks done, for the measurements and tests
    if (!checkSignatures(payment, this.chain.network, signer)) {
      // Signed with the keys this account had until a key change of the last STALE_BLOCKS blocks: a node that hadn't seen the
      // key change yet could honestly pass it on, so it is refused without counting against anyone (before
      // 1.2.4 honest nodes were banned for it). One more check, only in that short window.
      if (!own && !checked) for (const keys of this.recentKeys(payment.from)) { // payments from outside, not the queue's own re-checks
        beforeCheck?.(); // another check: charged again
        this.checks++;
        if (!checkSignatures(payment, this.chain.network, keys)) continue;
        if (this.stale.size >= MAX_REFUSED) this.stale.delete(this.stale.values().next().value);
        this.stale.add(print); // the same bytes again cost no check
        throw staleKeys();
      }
      if (this.refused.size >= MAX_REFUSED) this.refused.delete(this.refused.keys().next().value);
      this.refused.set(print, { from: payment.from, generations: this.chain.account(payment.from).keys.length });
      if (!checked) this.onBadSignature?.(payment.from, print); // not for a waiting payment that a key change made invalid
      // Keys that come with the payment can't change, so a bad signature there is never an honest mistake.
      throw badSignature(Boolean(own));
    }
    payment.checkedWith = signer;
  }

  // What this sender's waiting and held payments take together, fees included (1.2.7).
  promised(from) {
    const cost = (sum, { amount, fee }) => sum + amount + fee;
    return [...(this.held.get(from)?.values() ?? [])].reduce(cost, (this.lines.get(from) ?? []).reduce(cost, 0n));
  }

  // Keeps a payment that can't go in yet only because of its place in its sender's line, then refuses it all the
  // same (`refused`, with `held` set): it was not added, and isn't passed on until it is. Its signatures are checked
  // now, so a held payment always cost its sender real keys. Coins are checked when it goes in.
  hold(payment, print, refused, beforeCheck) {
    const { from, nonce, amount, fee } = payment;
    this.dropStale();
    const account = this.chain.account(from);
    if (payment.kind === 'keyChange' || nonce >= account.nonce + HOLD_AHEAD) return;
    const mine = this.held.get(from) ?? new Map();
    if (mine.get(nonce)?.id === payment.id) return kept(refused); // the same one again: it is still held (1.2.5)
    // Only from an account that could pay for it, together with all it has waiting and held here (1.2.7), so accounts with next to
    // nothing can't fill the room for free.
    if (this.promised(from) + amount + fee > account.spendable) return;
    if (mine.has(nonce) || mine.size >= HELD_PER_SENDER || this.heldCount >= this.maxHeld) return;
    this.verify(payment, print, false, beforeCheck); // the API's budget counts held payments too
    mine.set(nonce, { id: payment.id, bytes: payment.bytes, amount, fee, at: Date.now(), checkedWith: payment.checkedWith });
    this.held.set(from, mine);
    kept(refused);
  }

  // Held payments that are now next in their sender's line go into the queue, in order.
  promote(from) {
    const mine = this.held.get(from);
    while (mine?.size && (this.lines.get(from)?.length ?? 0) < MAX_PER_SENDER) {
      const next = this.nextNonce(from);
      const entry = mine.get(next);
      if (!entry) break;
      mine.delete(next);
      try {
        this.fresh.push(this.accept(entry.bytes, { checked: true, checkedWith: entry.checkedWith }));
      } catch (error) {
        if (!(error instanceof Refused) || error.cheat) throw error;
        // Only no room yet, or back from a lost block and the payment it needs isn't in one again: it stays held, for its 10 minutes (1.2.7).
        if (error.later || (entry.back && error.needsEarlier)) mine.set(next, entry);
        break; // not enough coins after all, say: the rest wait behind it, and expire
      }
    }
    if (mine && !mine.size) this.held.delete(from);
  }

  // A payment that was waiting, or came back from a lost block, and has no room in its sender's line now: held instead of
  // dropped (1.2.7). Its signatures were checked before. `back`: after a lost block, when
  // what it needs may be in an earlier payment of that block, which must go in again first.
  keep({ id, from, nonce, amount, fee, bytes, checkedWith }, back = false) {
    const mine = this.held.get(from) ?? new Map();
    if (mine.has(nonce) || nonce >= this.chain.account(from).nonce + HOLD_AHEAD || mine.size >= HELD_PER_SENDER || this.heldCount >= this.maxHeld) return;
    mine.set(nonce, { id, bytes, amount, fee, at: Date.now(), checkedWith, back });
    this.held.set(from, mine);
  }

  // Held payments that are too old, or whose counter a block has used already.
  dropStale() {
    const oldest = Date.now() - HELD_FOR;
    for (const [from, mine] of this.held) {
      const used = this.chain.account(from).nonce;
      for (const [nonce, entry] of mine) if (entry.at < oldest || nonce < used) mine.delete(nonce);
      if (!mine.size) this.held.delete(from);
    }
  }

  takeFresh() { return this.fresh.splice(0); }

  // The first waiting payment of each sender, best fee per byte first: offered again after a block (OFFER_AGAIN).
  firstInLines(count = OFFER_AGAIN) {
    const firsts = [...this.lines.values()].map(line => line[0]).sort((a, b) => (cheaper(a, b) ? 1 : cheaper(b, a) ? -1 : 0)).slice(0, count);
    return [...this.bridgeItems.values(), ...firsts];
  }

  // Bridge items (bridge.js) have no sender, counter or fee. One waits here only if it is valid on top of the chain
  // and the bridge items already waiting. Its signatures are checked once. At most MAX_BRIDGE wait.
  addBridge(bytes, beforeCheck) {
    if (!this.chain.network.bridge) throw new Refused('This network has no bridge.', { cheat: true });
    const item = decodeBridgeItem(Uint8Array.from(bytes), this.chain.network);
    if (this.bridgeItems.has(item.id)) throw new Refused('This bridge item was already sent.');
    if (this.bridgeItems.size >= MAX_BRIDGE) throw new Refused('Too many bridge items are waiting. Try again after the next block.');
    // `beforeCheck` runs right before its signatures are checked, after the free checks: one that fails those costs no budget (1.2.7).
    const { taken, refused } = this.planBridge([...this.bridgeItems.values(), item], checked => { if (checked === item) beforeCheck?.(); });
    if (!taken.includes(item)) {
      const error = refused.get(item) ?? new Refused('This bridge item can\'t go in the next block.');
      if (error.cheat) error.badSignature = true; // counted against the node that sent it, like a bad payment
      throw error;
    }
    this.bridgeItems.set(item.id, item);
    return item;
  }

  // The bridge items that can go in the next block, in their order (controls first, by number; then releases, by
  // first lock), and why each other one can't now.
  planBridge(items = [...this.bridgeItems.values()], beforeVerify) {
    const rule = this.chain.network.bridge;
    const taken = [];
    const refused = new Map();
    const height = this.chain.tip.height + 1;
    if (!rule || height < rule.from) {
      for (const item of items) refused.set(item, new Refused('The bridge is not on yet.'));
      return { taken, refused };
    }
    let state = startBlock(this.chain.bridge, height, rule).state;
    const verify = item => {
      if (item.verified === undefined) {
        beforeVerify?.(item);
        item.verified = signaturesValid(item, rule);
      }
      return item.verified;
    };
    const order = (a, b) => (a.kind !== b.kind ? (a.kind === 'bridgeControl' ? -1 : 1)
      : a.kind === 'bridgeControl' ? a.sequence - b.sequence : a.first < b.first ? -1 : a.first > b.first ? 1 : 0);
    let left = [...items].sort(order);
    for (let progress = true; progress && left.length;) {
      progress = false;
      const still = [];
      for (const item of left) {
        try {
          state = item.kind === 'bridgeRelease'
            ? applyRelease(state, item, height, this.chain.network, { verify })
            : applyControl(state, item, height, this.chain.network, { verify });
          taken.push(item);
          refused.delete(item);
          progress = true;
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          refused.set(item, error);
          still.push(item);
        }
      }
      left = still;
    }
    return { taken, refused };
  }

  // After the chain changes: keeps the bridge items that can still go in, with those back from a losing branch.
  // Returns the ones back from a losing branch that wait again, to pass on.
  refreshBridge(back = []) {
    const all = new Map([...back.map(item => [item.id, item]), ...this.bridgeItems]);
    const { taken } = this.planBridge([...all.values()]);
    this.bridgeItems = new Map(taken.slice(0, MAX_BRIDGE).map(item => [item.id, item]));
    return back.filter(item => this.bridgeItems.has(item.id));
  }

  pickBridge() {
    const picked = [];
    let room = this.room;
    for (const item of this.planBridge().taken) {
      if (item.bytes.length > room) break; // the rest must follow it, in order
      picked.push(item);
      room -= item.bytes.length;
    }
    return picked;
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
    const bridgeBack = returned.filter(isBridge);
    returned = returned.filter(item => !isBridge(item));
    // Keys may have changed, so a payment refused before may be good now.
    this.refused.clear();
    this.stale.clear(); // a lost block may have undone the key change (1.2.7)
    this.dropStale(); // first, so held payments that are over take no place from those that `keep` holds below
    const all = [...returned, ...this.payments.values()].sort((a, b) => (a.nonce < b.nonce ? -1 : a.nonce > b.nonce ? 1 : 0));
    this.payments.clear();
    this.lines.clear();
    for (const payment of all) {
      try {
        // The same keys as before: no need to check its signatures again (a key change gives new keys, so they are).
        this.accept(payment.bytes, { checked: true, checkedWith: payment.checkedWith });
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        // No room in line now, or right behind one that is held. Behind one that is gone for good (expired, say) it goes too:
        // kept out of sight, it could still be paid after its sender gave up on it and sent it again.
        // After a lost block also one that needs an earlier payment of that block: its coins, or its account's keys (1.2.7).
        const back = returned.length > 0;
        if ((back && error.needsEarlier) || error.later || (payment.nonce > this.nextNonce(payment.from) && this.held.get(payment.from)?.has(payment.nonce - 1n))) this.keep(payment, back);
      }
    }
    // Then what was held for this block: it may have made room, or used counters held payments were waiting behind.
    this.dropStale();
    for (const from of [...this.held.keys()]) this.promote(from);
    // To pass on: payments back from a losing chain, and held ones that went in.
    return [...this.refreshBridge(bridgeBack), ...returned.filter(payment => this.payments.has(payment.id)), ...this.takeFresh().filter(payment => this.payments.has(payment.id))];
  }

  // Every waiting payment, to pass on to another node: the bridge items, then the best fee per byte first with each sender's payments in
  // order, as `pick`, but not cut off at one block (1.2.7). A payment can't come before the ones ahead of it in its line, so it is
  // sorted by the lowest fee per byte up to it.
  all() {
    const ranked = [...this.lines.values()].flatMap(line => {
      let lowest = line[0];
      return line.map(payment => ({ payment, lowest: (lowest = cheaper(payment, lowest) ? payment : lowest) }));
    });
    ranked.sort((a, b) => (cheaper(a.lowest, b.lowest) ? 1 : cheaper(b.lowest, a.lowest) ? -1 : 0));
    return [...this.planBridge().taken, ...ranked.map(({ payment }) => payment)];
  }

  // The best fees per byte that fit in one block, keeping each sender's payments in order.
  pick() {
    const lines = [...this.lines.values()].map(line => [...line]);
    const picked = this.pickBridge(); // bridge items first: they are few, and they pay no fee
    let room = this.room - picked.reduce((sum, item) => sum + item.bytes.length, 0);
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
