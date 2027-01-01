// Looks for new blocks in separate threads, so the node can keep working.
import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { Worker } from 'node:worker_threads';
import { encodeHeader, paymentsHash } from './block.js';
import { concat } from './bytes.js';
import { Refused } from './refused.js';

const REFRESH = 10_000; // new payments and a new time, in milliseconds
const QUIET = 15_000; // at start, no "mining paused" message while the first peers connect
const LOADING_QUIET = 3_000; // ... and no "loading the chain" for a node that is up to date and catches up at once
const MINUTES = 30; // how much hashrate history to keep, one number a minute
const KEEP_JOBS = 20; // as work.js keeps for programs that mine through the API
const KEEP_MINED = 100_000; // how many ids of blocks this node mined to remember
const dayOf = time => new Date(time).toISOString().slice(0, 10); // the UTC date

// RandomX's big table (fast mode) takes 2,080 MiB, 256 more while it is built, and the node checks blocks with 256 MiB of its own.
// A system that has less than that left doesn't refuse it: Linux stops the whole program once the table fills up. So it is made
// only on a computer with 4 GiB or more that, on Linux, has this much left right now (1.2.5).
const ROOM = 2800 * 2 ** 20;
// What this program can still take on Linux: what the system can hand out (MemAvailable: with the file cache it can give back, which
// "free" memory leaves out), or less under a limit of its service or container. process.availableMemory() says only one of the two and
// sees only the nearest group, so every group from this program's own up to the top is read here, of both kinds (cgroup v2 and v1).
export function linuxLeft(read = path => readFileSync(path, 'utf8')) {
  const text = path => { try { return read(path); } catch { return ''; } };
  const number = path => { const said = text(path).trim(); return /^\d+$/.test(said) ? Number(said) : Infinity; }; // "max", or no such file: no limit
  const kB = /^MemAvailable:\s+(\d+) kB/m.exec(text('/proc/meminfo'));
  let left = kB ? Number(kB[1]) * 1024 : freemem();
  for (const [, names, group] of text('/proc/self/cgroup').matchAll(/^\d+:([^:]*):(.*)$/gm)) {
    const old = names.split(',').includes('memory');
    if (names && !old) continue;
    const top = old ? '/sys/fs/cgroup/memory' : '/sys/fs/cgroup', parts = group.split('/').filter(Boolean);
    for (let n = parts.length; n >= 0; n--) {
      const at = [top, ...parts.slice(0, n)].join('/');
      const limit = old ? number(`${at}/memory.limit_in_bytes`) : Math.min(number(`${at}/memory.max`), number(`${at}/memory.high`));
      const used = number(`${at}/${old ? 'memory.usage_in_bytes' : 'memory.current'}`);
      if (limit === Infinity || used === Infinity) continue;
      const cache = (old ? /^total_inactive_file (\d+)/m : /^inactive_file (\d+)/m).exec(text(`${at}/memory.stat`)); // given back when it is needed
      left = Math.min(left, Math.max(0, limit - used + (cache ? Number(cache[1]) : 0)));
    }
  }
  return left;
}
export function roomForTable({ total = totalmem(), left = process.platform === 'linux' ? linuxLeft() : Infinity } = {}) {
  if (total < 4 * 2 ** 30) return { room: false, why: `this computer has ${Math.round(total / 2 ** 20).toLocaleString('en-GB')} MB of memory` };
  return left >= ROOM ? { room: true } : { room: false, why: `only ${Math.round(left / 2 ** 20).toLocaleString('en-GB')} MB of memory are left here` };
}

export class Miner {
  // `paused()`: why mining should wait, or false: 'peers' when the node has no other node to talk to on a public network,
  // 'loading' while it is still loading the chain (node.js).
  // `behind()`: true while the node still has blocks to fetch from another node.
  // `fast`: RandomX in fast mode, with the big table: true, false, or (not given) if there is room for it when the first RandomX block comes.
  constructor({ chain, queue, address, threads = 1, log = () => {}, paused = () => false, behind = () => false, now = Date.now, fast, roomFor = roomForTable }) {
    Object.assign(this, { chain, queue, address, log, paused, behind, now, fast, roomFor });
    this.mode = null; // how it mines: 'scrypt', 'RandomX' (starting), then 'RandomX, fast' or 'RandomX, light' (from its threads)
    this.today = { day: dayOf(now()), closest: null, nearMisses: 0 }; // "best try" since 00:00 UTC (odds.js), on this computer only
    this.waiting = false;
    this.job = new Int32Array(new SharedArrayBuffer(4)); // threads stop as soon as this number changes
    this.tries = new BigInt64Array(new SharedArrayBuffer(8)); // every try of every thread, for the hashrate
    this.samples = [[Date.now(), 0n]];
    this.started = Date.now();
    this.history = []; // tries a second, one number for each minute, oldest first
    this.bodies = { tip: null, jobs: new Map() }; // job -> its payments, for the newest block only
    this.mined = new Set(); // ids of blocks this node mined itself (not other nodes paying the same address)
    let last = 0n;
    this.minuteTimer = setInterval(() => {
      const now = Atomics.load(this.tries, 0);
      this.history.push(Math.round(Number(now - last) / 60));
      last = now;
      if (this.history.length > MINUTES) this.history.shift();
    }, 60_000);
    this.minuteTimer.unref?.();
    this.workers = Array.from({ length: threads }, (_, index) => {
      const worker = new Worker(new URL('./miner-thread.js', import.meta.url), { workerData: { job: this.job, tries: this.tries, index } });
      worker.on('message', message => (message.mode ? (this.mode = message.mode) : message.header ? this.found(message) : this.tried(message.worth, { near: message.near })));
      worker.on('error', error => { throw error; });
      return worker;
    });
    this.timer = setInterval(() => this.update(), REFRESH);
    this.update();
  }

  // Tries a second over about the last minute. Not part of any rule: only for people watching.
  hashrate() {
    const now = Date.now();
    // At most one sample a second is kept, however often the status is read (1.2.7: each read left one for a minute).
    if (this.samples.length > 2 && now - this.samples.at(-2)[0] < 1000) this.samples.pop();
    this.samples.push([now, Atomics.load(this.tries, 0)]);
    while (this.samples.length > 2 && now - this.samples[1][0] > 60_000) this.samples.shift();
    const [[then, before], [, after]] = [this.samples[0], this.samples.at(-1)];
    return now - then < 1000 ? 0 : Math.round(Number(after - before) / ((now - then) / 1000));
  }

  // Tries a second since the miner started.
  average() {
    const seconds = (Date.now() - this.started) / 1000;
    return seconds < 1 ? 0 : Math.round(Number(Atomics.load(this.tries, 0)) / seconds);
  }

  // Starts over on top of the newest block.
  update() {
    const { chain } = this;
    if (this.closed) return;
    const why = this.paused(); // 'peers', 'loading' (the chain isn't all here yet), or false
    if (why) {
      Atomics.add(this.job, 0, 1); // threads stop
      // Right after the start, peers are still connecting and a node that is up to date catches up in a second: wait a
      // little before saying so (not once it has mined).
      const quiet = why === 'loading' ? LOADING_QUIET : QUIET;
      if (this.announced !== why && (this.hasMined || Date.now() - this.started >= quiet)) {
        this.log(why === 'loading' ? 'Loading the chain. Mining starts when it is complete.' : 'No peers, mining paused. It starts again when another node connects.');
        this.announced = why;
      }
      this.waiting = why;
      return;
    }
    if (this.announced) this.log(this.announced === 'loading' ? 'The chain is complete. Mining now.' : 'Peers found, mining again.');
    this.waiting = false;
    this.announced = false;
    this.hasMined = true;
    const body = concat(...this.queue.pick().map(payment => payment.bytes));
    const time = Math.max(chain.now(), chain.earliestTime(chain.tip));
    const header = encodeHeader({
      height: chain.tip.height + 1,
      previous: chain.tip.id,
      payments: paymentsHash(body),
      miner: this.address,
      time,
      nonce: 0,
    });
    const job = Atomics.add(this.job, 0, 1) + 1;
    // The payments of the last jobs on this tip: a block found for one of them, while a refresh came in between, is as good as
    // one for the newest (1.2.7: it was thrown away).
    if (this.bodies.tip !== chain.tip.id) this.bodies = { tip: chain.tip.id, jobs: new Map() };
    this.bodies.jobs.set(job, body);
    if (this.bodies.jobs.size > KEEP_JOBS) this.bodies.jobs.delete(this.bodies.jobs.keys().next().value);
    const switched = chain.network.randomx;
    const key = switched && chain.tip.height + 1 >= switched.from ? chain.keyFor(chain.tip.height + 1, chain.tip) : null;
    // The work this job needs, said at once; the threads add 'fast' or 'light' when they start (a fast dataset takes seconds to build).
    if (key && this.fast === undefined) {
      const { room, why } = this.roomFor(); // once: later the table itself is what takes the room
      this.fast = room;
      if (!room) this.log(`Mining RandomX with the small table (256 MB): ${why}. The big one makes a thread about six times as fast, and needs a computer with 4 GB and about 2.8 GB free. It looks again at the next start.`);
    }
    if (!key) this.mode = 'scrypt';
    else if (!this.mode?.startsWith('RandomX')) this.mode = 'RandomX';
    for (const worker of this.workers) worker.postMessage({ job, header, target: chain.nextTarget(chain.tip, time), key, fast: this.fast, threads: this.workers.length });
  }

  // A try a thread reported (odds.js `tryWorth`): a closer one, a near-miss (worth at least 0.1% of a block) or a block.
  // Keeps the closest of the day and counts the near-misses, from 00:00 UTC.
  tried(worth, { near = false, block = false } = {}) {
    const day = dayOf(this.now());
    if (day !== this.today.day) this.today = { day, closest: null, nearMisses: 0 };
    this.today.closest = Math.max(this.today.closest ?? 0, worth);
    if (near && !block) this.today.nearMisses++;
  }

  best() {
    const day = dayOf(this.now());
    return day === this.today.day ? { ...this.today } : { day, closest: null, nearMisses: 0 };
  }

  found({ job, header, worth }) {
    if (worth !== undefined) this.tried(worth, { block: true });
    const body = this.bodies.tip === this.chain.tip.id ? this.bodies.jobs.get(job) : undefined;
    if (this.closed || this.waiting || body === undefined) return; // too late: the chain has a newer block, or mining is paused
    try {
      const { height, id } = this.chain.add(concat(header, body)); // the node calls update() when this changes the chain
      this.mined.add(id);
      if (this.mined.size > KEEP_MINED) this.mined.delete(this.mined.values().next().value);
      // While catching up, another node is known to be far ahead, so a block found on the old tip is soon replaced:
      // say so. A node that is only alone (one node on a local network, or a seed nobody has joined yet) isn't behind.
      this.log(this.behind() ? `Mined block ${height} on an old tip while syncing (it won't count).` : `Mined block ${height}.`);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      this.log(`A mined block was refused: ${error.message}`);
      this.update();
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    clearInterval(this.minuteTimer);
    Atomics.add(this.job, 0, 1);
    await Promise.all(this.workers.map(worker => worker.terminate()));
  }
}
