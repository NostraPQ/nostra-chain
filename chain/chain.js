// The blockchain: checks blocks, keeps every account's balance, and follows the chain with the most work.
import { decodeBlock, genesisId, powHash } from './block.js';
import { nextTarget, workOf } from './difficulty.js';
import { carried, checkSignatures, sameKeys } from './payment.js';
import { Refused } from './refused.js';
import { MAX_AHEAD, MEDIAN_BLOCKS, REWARD_WAIT, rewardAt } from './rules.js';

const EMPTY = Object.freeze({ balance: 0n, nonce: 0n, keys: Object.freeze([]) });

// The key rules, shared by blocks and the queue. `account.keys` lists every key pair the account has used, oldest
// first, from its first payment on. Returns the keys that must have signed `payment`, and the account's keys after it.
// Throws `refuse(reason)` if the payment uses the wrong keys.
export function keyRules(payment, account, refuse) {
  const current = account.keys.at(-1);
  const own = carried(payment);
  let keys = account.keys;
  let signer;
  if (own) {
    if (current && !sameKeys(own, current)) throw refuse('This was signed with keys this account no longer uses.');
    signer = current ?? copy(own);
    if (!current) keys = [signer]; // the first payment stores the keys
  } else {
    if (!current) throw refuse("This account's keys aren't on the chain yet, so its first payment must carry them.");
    signer = current;
  }
  const generation = keys.length - 1;
  if (payment.kind === 'keyChange') {
    if (payment.generation !== generation) throw refuse(`This key change is for key generation ${payment.generation}, but the account is on ${generation}.`);
    const next = copy({ lattice: payment.newLatticeKey, hash: payment.newHashKey });
    if (keys.some(old => sameKeys(old, next))) throw refuse('This account used these keys before. A key change needs new ones.');
    keys = [...keys, next];
  }
  return { signer, keys, generation };
}
// A copy, so keeping the keys doesn't keep a whole block in memory.
const copy = keys => ({ lattice: Uint8Array.from(keys.lattice), hash: Uint8Array.from(keys.hash) });
const MAX_RETURNED = 1000; // payments handed back when the chain changes

export class Chain {
  constructor({ network, store, now = () => Math.floor(Date.now() / 1000), onChange = () => {} }) {
    Object.assign(this, { network, store, now, onChange: () => {} });
    const genesis = { id: genesisId(network), height: 0, time: network.startTime, work: 0n };
    this.entries = new Map([[genesis.id, genesis]]); // every block we have, on any branch
    this.best = [genesis]; // the winning chain, by height
    this.accounts = new Map(); // address -> { balance, nonce, keys }, without rewards that can't be spent yet
    this.payments = new Map(); // id -> payment in the winning chain
    this.history = new Map(); // address -> its payments, oldest first
    this.broken = new Set(); // blocks that had real work but broke a rule
    for (const { place, bytes } of store.load()) this.add(bytes, { savedAt: place });
    this.onChange = onChange;
  }

  get tip() { return this.best.at(-1); }
  isBest(entry) { return this.best[entry.height] === entry; }

  account(address) {
    const { balance, nonce, keys } = this.accounts.get(address) ?? EMPTY;
    let waiting = 0n;
    for (const entry of this.best.slice(Math.max(1, this.best.length - REWARD_WAIT + 1))) if (entry.miner === address) waiting += entry.reward + entry.fees;
    // `generation` counts key changes: 0 is the first keys, whose fingerprint is the address.
    return { balance: balance + waiting, spendable: balance, nonce, keys, keysStored: keys.length > 0, generation: Math.max(0, keys.length - 1) };
  }

  payment(id) { return this.payments.get(id); }

  nextTarget(parent, time) { return nextTarget(this.network, parent, time); }

  // One second after the middle of the last 11 blocks.
  earliestTime(parent) {
    const times = [];
    for (let entry = parent; entry && times.length < MEDIAN_BLOCKS; entry = entry.parent) times.push(entry.time);
    return times.sort((a, b) => a - b)[Math.floor(times.length / 2)] + 1;
  }

  // Checks everything a header can show by itself. Cheap rules come first, mining work last.
  checkHeader(block, parent, { saved = false } = {}) {
    const cheat = reason => new Refused(reason, { cheat: true });
    if (parent.broken || this.broken.has(block.id)) throw cheat('This block is broken or follows a broken one.');
    if (block.previous !== parent.id || block.height !== parent.height + 1) throw cheat('This block has the wrong height or parent.');
    if (block.time < this.earliestTime(parent)) throw cheat("This block's time is too old.");
    // A block from our own disk was checked when it was saved, by the rules of that day: it still loads.
    const agreed = this.network.checkpoints?.[block.height];
    if (agreed && agreed !== block.id && !saved) throw new Refused(`This is not the block the network has at height ${block.height}: this version has a checkpoint there.`); // not `cheat`: a node on an old side branch is lost, not lying
    const target = this.nextTarget(parent, block.time);
    if (!saved) {
      if (block.time > this.now() + MAX_AHEAD) throw new Refused("This block's time is too far ahead.", { later: true });
      if (powHash(block.header) > target) throw cheat('This block does not have enough work.');
    }
    const difficulty = workOf(target);
    return {
      id: block.id, header: block.header, parent, height: block.height, time: block.time, miner: block.miner,
      difficulty, work: parent.work + difficulty, reward: rewardAt(this.network, block.height),
    };
  }

  // Adds a block from a miner, another node or our own disk (`savedAt`). Throws Refused if it breaks a rule.
  add(bytes, { savedAt } = {}) {
    const saved = savedAt !== undefined;
    const block = decodeBlock(bytes, this.network);
    if (this.entries.has(block.id)) return this.entries.get(block.id);
    const parent = this.entries.get(block.previous);
    if (!parent) throw new Refused("We don't have this block's parent.", { later: true });
    const entry = this.checkHeader(block, parent, { saved });
    entry.size = bytes.length;
    entry.count = block.payments.length;
    entry.fees = block.payments.reduce((sum, payment) => sum + payment.fee, 0n);
    // Payments that carry their keys are checked now. The others need the keys the chain keeps, so they're
    // checked when the block is applied.
    if (!saved && !block.payments.every(payment => !carried(payment) || checkSignatures(payment, this.network))) {
      this.broken.add(block.id);
      throw new Refused('A payment in this block has a bad signature.', { cheat: true });
    }
    entry.checked = saved; // saved blocks were checked before they were saved

    // Saved blocks were within the limit when they won, so only new ones are checked against it.
    const wins = entry.work > this.tip.work && (saved || !this.tooDeep(entry));
    const returned = wins ? this.switchTo(entry, block.payments) : [];
    // Only blocks that were fully checked are saved. A block on a losing branch waits in memory until it wins.
    if (saved) entry.place = savedAt;
    else if (wins) entry.place = this.store.append(bytes);
    else entry.bytes = bytes;
    this.entries.set(entry.id, entry);
    if (wins) this.onChange({ returned });
    return entry;
  }

  synced() {
    const { syncedAge = Infinity, minWork = 0n } = this.network;
    return !this.alone && this.tip.height > 0 && this.tip.time >= this.now() - syncedAge && this.tip.work >= minWork;
  }

  blockBytes(entry) { return entry.bytes ?? this.store.read(entry.place); }
  // True if moving to the branch that ends in `entry` would rewrite more of our blocks than the network allows.
  // The limit only counts once this node has caught up with the network (see rules.js).
  tooDeep(entry) {
    let fork = entry;
    while (!this.isBest(fork)) fork = fork.parent;
    if (fork.height < this.checkpointHeight()) return true; // never below a checkpoint, caught up or not
    if (!this.synced()) return false;
    return this.tip.height - fork.height > (this.network.maxReorg ?? Infinity);
  }

  // The height of the newest checkpoint block this node has on its chain, or 0.
  checkpointHeight() {
    let newest = 0;
    for (const [height, id] of Object.entries(this.network.checkpoints ?? {})) if (Number(height) > newest && this.best[height]?.id === id) newest = Number(height);
    return newest;
  }

  readPayments(entry) { return decodeBlock(this.blockBytes(entry), this.network).payments; }

  // Moves to the branch that ends in `entry`. If a block on it breaks a rule, everything goes back as it was.
  switchTo(entry, newest) {
    const branch = [];
    let fork = entry;
    for (; !this.isBest(fork); fork = fork.parent) branch.unshift(fork);
    const old = this.best.slice(fork.height + 1);
    while (this.tip !== fork) this.undo();
    for (const next of branch) {
      try {
        this.apply(next, next === entry ? newest : this.readPayments(next));
        if (next !== entry && next.bytes) {
          next.place = this.store.append(next.bytes);
          next.bytes = undefined;
        }
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        while (this.tip !== fork) this.undo();
        for (const back of old) this.apply(back, this.readPayments(back));
        for (const bad of branch.slice(branch.indexOf(next))) {
          bad.broken = true;
          this.broken.add(bad.id);
        }
        throw error;
      }
    }
    const returned = [];
    for (const left of old) {
      if (returned.length < MAX_RETURNED) returned.push(...this.readPayments(left));
    }
    return returned;
  }

  // Changes balances for one block on top of the tip, or throws and changes nothing.
  apply(entry, payments) {
    if (entry.broken) throw new Refused('This block is broken.', { cheat: true });
    const changed = new Map();
    const get = address => changed.get(address) ?? this.accounts.get(address) ?? EMPTY;
    const give = (address, amount) => changed.set(address, { ...get(address), balance: get(address).balance + amount });
    const refuse = reason => new Refused(reason, { cheat: true });
    const records = [];
    for (const payment of payments) {
      const { from, to, amount, fee, nonce } = payment;
      const sender = get(from);
      if (nonce !== sender.nonce) throw refuse("A payment's counter is wrong, so it was used before or is out of order.");
      if (payment.expires && entry.height > payment.expires) throw refuse(`A payment expired at block ${payment.expires}.`);
      if (sender.balance < amount + fee) throw refuse("A payment's sender doesn't have enough coins.");
      const { signer, keys, generation } = keyRules(payment, sender, refuse);
      if (!entry.checked && !carried(payment) && !checkSignatures(payment, this.network, signer)) throw refuse('A payment in this block has a bad signature.');
      changed.set(from, { balance: sender.balance - amount - fee, nonce: nonce + 1n, keys });
      if (amount) give(to, amount);
      records.push({ id: payment.id, kind: payment.kind, from, to, amount, fee, nonce, generation, height: entry.height });
    }
    // This reward can be spent from the next block on.
    const rewarded = entry.height - REWARD_WAIT + 1;
    if (rewarded > 0) give(this.best[rewarded].miner, this.best[rewarded].reward + this.best[rewarded].fees);

    entry.before = new Map([...changed.keys()].map(address => [address, this.accounts.get(address)]));
    for (const [address, account] of changed) this.accounts.set(address, account);
    entry.payments = records;
    entry.checked = true;
    for (const payment of entry.payments) {
      this.payments.set(payment.id, payment);
      for (const address of new Set([payment.from, payment.to])) {
        if (!this.history.has(address)) this.history.set(address, []);
        this.history.get(address).push(payment);
      }
    }
    this.best.push(entry);
  }

  // Takes the last block off the winning chain.
  undo() {
    const entry = this.best.pop();
    for (const [address, account] of entry.before) {
      if (account) this.accounts.set(address, account);
      else this.accounts.delete(address);
    }
    for (const payment of entry.payments) {
      this.payments.delete(payment.id);
      for (const address of new Set([payment.from, payment.to])) {
        const list = this.history.get(address);
        list.pop();
        if (!list.length) this.history.delete(address);
      }
    }
    entry.before = entry.payments = undefined;
  }
}
