// The blockchain: checks blocks, keeps every account's balance, and follows the chain with the most work.
import { createHash } from 'node:crypto';
import { decodeBlock, genesisId, powHash } from './block.js';
import { KEY_EVERY, keyHeight, randomxHash } from './randomx.js';
import { earliestTime, nextTarget, workOf } from './difficulty.js';
import { carried, checkSignatures, sameKeys } from './payment.js';
import { Refused } from './refused.js';
import { CLOCK_AHEAD, maxBlockSizeOf, REWARD_WAIT, rewardAt } from './rules.js';

export const KEY_BUILD_EVERY = 10; // SECONDS (this.now() is in seconds) between RandomX caches built for keys older than the tip's (1.2.4)
import { applyControl, applyRelease, initialState, slimItem, startBlock } from './bridge.js';
import { fromHex, toHex } from './bytes.js';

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
    // A fingerprint of each key pair, made once (1.2.4): before, every key change compared its keys byte by
    // byte with the account's whole history, so a long history of keys that share most of their bytes made each one slow. Equal
    // fingerprints are still compared byte by byte, so the rule is exactly what it was.
    const print = keysPrint(next);
    if (keys.some(old => keysPrint(old) === print && sameKeys(old, next))) throw refuse('This account used these keys before. A key change needs new ones.');
    keys = [...keys, next];
  }
  return { signer, keys, generation };
}
// A copy, so keeping the keys doesn't keep a whole block in memory.
const copy = keys => ({ lattice: Uint8Array.from(keys.lattice), hash: Uint8Array.from(keys.hash) });
const MAX_RETURNED = 1000; // payments handed back when the chain changes
const MAX_NOTED = 50; // chain changes and refused branches kept for the alarm (api.js `GET reorgs`)
// Blocks on a branch that hasn't won wait in memory. At most this many bytes of them: past it the oldest go, with
// every block built on them. A node that has caught up never needs more than a few (it never rewrites more than
// `maxReorg` blocks), and bodies are only fetched for a branch whose headers already show more work (peers.js), so the
// limit only stops a node being filled with blocks that never win.
const prints = new WeakMap(); // key pair -> sha256 of both keys (1.2.4)
const keysPrint = keys => {
  let print = prints.get(keys);
  if (!print) prints.set(keys, (print = createHash('sha256').update(keys.lattice).update(keys.hash).digest('hex')));
  return print;
};

export const MAX_SIDE_BYTES = 64_000_000;
// At least a whole branch of `maxReorg` + 2 full blocks fits (1.2.4: with 4 MB blocks, 64 MB held 16, so a
// heavier branch of 18 or more full blocks, still under mainnet's limit of 30, wiped itself out while it was fetched).
export const sideLimit = network => Math.max(MAX_SIDE_BYTES, ((network?.maxReorg ?? 6) + 2) * maxBlockSizeOf(network));

export class Chain {
  constructor({ network, store, now = () => Math.floor(Date.now() / 1000), onChange = () => {}, maxSide = sideLimit(network) }) {
    Object.assign(this, { network, store, now, maxSide, onChange: () => {} });
    const genesis = { id: genesisId(network), height: 0, time: network.startTime, work: 0n };
    this.entries = new Map([[genesis.id, genesis]]); // every block we have, on any branch
    this.best = [genesis]; // the winning chain, by height
    this.accounts = new Map(); // address -> { balance, nonce, keys }, without rewards that can't be spent yet
    this.payments = new Map(); // id -> payment in the winning chain
    this.history = new Map(); // address -> its payments, oldest first
    this.sent = new Map(); // address -> the amounts of every payment it sent that is in a block, added up. No fees
    this.broken = new Set(); // blocks that had real work but broke a rule
    this.side = new Map(); // id -> entry, for blocks kept in memory because their branch hasn't won, oldest first
    this.sideBytes = 0;
    this.bridge = initialState(network.bridge); // the bridge rule's state at the tip (bridge.js), on a network with a bridge
    this.bridgeLog = []; // every bridge item in the winning chain, oldest first, without signatures
    this.bridgeCredits = new Map(); // address -> [{ height, amount }]: bridge releases paid out to it, for the explorer (1.2.4)
    // The most key changes any one account has made, for the alarm (1.2.4). Only ever goes up.
    this.mostKeyChanges = 0;
    // For the alarm, since this node started. `reorgs`: the times it left blocks of its own for a branch with more
    // work. `refused`: branches with more work it did not follow, because they would rewrite more blocks than the
    // network allows or a checkpoint block. One of those means an attack, or that this node is on the wrong side.
    this.reorgs = [];
    this.refused = new Map(); // the branch's first block -> what we know of it
    this.onReorg = () => {};
    this.onRefused = () => {};
    for (const { place, bytes } of store.load()) this.add(bytes, { savedAt: place });
    this.onChange = onChange;
  }

  get tip() { return this.best.at(-1); }
  isBest(entry) { return this.best[entry.height] === entry; }
  // The parent of a block or of a header checked while catching up. A header checked earlier may still point at its own
  // copy of a parent that has since become a block of this chain: the chain's entry is the one that counts.
  upFrom(entry) { return this.entries.get(entry.parent.id) ?? entry.parent; }

  // A block's work: scrypt of its header (block.js), or from the network's RandomX switch on (rules.js `randomx`), RandomX of
  // it with the key of its own branch (randomx.js).
  workHash(header, height, parent, cachedOnly = false) {
    const switched = this.network.randomx;
    if (!switched || height < switched.from) return powHash(header);
    return this.keyedHash(this.keyFor(height, parent), header, height, cachedOnly);
  }

  // From 1.2.4: the RandomX addon keeps two light caches (256 MiB each) and builds a missing one on this
  // thread, which takes a while. From block 20,545 three keys exist, so headers with no work at all, each with another old
  // key, could make a node build caches again and again before their work is even compared. Now the key the next block needs
  // (the tip's) is never pushed out by another one, and a cache for any other key is built at most once every
  // KEY_BUILD_EVERY seconds when it is OLDER than the tip's (only branches that split far back need those: the attack); a header
  // that would need one sooner is "try again later" (not cheating: an honest node may send it). A newer key (a node catching up
  // across a key change) is never limited: such a header sits on headers that already showed their work.
  // `cached` mirrors the addon's two caches, newest use first: it drops the one used longest ago, as the addon does.
  keyedHash(key, header, height = this.tip.height + 1, cachedOnly = false) {
    const hex = toHex(key), pinned = toHex(this.keyFor(this.tip.height + 1, this.tip));
    this.cached ??= [];
    if (!this.cached.includes(hex)) {
      if (hex !== pinned) {
        if (cachedOnly) throw new Refused('Not checked: its RandomX key has no cache here.', { later: true });
        // Throttled: keys two or more key periods older than the tip's. The one just before stays free: an
        // honest reorganisation across a key change, within maxReorg, needs it; no honest branch within maxReorg needs older.
        const older = keyHeight(height) < keyHeight(this.tip.height + 1) - KEY_EVERY;
        if (older && this.now() - (this.builtAt ?? -Infinity) < KEY_BUILD_EVERY) throw new Refused('This header needs a RandomX key this node has no cache for right now. Try again later.', { later: true });
        if (older) this.builtAt = this.now();
        // The tip's key used last, so the new cache takes the other place.
        if (this.cached.includes(pinned)) {
          this.rxHash(fromHex(pinned, 32), header);
          this.cached = [pinned, ...this.cached.filter(k => k !== pinned)];
        }
      }
      this.cached = [hex, ...this.cached].slice(0, 2); // the one used longest ago goes, in the addon too
    } else this.cached = [hex, ...this.cached.filter(k => k !== hex)];
    return this.rxHash(key, header);
  }
  rxHash(key, header) { return randomxHash(key, header); } // tests can count the hashes

  // The RandomX key for the block at `height` after `parent`: the id of its ancestor at keyHeight(height). On the winning chain
  // that is a lookup; a side branch is walked back until it meets the winning chain or reaches that height.
  keyFor(height, parent) {
    const at = keyHeight(height);
    let entry = parent;
    while (entry.height > at && !this.isBest(entry)) entry = this.upFrom(entry);
    return fromHex(entry.height === at ? entry.id : this.best[at].id, 32);
  }

  account(address) {
    const { balance, nonce, keys } = this.accounts.get(address) ?? EMPTY;
    let waiting = 0n;
    for (const entry of this.best.slice(Math.max(1, this.best.length - REWARD_WAIT + 1))) if (entry.miner === address) waiting += entry.reward + entry.fees;
    // `generation` counts key changes: 0 is the first keys, whose fingerprint is the address.
    return { balance: balance + waiting, spendable: balance, nonce, keys, keysStored: keys.length > 0, generation: Math.max(0, keys.length - 1) };
  }

  payment(id) { return this.payments.get(id); }

  nextTarget(parent, time) { return nextTarget(this.network, parent, time); }

  // One second after the middle of the last 11 blocks, and on mainnet's rules not far behind the newest of them.
  earliestTime(parent) { return earliestTime(this.network, parent); }

  // Checks everything a header can show by itself. Cheap rules come first, mining work last.
  // `cachedOnly`: check the work only with a RandomX key that is already cached (the alarm's check of a refused branch: 1.2.4).
  checkHeader(block, parent, { saved = false, cachedOnly = false } = {}) {
    const cheat = reason => new Refused(reason, { cheat: true });
    if (parent.broken || this.broken.has(block.id)) throw cheat('This block is broken or follows a broken one.');
    if (block.previous !== parent.id || block.height !== parent.height + 1) throw cheat('This block has the wrong height or parent.');
    if (block.time < this.earliestTime(parent)) throw cheat("This block's time is too old.");
    // A block from our own disk was checked when it was saved, by the rules of that day: it still loads.
    const agreed = this.network.checkpoints?.[block.height];
    if (agreed && agreed !== block.id && !saved) throw new Refused(`This is not the block the network has at height ${block.height}: this version has a checkpoint there.`); // not `cheat`: a node on an old side branch is lost, not lying
    const target = this.nextTarget(parent, block.time);
    if (!saved) {
      if (block.time > this.now() + CLOCK_AHEAD) throw new Refused("This block's time is too far ahead.", { later: true });
      if (this.workHash(block.header, block.height, parent, cachedOnly) > target) throw cheat('This block does not have enough work.');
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
    const more = entry.work > this.tip.work;
    const tooDeep = more && !saved && this.tooDeep(entry);
    const wins = more && !tooDeep;
    const before = this.tip;
    const returned = wins ? this.switchTo(entry, block.payments) : [];
    // Only blocks that were fully checked are saved. A block on a losing branch waits in memory until it wins.
    if (saved) entry.place = savedAt;
    else if (wins) entry.place = this.store.append(bytes);
    else entry.bytes = bytes;
    this.entries.set(entry.id, entry);
    if (entry.bytes) this.keepSide(entry);
    if (wins && !saved) this.tipSince = this.now(); // when this node got its newest block, by its own clock (for the alarm)
    if (tooDeep) this.noteRefused(entry);
    if (wins && !saved && entry.parent !== before) this.noteReorg(before, entry);
    if (wins) this.onChange({ returned });
    return entry;
  }

  // This node moved from `before` to the branch that ends in `entry`.
  noteReorg(before, entry) {
    let fork = before;
    while (!this.isBest(fork)) fork = fork.parent;
    const reorg = { time: this.now(), depth: before.height - fork.height, from: fork.height + 1, left: before.id, tip: entry.id, height: entry.height };
    this.reorgs.push(reorg);
    if (this.reorgs.length > MAX_NOTED) this.reorgs.shift();
    this.onReorg(reorg);
  }

  // A branch with more work than ours that this node does not follow. Each of its blocks arrives here, so one
  // branch is one note, kept under its first block. `claimed`: the work the other node says its branch has, when only
  // the branch's first headers were checked (peers.js, a branch that splits too far back).
  noteRefused(entry, claimed = entry.work) {
    if (this.isBest(entry)) return; // our own chain is never a refused branch (1.2.4)
    let first = entry;
    while (!this.isBest(this.upFrom(first))) first = this.upFrom(first);
    const fork = this.upFrom(first);
    const known = this.refused.get(first.id);
    const note = {
      first: known?.first ?? this.now(), time: this.now(), depth: this.tip.height - fork.height, from: fork.height + 1,
      tip: entry.id, height: entry.height, ahead: String((claimed > entry.work ? claimed : entry.work) - this.tip.work), checkpoint: fork.height < this.checkpointHeight(),
    };
    this.refused.delete(first.id);
    this.refused.set(first.id, note);
    if (this.refused.size > MAX_NOTED) this.refused.delete(this.refused.keys().next().value);
    if (!known) this.onRefused(note);
  }

  synced() {
    const { syncedAge = Infinity, minWork = 0n, checkpoints = {} } = this.network;
    // A chain without the newest checkpoint isn't the network's, however much work it has: a made-up chain that stops
    // below it must not count as caught up, or the real branch would be refused as too deep (outside report, 17 Dec).
    const newest = Math.max(0, ...Object.keys(checkpoints).map(Number));
    return !this.alone && this.tip.height > 0 && this.tip.time >= this.now() - syncedAge && this.tip.work >= minWork
      && this.checkpointHeight() === newest;
  }

  blockBytes(entry) { return entry.bytes ?? this.store.read(entry.place); }
  // True if moving to the branch that ends in `entry` would rewrite more of our blocks than the network allows.
  // The limit only counts once this node has caught up with the network (see rules.js).
  tooDeep(entry) {
    let fork = entry;
    while (!this.isBest(fork)) fork = this.upFrom(fork);
    if (fork.height < this.checkpointHeight()) return true; // never below a checkpoint, caught up or not
    if (!this.synced()) return false;
    return this.tip.height - fork.height > (this.network.maxReorg ?? Infinity);
  }

  // Keeps a losing branch's block in memory, within `maxSide` bytes: past it, the oldest go first.
  keepSide(entry) {
    this.side.set(entry.id, entry);
    this.sideBytes += entry.bytes.length;
    while (this.sideBytes > this.maxSide) this.dropSide(this.side.values().next().value);
  }
  leaveSide(entry) {
    if (this.side.delete(entry.id)) this.sideBytes -= entry.bytes.length;
    entry.bytes = undefined;
  }
  // Forgets a block of a losing branch and every block built on it. A block always comes after its parent, so one
  // pass in the order they came finds them all. If its branch shows up again, its blocks are fetched again.
  dropSide(first) {
    const gone = new Set([first]);
    for (const entry of this.side.values()) if (gone.has(entry.parent)) gone.add(entry);
    for (const entry of gone) {
      this.leaveSide(entry);
      this.entries.delete(entry.id);
    }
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
          this.leaveSide(next);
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
    // The bridge: first pay what is due, then take this block's bridge items in their order (bridge.js).
    const rule = this.network.bridge;
    let bridge = this.bridge;
    const bridgeItems = [];
    let credits = [];
    if (rule && entry.height >= rule.from) {
      const started = startBlock(bridge, entry.height, rule);
      bridge = started.state;
      credits = started.credits;
      for (const credit of credits) give(credit.to, credit.amount);
    }
    for (const payment of payments) {
      if (payment.kind === 'bridgeRelease' || payment.kind === 'bridgeControl') {
        if (!rule) throw refuse('This network has no bridge.');
        // Saved blocks were checked before they were saved, like their payments' signatures.
        const options = entry.checked ? { verify: () => true } : undefined;
        try {
          bridge = payment.kind === 'bridgeRelease'
            ? applyRelease(bridge, payment, entry.height, this.network, options)
            : applyControl(bridge, payment, entry.height, this.network, options);
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          throw refuse(error.message); // in a block, anything the rule refuses makes the block invalid
        }
        bridgeItems.push(slimItem(payment, entry.height));
        continue;
      }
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
      if (payment.kind === 'keyChange' && generation + 1 > this.mostKeyChanges) this.mostKeyChanges = generation + 1;
    }
    // This reward can be spent from the next block on.
    const rewarded = entry.height - REWARD_WAIT + 1;
    if (rewarded > 0) give(this.best[rewarded].miner, this.best[rewarded].reward + this.best[rewarded].fees);

    entry.bridgeBefore = this.bridge;
    entry.bridgeItems = bridgeItems;
    entry.bridgeCredits = credits.map(({ to, amount }) => ({ to, amount }));
    for (const { to, amount } of entry.bridgeCredits) {
      if (!this.bridgeCredits.has(to)) this.bridgeCredits.set(to, []);
      this.bridgeCredits.get(to).push({ height: entry.height, amount });
    }
    this.bridge = bridge;
    this.bridgeLog.push(...bridgeItems);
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
      if (payment.amount) this.sent.set(payment.from, (this.sent.get(payment.from) ?? 0n) + payment.amount);
    }
    this.best.push(entry);
  }

  // Takes the last block off the winning chain.
  undo() {
    const entry = this.best.pop();
    if (entry.bridgeBefore) {
      this.bridge = entry.bridgeBefore;
      this.bridgeLog.length -= entry.bridgeItems.length;
    }
    for (const { to } of [...(entry.bridgeCredits ?? [])].reverse()) {
      const list = this.bridgeCredits.get(to);
      list.pop();
      if (!list.length) this.bridgeCredits.delete(to);
    }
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
      if (payment.amount) {
        const left = this.sent.get(payment.from) - payment.amount;
        if (left) this.sent.set(payment.from, left);
        else this.sent.delete(payment.from);
      }
    }
    entry.before = entry.payments = entry.bridgeBefore = entry.bridgeItems = entry.bridgeCredits = undefined;
  }
}
