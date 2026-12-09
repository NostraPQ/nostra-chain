// Nodes talking to each other, without encryption. Other computers can only connect if the node is started with --public.
//
// A message is: type 1 | length 4 | content. A node first asks for headers, which are small but prove the
// mining work. It only downloads blocks from a chain with more work than its own, so nobody can fill its
// disk or memory cheaply. Anyone who breaks these rules is disconnected.
import { randomBytes, randomInt } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { setImmediate as breathe } from 'node:timers/promises';
import { decodeAddress, encodeAddress } from './address.js';
import { blockId, decodeHeader, HEADER_SIZE } from './block.js';
import { concat, fromHex, fromNumber, toHex, toNumber } from './bytes.js';
import { workOf } from './difficulty.js';
import { MAX_PAYMENT_SIZE } from './payment.js';
import { home } from './limits.js';
import { Refused } from './refused.js';
import { MAX_BLOCK_SIZE } from './rules.js';

export const HOST = '127.0.0.1'; // this computer only

// Another node is a port on this computer, or an address like node.example.org:4300
export function readPeer(text) {
  const [, host = HOST, port] = /^(?:([a-z0-9.-]+):)?(\d{1,5})$/i.exec(text) ?? [];
  if (!port || Number(port) < 1 || Number(port) > 65535) throw new Error('--peer must be a port, or an address like node.example.org:4300.');
  return { host, port: Number(port) };
}
export const TYPES = { hello: 1, getHeaders: 2, headers: 3, getBlock: 4, block: 5, payment: 6, tip: 7, about: 8 };

const MAX_LOCATOR = 64;
const MAX_HEADERS = 500; // in one message
const MAX_PLANNED = 50_000; // blocks to download from one node in one go
const MAX_UNSENT = 4_000_000; // bytes waiting for a slow node
const AHEAD = 16; // blocks asked for ahead of the one being checked while catching up, so a far-away node doesn't cost a round trip for each
const BAN = 24 * 60 * 60 * 1000; // how long a node that broke a rule is shut out, in milliseconds
const MAX_BANS = 10_000;
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
const PAYMENT_RATE = 20; // payments a second one node may send us, on average
const PAYMENT_BURST = 200; // ... and at once, enough for a whole queue after hello
const MAX_STRIKES = 5; // payments with bad signatures before a node is banned
const ALONE_AFTER = 2 * 60_000; // with no other node for this long, a node no longer counts as caught up
const CATCH_UP = 10 * 60_000; // ... until it has caught up with the nodes it finds again, or this long after
const SLACK = 3n; // blocks of work another node may be ahead before this node counts as behind: a new block is announced a moment before it arrives
const LIMITS = {
  [TYPES.hello]: 72, // blockchain 32 | work 32 | mark 3 | level 1 | random number 4
  [TYPES.getHeaders]: MAX_LOCATOR * 32,
  [TYPES.headers]: MAX_HEADERS * HEADER_SIZE,
  [TYPES.getBlock]: 32,
  [TYPES.block]: MAX_BLOCK_SIZE, // empty means "I don't have it"
  [TYPES.payment]: MAX_PAYMENT_SIZE,
  [TYPES.tip]: 32, // how much work our chain has
  [TYPES.about]: 36, // version 3 | flags 1 | reward address 32
};

// Versions up to 0.3.3 ban a node that sends a message type they don't know, and they only take a hello of 72 bytes.
// So a hello never changes its size. Its last 8 bytes were a random number, there so a node notices a connection to
// itself, and older versions only compare it with their own. Newer versions say in it what they understand:
// "NST", then a level, then 4 random bytes. Level 1 and up: the node takes `about`. A node only sends a message to
// a node whose hello shows a level that has it, so an older node never gets a type it would ban for.
const MARK = Buffer.from('NST');
const LEVEL = 1;
const FLAGS = { open: 1, mining: 2 };

// What a node says about itself after hello: its version, whether other nodes can connect to it, whether it mines,
// and the address its owner chose for node rewards (zeros for none). Nothing here is signed or checked: an address
// is only shown in the node count (nodes.js), and whoever wants a reward has to prove the address is theirs.
export function encodeAbout({ version = '0.0.0', open = false, mining = false, reward } = {}) {
  const numbers = String(version).split('.').slice(0, 3).map(part => Math.min(255, parseInt(part, 10) || 0));
  while (numbers.length < 3) numbers.push(0);
  return concat(numbers, [(open ? FLAGS.open : 0) | (mining ? FLAGS.mining : 0)], reward ? decodeAddress(reward) : new Uint8Array(32));
}
export function decodeAbout(body) {
  const reward = body.subarray(4, 36);
  return {
    version: `${body[0]}.${body[1]}.${body[2]}`,
    open: Boolean(body[3] & FLAGS.open),
    mining: Boolean(body[3] & FLAGS.mining),
    reward: reward.some(byte => byte) ? encodeAddress(reward) : null,
  };
}

const cheat = reason => new Refused(reason, { cheat: true });
const size = (body, wanted) => {
  if (body.length !== wanted) throw cheat('A message had the wrong size.');
};

export const encodeMessage = (type, body = new Uint8Array(0)) => concat([type], fromNumber(body.length, 4), body);

// Reads messages one at a time. Memory is only set aside after the length is checked.
async function* readMessages(socket) {
  const head = Buffer.alloc(5);
  let filled = 0;
  let body = null;
  for await (const chunk of socket) {
    for (let at = 0; at < chunk.length;) {
      if (!body) {
        const count = chunk.copy(head, filled, at);
        at += count;
        filled += count;
        if (filled < head.length) continue;
        const length = head.readUInt32BE(1);
        if (!(length <= LIMITS[head[0]])) throw cheat('A message was too big or had an unknown type.');
        body = Buffer.alloc(length);
        filled = 0;
      }
      const count = chunk.copy(body, filled, at);
      at += count;
      filled += count;
      if (filled < body.length) continue;
      yield { type: head[0], body };
      body = null;
      filled = 0;
    }
  }
}

// IPv4 addresses can arrive written as IPv6 ("::ffff:1.2.3.4").
const plain = address => (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(address) ? address.slice(7) : address);

// Places for incoming nodes are limited, so idle connections can't take them all:
// - `reserve`: addresses of known nodes (the other testnet nodes). They always get in, and are never pushed out.
// - When every place is taken, a newcomer pushes out the node that has gone longest without sending anything useful
//   (a new header, block or payment), if that is longer than `grace`. A tip announcement alone doesn't count.
// - When more than half the places are taken, nodes that sent nothing useful for `idle` are dropped.
export class Peers {
  constructor({ chain, queue, submit, port, peers = [], log = () => {}, retry = 5000, keepalive = 30_000, patience = 30_000, batch = MAX_HEADERS, maxInbound = 64, open = false, maxPerHome = open ? 3 : maxInbound, ban = BAN, banLoopback = false, reserve = [], grace = 60_000, idle = 15 * 60_000, paymentRate = PAYMENT_RATE, aloneAfter = ALONE_AFTER, catchUp = CATCH_UP, onPeers = () => {}, about = {}, checkEvery = 0, oneLocal = false }) {
    Object.assign(this, { chain, queue, submit, port, log, retry, keepalive, patience, batch, maxInbound, open, maxPerHome, ban, banLoopback, grace, idle, paymentRate, aloneAfter, catchUp, onPeers, checkEvery, oneLocal });
    // A node that just started doesn't know what happened while it was off, or whether it was mining alone before:
    // it counts as caught up only once it has caught up with the nodes it finds.
    this.chain.alone = true;
    this.aloneSince = Date.now();
    this.rejoined = null;
    this.reserve = new Set(reserve.map(address => home(plain(address))));
    // home -> when the ban ends. Nodes on this computer aren't banned unless asked, so tests and local setups recover.
    this.bans = new Map();
    this.strikes = new Map(); // home -> payments with bad signatures it sent
    this.self = Buffer.concat([MARK, Buffer.from([LEVEL]), randomBytes(4)]);
    this.about = encodeAbout({ ...about, open });
    this.connections = new Set();
    this.relayed = { in: 0, out: 0 }; // blocks downloaded from peers, and blocks sent to peers that asked, since the start
    this.dials = new Set(peers);
    this.redials = new Set();
  }

  get count() { return [...this.connections].filter(peer => peer.ready).length; }
  // The most work we have reason to believe another node's chain has: what a node we chose says (one we connected
  // to, or one with a reserved place), or what any node has proved by sending headers with that work. A stranger's
  // word alone doesn't count, so nobody can make this node look behind. Not a rule: only for `behind` and the status.
  get knownWork() {
    let most = 0n;
    for (const peer of this.connections) {
      if (!peer.ready || peer.far) continue;
      const shown = peer.sync?.last?.work ?? 0n;
      const work = (peer.dialled !== undefined || peer.reserved) && peer.work > shown ? peer.work : shown;
      if (work > most) most = work;
    }
    return most;
  }

  // True while this node still has blocks to fetch: another node's chain has over `SLACK` blocks more work than ours.
  // This is what "synced" means to people. `chain.synced()` answers another question (whether the reorganisation
  // limit applies), and turns true `catchUp` after a node finds its peers, even when a long download isn't done.
  behind() { return this.knownWork > this.chain.tip.work + SLACK * workOf(this.chain.nextTarget(this.chain.tip)); }

  async start() {
    this.server = createServer(socket => {
      const from = home(plain(socket.remoteAddress ?? ''));
      const reserved = this.reserve.has(from);
      const inbound = [...this.connections].filter(peer => !peer.dialled);
      if (this.banned(from)) return socket.destroy();
      if (!reserved && inbound.filter(peer => peer.from === from).length >= this.maxPerHome) return socket.destroy(); // one visitor can't take every place
      if (inbound.length >= this.maxInbound) {
        const victim = this.leastUseful(inbound, reserved);
        if (victim) {
          victim.socket.destroy();
          this.connections.delete(victim);
        } else if (!reserved) return socket.destroy(); // reserved nodes get in even then: the operator listed them

      }
      return this.talk(socket, undefined, from, reserved);
    });
    await new Promise((resolve, reject) => this.server.once('error', reject).listen(this.port, this.open ? '0.0.0.0' : HOST, resolve));
    for (const to of this.dials) this.dial(to);
    this.timers = [
      setInterval(() => this.announce(), this.keepalive),
      setInterval(() => this.dropSilent(), Math.min(1000, this.patience)),
      setInterval(() => this.watchAlone(), Math.min(1000, this.aloneAfter / 4)),
    ];
    if (this.checkEvery) this.timers.push(setInterval(() => this.spotCheck(), Math.min(1000, this.checkEvery / 10)));
  }

  dial(to) {
    const { host, port } = readPeer(String(to));
    const socket = connect(port, host);
    socket.on('close', () => {
      if (this.closed || !this.dials.has(to)) return;
      const until = this.bans.get(home(socket.remoteAddress ?? '')) ?? 0;
      const timer = setTimeout(() => {
        this.redials.delete(timer);
        this.dial(to);
      }, Math.max(this.retry, until - Date.now()));
      this.redials.add(timer);
    });
    this.talk(socket, to);
  }

  // The incoming node to push out for a newcomer: never a reserved one, and only one that sent nothing useful for
  // `grace` (a reserved newcomer doesn't wait for that).
  leastUseful(inbound, forReserved) {
    const now = Date.now();
    const candidates = inbound.filter(peer => !peer.reserved && (forReserved || now - peer.useful > this.grace));
    return candidates.reduce((worst, peer) => (!worst || peer.useful < worst.useful ? peer : worst), null);
  }

  async talk(socket, dialled, from, reserved = false) {
    const now = Date.now();
    const peer = { socket, dialled, from, reserved, ready: false, work: 0n, sync: null, asked: 0, heard: now, useful: now, tokens: PAYMENT_BURST, filled: now };
    this.connections.add(peer);
    socket.on('error', () => {}); // a lost connection is normal. 'close' always follows.
    socket.setNoDelay?.(true); // messages are small and each one is awaited: holding one back to fill a packet costs a round trip
    socket.on('close', () => {
      this.connections.delete(peer);
      if (peer.ready) this.onPeers();
    });
    this.send(peer, TYPES.hello, concat(fromHex(this.chain.best[0].id), fromNumber(this.chain.tip.work, 32), this.self));
    try {
      for await (const { type, body } of readMessages(socket)) {
        peer.heard = Date.now();
        await this.handle(peer, type, body);
        await drained(socket); // a node that doesn't read its answers gets no more of them
      }
    } catch (error) {
      if (error instanceof Refused) {
        const address = socket.remoteAddress ?? '';
        if (error.cheat && !peer.harmless && (this.banLoopback || !LOOPBACK.test(address))) this.banFor(home(address));
        this.log(`Disconnected a node: ${error.message}`);
      }
      else if (!error.code) this.log(`Disconnected a node after an unexpected error: ${error.stack}`);
    }
    socket.destroy();
  }

  banned(from) {
    const until = this.bans.get(from);
    if (until && until <= Date.now()) this.bans.delete(from);
    return Boolean(until && until > Date.now());
  }

  banFor(from) {
    if (!from) return;
    if (this.bans.size >= MAX_BANS) this.bans.delete(this.bans.keys().next().value); // the oldest goes first
    this.bans.set(from, Date.now() + this.ban);
    this.log('Banned a node that broke a rule, for a day.');
  }

  send(peer, type, body) {
    if (peer.socket.destroyed) return;
    if (peer.socket.writableLength > MAX_UNSENT) peer.socket.destroy();
    else peer.socket.write(encodeMessage(type, body));
  }

  broadcast(type, body, except) {
    for (const peer of this.connections) if (peer.ready && peer !== except) this.send(peer, type, body);
  }
  announce() { this.broadcast(TYPES.tip, fromNumber(this.chain.tip.work, 32)); }
  sharePayment(payment, except) { this.broadcast(TYPES.payment, payment.bytes, except); }

  dropSilent() {
    const now = Date.now();
    const crowded = [...this.connections].filter(peer => !peer.dialled).length > this.maxInbound / 2;
    for (const peer of this.connections) {
      const late = peer.asked && now - peer.asked > this.patience;
      const silent = now - peer.heard > (peer.ready ? this.keepalive * 3 : this.patience);
      const idle = crowded && !peer.dialled && !peer.reserved && now - peer.useful > this.idle;
      if (late || silent || idle) peer.socket.destroy();
    }
  }

  // A node that was cut off can't know what the network did meanwhile. A miner whose internet drops may have mined
  // more than `maxReorg` blocks alone. So after `aloneAfter` with no other node, the chain no longer counts as caught
  // up, and the reorganisation limit doesn't stop it moving to the network's heavier chain when it's back. It counts
  // again once every node it talks to has no more work than it (or `catchUp` after it found nodes again). A node that
  // stays connected, like a shop's, is never affected: a private miner still can't reverse its payments.
  watchAlone() {
    const now = Date.now();
    const ready = [...this.connections].filter(peer => peer.ready);
    if (!ready.length) {
      this.aloneSince ??= now;
      this.rejoined = null;
      if (!this.chain.alone && now - this.aloneSince >= this.aloneAfter) {
        this.chain.alone = true;
        this.log('No other node for a while. Until this node catches up again, it will follow the chain with the most work, however far back it splits.');
      }
      return;
    }
    this.aloneSince = null;
    if (!this.chain.alone) return;
    this.rejoined ??= now;
    const caughtUp = ready.every(peer => !peer.sync && peer.work <= this.chain.tip.work);
    if (caughtUp || now - this.rejoined >= this.catchUp) {
      this.chain.alone = false;
      this.rejoined = null;
      for (const peer of ready) peer.far = false;
      this.log('Caught up with the other nodes again.');
    }
  }

  // At most `paymentRate` payments a second from one node, with room for a burst. The rest are ignored.
  takeToken(peer) {
    const now = Date.now();
    peer.tokens = Math.min(PAYMENT_BURST, peer.tokens + ((now - peer.filled) / 1000) * this.paymentRate);
    peer.filled = now;
    if (peer.tokens < 1) return false;
    peer.tokens--;
    return true;
  }

  // A node that keeps sending payments with bad signatures is banned, even when it could be an honest mistake.
  strike(peer) {
    const from = peer.from ?? home(plain(peer.socket.remoteAddress ?? ''));
    const count = (this.strikes.get(from) ?? 0) + 1;
    if (this.strikes.size >= MAX_BANS) this.strikes.delete(this.strikes.keys().next().value);
    this.strikes.set(from, count);
    if (count >= MAX_STRIKES) {
      this.strikes.delete(from);
      throw cheat('It kept sending payments with bad signatures.');
    }
  }

  async handle(peer, type, body) {
    if (!peer.ready) {
      if (type !== TYPES.hello) throw cheat("It didn't say hello first.");
      return this.hello(peer, body);
    }
    switch (type) {
      case TYPES.tip:
        size(body, 32);
        peer.work = toNumber(body);
        return this.sync(peer);
      case TYPES.getHeaders: return this.sendHeaders(peer, body);
      case TYPES.headers: return this.takeHeaders(peer, body);
      case TYPES.getBlock: {
        size(body, 32);
        const entry = this.chain.entries.get(toHex(body));
        if (entry?.place !== undefined) this.relayed.out++;
        return this.send(peer, TYPES.block, entry?.place === undefined ? undefined : this.chain.store.read(entry.place));
      }
      case TYPES.block: return peer.check ? this.takeCheck(peer, body) : this.takeBlock(peer, body);
      case TYPES.about:
        size(body, 36);
        peer.about ??= decodeAbout(body); // what it said first stays for this connection
        return undefined;
      case TYPES.payment:
        if (!this.takeToken(peer)) return undefined;
        try {
          this.submit(body, peer);
          peer.useful = Date.now();
        } catch (error) {
          if (!(error instanceof Refused) || error.cheat) throw error;
          if (error.badSignature) this.strike(peer);
          // the rest can happen to honest nodes
        }
        return undefined;
      default: throw cheat('It said hello twice.');
    }
  }

  hello(peer, body) {
    size(body, 72);
    peer.harmless = true; // these two are honest mistakes: drop it, but don't ban it
    if (toHex(body.subarray(0, 32)) !== this.chain.best[0].id) throw cheat("It's on another blockchain.");
    if (this.self.equals(body.subarray(64))) {
      this.dials.delete(peer.dialled);
      throw cheat("It's this node itself.");
    }
    peer.harmless = false;
    peer.ready = true;
    this.onPeers();
    peer.work = toNumber(body.subarray(32, 64));
    peer.level = MARK.equals(body.subarray(64, 67)) ? body[67] : 0; // 0: a version that only knows types 1 to 7
    if (peer.level >= 1) this.send(peer, TYPES.about, this.about);
    for (const payment of this.queue.pick()) this.send(peer, TYPES.payment, payment.bytes);
    this.sync(peer);
  }

  // --- Catching up -----------------------------------------------------------------------------

  ask(peer, type, body) {
    peer.asked = Date.now();
    this.send(peer, type, body);
  }

  sync(peer) {
    if (peer.sync || peer.check || peer.far || peer.work <= this.chain.tip.work) return;
    peer.sync = { last: null, ids: [], next: 0, asked: [] }; // `asked`: blocks asked for and not here yet, in order
    // Some of our newest blocks, then fewer and fewer, back to the start.
    const ids = [];
    for (let height = this.chain.tip.height, step = 1; height > 0; height -= step) {
      ids.push(fromHex(this.chain.best[height].id));
      if (ids.length > 10) step *= 2;
    }
    this.ask(peer, TYPES.getHeaders, concat(...ids, fromHex(this.chain.best[0].id)));
  }

  sendHeaders(peer, body) {
    if (body.length === 0 || body.length % 32) throw cheat('A message had the wrong size.');
    let from = 0;
    for (let at = 0; at < body.length; at += 32) {
      const entry = this.chain.entries.get(toHex(body.subarray(at, at + 32)));
      if (!entry || !this.chain.isBest(entry)) continue;
      from = entry.height;
      break;
    }
    this.send(peer, TYPES.headers, concat(...this.chain.best.slice(from + 1, from + 1 + this.batch).map(entry => entry.header)));
  }

  async takeHeaders(peer, body) {
    const { sync } = peer;
    if (!sync || sync.asked.length) throw cheat("It sent headers we didn't ask for.");
    if (body.length % HEADER_SIZE) throw cheat('A message had the wrong size.');
    peer.asked = 0;
    const before = sync.last?.work ?? -1n;
    for (let at = 0; at < body.length; at += HEADER_SIZE) {
      const block = decodeHeader(body.subarray(at, at + HEADER_SIZE));
      const known = this.chain.entries.get(block.id);
      if (known) {
        sync.last = known;
        continue;
      }
      const parent = sync.last?.id === block.previous ? sync.last : this.chain.entries.get(block.previous);
      if (!parent) throw cheat("Its headers don't connect.");
      try {
        sync.last = this.chain.checkHeader(block, parent);
      } catch (error) {
        if (!error.later) throw error;
        peer.sync = null; // a clock is wrong, theirs or ours. Try again at the next announcement.
        return undefined;
      }
      sync.ids.push(block.id);
      peer.useful = Date.now();
      await breathe(); // checking work takes time, so let the rest of the node run in between
    }
    if (sync.last && this.chain.tooDeep(sync.last)) {
      // Its chain splits from ours too far back. We keep ours, and stop asking this node until it reconnects.
      peer.sync = null;
      peer.far = true;
      this.log(`A node is on a branch that splits more than ${this.chain.network.maxReorg} blocks back. Keeping ours: if the network split, an operator must choose.`);
      return undefined;
    }
    const ahead = sync.last && sync.last.work > this.chain.tip.work;
    if (ahead || sync.ids.length >= MAX_PLANNED) return this.nextBlock(peer);
    if (this.chain.tip.work >= peer.work) return this.nextBlock(peer); // someone else was faster
    if (!sync.last || sync.last.work <= before) throw cheat("It doesn't have the work it claims.");
    return this.ask(peer, TYPES.getHeaders, fromHex(sync.last.id));
  }

  // Asks for the next blocks of the plan, up to `AHEAD` at a time. The other node answers them in the order asked,
  // so the next one is usually already on its way while this node checks the last.
  nextBlock(peer) {
    const { sync } = peer;
    while (sync.asked.length < AHEAD && sync.next < sync.ids.length) {
      const id = sync.ids[sync.next++];
      if (this.chain.entries.has(id)) continue; // another node brought it meanwhile
      sync.asked.push(id);
      this.ask(peer, TYPES.getBlock, fromHex(id));
    }
    if (sync.asked.length) return undefined;
    peer.sync = null;
    return this.sync(peer); // there may be more
  }

  takeBlock(peer, body) {
    const { sync } = peer;
    const wanted = sync?.asked[0];
    if (!wanted || blockId(body.subarray(0, HEADER_SIZE)) !== wanted) throw cheat("It sent a block we didn't ask for.");
    sync.asked.shift();
    peer.asked = sync.asked.length ? Date.now() : 0; // the wait starts again for the next one that's on its way
    if (!this.chain.entries.has(wanted)) this.chain.add(body); // unless another node brought it first
    this.relayed.in++;
    peer.useful = Date.now();
    this.nextBlock(peer);
  }

  // --- The node count (nodes.js), on a node started with --count-nodes ------------------------------

  // Whether a node says its chain has about as much work as ours. Its word alone: the spot check is the proof.
  caughtUp(peer) { return peer.work + SLACK * workOf(this.chain.nextTarget(this.chain.tip)) >= this.chain.tip.work; }

  // Every `checkEvery` or so, each node that announced a reward address is asked for one block, picked at random
  // from the part of our chain that no longer changes, and its answer is compared with our copy. A real node answers
  // without noticing. A script that only says hello can't. It waits while blocks are being fetched from that node,
  // and nothing is fetched from it until the answer is here, so the answer can't be mixed up with another block.
  spotCheck() {
    const now = Date.now();
    const { height } = this.chain.tip;
    const settled = height - this.chain.network.maxReorg;
    const most = settled >= 1 ? settled : height;
    if (most < 1) return;
    for (const peer of this.connections) {
      if (!peer.ready || !peer.about?.reward || peer.sync || peer.check || now < (peer.nextCheck ?? 0) || !this.caughtUp(peer)) continue;
      peer.check = this.chain.best[randomInt(1, most + 1)].id;
      this.ask(peer, TYPES.getBlock, fromHex(peer.check));
    }
  }

  // A wrong or empty answer is not breaking a rule: the count for that address stops, and it's asked again sooner.
  takeCheck(peer, body) {
    const entry = this.chain.entries.get(peer.check);
    const ours = entry?.place === undefined ? null : this.chain.store.read(entry.place);
    const now = Date.now();
    peer.check = null;
    peer.asked = 0;
    peer.checked = Boolean(ours) && body.length > 0 && body.equals(ours);
    peer.nextCheck = now + (peer.checked ? this.checkEvery * (0.5 + Math.random() * 0.75) : this.checkEvery / 10);
    if (peer.checked) peer.useful = now; // it holds the chain, so it isn't dropped as idle when the node is crowded
    this.sync(peer); // an announcement may have come while waiting
  }

  // The reward addresses that count right now, each with the version of the node that announced it: the node is
  // connected, says it has caught up, and passed its last spot check. A home (one IPv4 address, or one IPv6 /56)
  // counts for one address at a time: the one its first connection announced. Nodes on this computer aren't held to
  // that unless asked, so local setups work. Homes are only looked at here, and never kept.
  counted() {
    const homes = new Map(); // home -> the address it counts for
    const found = new Map(); // address -> version
    for (const peer of this.connections) { // in the order they connected
      const reward = peer.ready && peer.about?.reward;
      if (!reward) continue;
      const address = plain(peer.socket.remoteAddress ?? '');
      if (this.oneLocal || !LOOPBACK.test(address)) {
        const from = home(address);
        if (!homes.has(from)) homes.set(from, reward);
        if (homes.get(from) !== reward) continue;
      }
      if (peer.checked && this.caughtUp(peer)) found.set(reward, peer.about.version);
    }
    return found;
  }

  // Connected nodes that announced no reward address: older versions, or nodes started without --reward.
  get unnamed() { return [...this.connections].filter(peer => peer.ready && !peer.about?.reward).length; }

  async close() {
    this.closed = true;
    this.timers?.forEach(clearInterval);
    this.redials.forEach(clearTimeout);
    for (const { socket } of this.connections) socket.destroy();
    if (this.server?.listening) await new Promise(resolve => this.server.close(resolve));
  }
}

function drained(socket) {
  if (!socket.writableNeedDrain || socket.destroyed) return undefined;
  return new Promise(resolve => {
    const done = () => {
      socket.off('drain', done).off('close', done);
      resolve();
    };
    socket.on('drain', done).on('close', done);
  });
}
