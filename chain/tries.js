// Refused tries: payments this node refused because they didn't have two valid signatures, counted for each sending
// address. The count is kept in refused.json, next to the blocks.
//
// Only a payment that got as far as the signature check is counted (queue.js): its counter was the next one, its keys
// were the address's own, and the address held enough for it. So the number for an address is the number of tries to
// spend its coins without its keys. A payment for more than the address holds stops earlier and isn't counted.
//
// It counts tries, not people: anyone can send as many as the node's limits allow. The same bytes are counted once
// while the node remembers them (the newest 10,000, until it stops). Only tries that reach this node are counted: a
// try made on another node is refused there and never passed on.
//
// What is kept for an address: the number of tries, and when the first and the last one came. Nothing about who sent
// them is kept: no IP address, no port.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const MAX_ADDRESSES = 1000; // lines in the file, so nobody can fill the disk. When full, the address with the fewest tries goes
const MAX_SEEN = 10_000; // fingerprints of counted payments
const SAVE_AFTER = 5000; // milliseconds from a new try to the write, so a burst of tries is one write
const FILE_VERSION = 1;

export class Tries {
  constructor({ file, log = () => {}, maxAddresses = MAX_ADDRESSES, maxSeen = MAX_SEEN, saveAfter = SAVE_AFTER, now = Date.now }) {
    Object.assign(this, { file, log, maxAddresses, maxSeen, saveAfter, now });
    this.addresses = new Map(); // address -> { tries, first, last }
    this.total = 0; // every try counted, also for addresses that have gone from the list since
    this.seen = new Set(); // sha256 of the whole bytes of each counted payment
    this.load();
  }

  // A file that can't be read is put aside, never written over.
  load() {
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      if (saved.version !== FILE_VERSION || typeof saved.addresses !== 'object' || !saved.addresses || !Number.isSafeInteger(saved.total) || saved.total < 0) throw new Error('not a refused tries file');
      for (const [address, { tries, first, last }] of Object.entries(saved.addresses)) {
        if (!/^0x[0-9a-f]{64}$/.test(address) || ![tries, first, last].every(Number.isSafeInteger) || tries < 1) throw new Error(`a wrong line for ${address.slice(0, 20)}`);
        this.addresses.set(address, { tries, first, last });
      }
      this.total = saved.total;
    } catch (error) {
      const aside = `${this.file}.unreadable-${Math.floor(this.now() / 1000)}`;
      renameSync(this.file, aside);
      this.addresses.clear();
      this.total = 0;
      this.log(`The refused tries file couldn't be read (${error.message}). It was moved to ${aside}, and the count starts empty.`);
    }
  }

  // Counts one refused payment from `address`. `print` is the sha256 of all its bytes. False if these bytes were
  // counted before.
  add(address, print) {
    if (this.seen.has(print)) return false;
    if (this.seen.size >= this.maxSeen) this.seen.delete(this.seen.values().next().value);
    this.seen.add(print);
    const at = Math.floor(this.now() / 1000);
    let line = this.addresses.get(address);
    if (!line) {
      if (this.addresses.size >= this.maxAddresses) this.addresses.delete(this.fewest());
      line = { tries: 0, first: at, last: at };
      this.addresses.set(address, line);
    }
    line.tries += 1;
    line.last = at;
    this.total += 1;
    if (!this.saveAfter) this.save();
    else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.save();
      }, this.saveAfter);
      this.timer.unref?.();
    }
    return true;
  }

  // The address that goes when the list is full: the fewest tries, and of those the one not tried for longest.
  fewest() {
    let found = null;
    let least = null;
    for (const [address, line] of this.addresses) {
      if (!least || line.tries < least.tries || (line.tries === least.tries && line.last < least.last)) [found, least] = [address, line];
    }
    return found;
  }

  count(address) { return this.addresses.get(address)?.tries ?? 0; }

  // The whole file each time, under another name first, so a crash leaves the old file or the new one.
  save() {
    const text = JSON.stringify({ version: FILE_VERSION, total: this.total, addresses: Object.fromEntries(this.addresses) });
    if (text === this.saved || (!this.total && !existsSync(this.file))) return;
    try {
      rmSync(`${this.file}.new`, { force: true }); // a name planted there (a link to a file elsewhere) is removed first and never written through (1.2.8)
      writeFileSync(`${this.file}.new`, text, { flag: 'wx' });
      renameSync(`${this.file}.new`, this.file);
      this.saved = text;
      this.failed = false;
    } catch (error) {
      if (!this.failed) this.log(`The refused tries couldn't be saved (${error.message}). The count carries on in memory and is saved at the next try.`);
      this.failed = true;
    }
  }

  close() {
    clearTimeout(this.timer);
    this.timer = null;
    this.save();
  }
}
