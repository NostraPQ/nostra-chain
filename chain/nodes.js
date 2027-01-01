// The node count, on a node started with --count-nodes (the testnet's seed node): how long each announced reward
// address has had a node up. It is kept in nodes.json, next to the blocks.
//
// What is kept for an address: when it was first and last seen, the seconds it counted, its longest run, the version
// of its node, and when it reached the time needed. Nothing about the connection is kept or shown: no IP address,
// no port.
//
// A stretch of time counts for an address when a node that announced it was connected at both ends of it, had caught
// up with the chain, and passed its last spot check (peers.js). The time is a total: a node that was off, or lost
// its connection when the seed node restarted, carries on where it was.
//
// With `from` (--count-from, the start of a season) no time before that moment counts and nobody is listed before
// it. Who is there is followed all the same, so a node that was up before the start counts from the start itself.
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

// `needed`: seconds up for the reward. `tick`: how often it counts, in milliseconds. `entryAfter`: seconds an
// address must count before it gets a line in the file. `checkEvery`: milliseconds between spot checks, about.
export const SEASON = { needed: 72 * 60 * 60, tick: 60_000, entryAfter: 10 * 60, checkEvery: 10 * 60_000 };
export const QUICK = { needed: 2 * 60, tick: 5_000, entryAfter: 10, checkEvery: 20_000 }; // for trying it on one computer

const MAX_NODES = 10_000; // lines in the file, so nobody can fill the disk
const STALE = 7 * 24 * 60 * 60; // a line not seen for this many seconds is dropped when room is needed ...
const KEPT = 60 * 60; // ... unless it counted this many seconds
const FILE_VERSION = 1;

export class NodeLog {
  constructor({ peers, file, log = () => {}, needed = SEASON.needed, tick = SEASON.tick, entryAfter = SEASON.entryAfter, from = 0, maxNodes = MAX_NODES, now = Date.now }) {
    Object.assign(this, { peers, file, log, needed, tick, entryAfter, from, maxNodes, now }); // `from` in milliseconds, 0 for none
    this.nodes = new Map(); // address -> { firstSeen, lastSeen, seconds, longest, version, qualifiedAt }
    this.waiting = new Map(); // address -> { firstSeen, seconds }: counting, but not long enough for a line yet
    this.online = new Map(); // address -> version, at the last count
    this.runs = new Map(); // address -> seconds counted in a row, up to the last count
    this.last = this.now(); // when it last counted
    this.carry = 0; // milliseconds counted that don't make a whole second yet
    this.updated = Math.floor(this.last / 1000);
    this.load();
  }

  // A file that can't be read is put aside, never written over: it may hold hours that can be saved by hand.
  load() {
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      if (saved.version !== FILE_VERSION || typeof saved.nodes !== 'object' || !saved.nodes) throw new Error('not a node count file');
      for (const [address, line] of Object.entries(saved.nodes)) {
        const { firstSeen, lastSeen, seconds, longest, version, qualifiedAt = null } = line;
        if (!/^0x[0-9a-f]{64}$/.test(address) || ![firstSeen, lastSeen, seconds, longest].every(Number.isSafeInteger)) throw new Error(`a wrong line for ${address.slice(0, 20)}`);
        this.nodes.set(address, { firstSeen, lastSeen, seconds, longest, version: String(version), qualifiedAt: Number.isSafeInteger(qualifiedAt) ? qualifiedAt : null });
      }
      this.updated = Number.isSafeInteger(saved.updated) ? saved.updated : this.updated;
      this.leaveOut();
    } catch (error) {
      const aside = `${this.file}.unreadable-${Math.floor(this.now() / 1000)}`;
      renameSync(this.file, aside);
      this.nodes.clear();
      this.log(`The node count file couldn't be read (${error.message}). It was moved to ${aside}, and the count starts empty.`);
    }
  }

  // Lines from before `from` are another season's: their hours and their places don't count in this one (1.2.7: they carried on). A line
  // of this season was first seen at `from` or later, so a restart in the middle of it changes nothing. The old file is kept beside it.
  leaveOut() {
    const start = Math.floor(this.from / 1000), old = [...this.nodes].filter(([, line]) => line.firstSeen < start);
    if (!old.length) return;
    const aside = `${this.file}.before-${start}`;
    if (!existsSync(aside)) copyFileSync(this.file, aside);
    for (const [address] of old) this.nodes.delete(address);
    this.log(`${old.length} address${old.length === 1 ? '' : 'es'} in the node count ${old.length === 1 ? 'was' : 'were'} counted before the start given with --count-from, so ${old.length === 1 ? 'it starts' : 'they start'} again. The count from before is kept in ${aside}.`);
  }

  start() {
    this.timer = setInterval(() => this.count(), this.tick);
    this.timer.unref?.();
  }

  // Counts the time since the last count for every address that was there then and is there now.
  count() {
    const now = this.now();
    if (now < this.from) { // before the start: only follow who is there
      this.last = now;
      this.online = this.peers.counted();
      this.updated = Math.floor(now / 1000);
      return this.save();
    }
    // Whole seconds, with the rest carried to the next count. After a gap of more than two ticks (the computer slept,
    // or the node was busy) only two ticks are counted: nobody can say what happened in between.
    this.carry += Math.max(0, Math.min(now - Math.max(this.last, this.from), 2 * this.tick));
    this.last = now;
    const elapsed = Math.floor(this.carry / 1000);
    this.carry -= elapsed * 1000;
    const at = Math.floor(now / 1000);
    const online = this.peers.counted();
    for (const [address, version] of online) {
      const stayed = this.online.has(address);
      const run = stayed ? (this.runs.get(address) ?? 0) + elapsed : 0;
      this.runs.set(address, run);
      let line = this.nodes.get(address);
      if (!line) {
        const waiting = this.waiting.get(address) ?? { firstSeen: at, seconds: 0 };
        if (stayed) waiting.seconds += elapsed;
        if (waiting.seconds < this.entryAfter || !this.room()) {
          if (this.waiting.size < this.maxNodes || this.waiting.has(address)) this.waiting.set(address, waiting);
          continue;
        }
        this.waiting.delete(address);
        line = { firstSeen: waiting.firstSeen, lastSeen: at, seconds: waiting.seconds, longest: 0, version, qualifiedAt: null };
        this.nodes.set(address, line);
      } else if (stayed) line.seconds += elapsed;
      line.lastSeen = at;
      line.version = version;
      line.longest = Math.max(line.longest, run);
      if (line.qualifiedAt === null && line.seconds >= this.needed) line.qualifiedAt = at;
    }
    for (const address of this.runs.keys()) if (!online.has(address)) this.runs.delete(address);
    for (const address of this.waiting.keys()) if (!online.has(address)) this.waiting.delete(address); // it starts again next time
    this.online = online;
    this.updated = at;
    this.save();
  }

  // True if there is room for one more line. When full, lines that counted little and weren't seen for a week go.
  room() {
    if (this.nodes.size < this.maxNodes) return true;
    const now = Math.floor(this.now() / 1000);
    for (const [address, line] of this.nodes) if (line.seconds < KEPT && now - line.lastSeen > STALE) this.nodes.delete(address);
    return this.nodes.size < this.maxNodes;
  }

  // The whole file each time, under another name first, so a crash leaves the old file or the new one.
  save() {
    const text = JSON.stringify({ version: FILE_VERSION, updated: this.updated, needed: this.needed, nodes: Object.fromEntries(this.nodes) });
    if (text === this.saved) return;
    try {
      rmSync(`${this.file}.new`, { force: true }); // a name planted there (a link to a file elsewhere) is removed first and never written through (1.2.8)
      writeFileSync(`${this.file}.new`, text, { flag: 'wx' });
      renameSync(`${this.file}.new`, this.file);
      this.saved = text;
      this.failed = false;
    } catch (error) {
      if (!this.failed) this.log(`The node count couldn't be saved (${error.message}). It keeps counting in memory and tries again.`);
      this.failed = true;
    }
  }

  // For GET /api/nodes. Those that reached the time needed come first, in the order they reached it, then the rest
  // by time counted. So "the first 50" are the first 50 rows with `qualified`.
  view(limit = 200) {
    const rows = [...this.nodes].map(([address, { firstSeen, lastSeen, seconds, longest, version, qualifiedAt }]) => ({
      address, version, firstSeen, lastSeen, seconds,
      hours: Math.floor(seconds / 360) / 10, // one decimal, rounded down
      longest,
      online: this.online.has(address),
      qualified: qualifiedAt !== null,
      qualifiedAt,
    }));
    rows.sort((a, b) => (a.qualified && b.qualified ? a.qualifiedAt - b.qualifiedAt || a.firstSeen - b.firstSeen : b.qualified - a.qualified || b.seconds - a.seconds || a.firstSeen - b.firstSeen));
    return {
      updated: this.updated,
      needed: this.needed,
      from: this.from ? Math.floor(this.from / 1000) : null, // when counting starts or started, if a start was set
      online: [...this.nodes.keys()].filter(address => this.online.has(address)).length, // listed addresses with a node up now
      others: this.peers.unnamed, // connected nodes that announced no reward address
      total: rows.length,
      qualified: rows.filter(row => row.qualified).length,
      nodes: rows.slice(0, limit),
    };
  }

  close() {
    clearInterval(this.timer);
    this.save();
  }
}
