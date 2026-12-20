// Nodes talking to each other. Other computers can only connect if the node is started with --public.
//
// A message is: type 1 | length 4 | content. A node first asks for headers, which are small but prove the
// mining work. It only downloads blocks from a chain with more work than its own, so nobody can fill its
// disk or memory cheaply. Anyone who breaks these rules is disconnected.
//
// Two nodes that both can first set up a protected link (link.js): encrypted, and each proves its node key. Every
// message then travels inside a `sealed` one. With a node that can't, the messages go as they are, unless this node
// was told to take protected links only.
//
// Nodes also tell each other where other nodes are (`getNodes`, `nodes`), so the network is not a star around its
// seeds: a node that knows other nodes keeps finding the network when the seeds or their names are gone. A node only
// passes on an address it has itself dialled and found a node of this blockchain at.
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect, createServer, isIPv4 } from 'node:net';
import { socksConnect } from './socks.js';
import { setImmediate as breathe } from 'node:timers/promises';
import { decodeAddress, encodeAddress } from './address.js';
import { blockId, decodeHeader, HEADER_SIZE } from './block.js';
import { concat, fromHex, fromNumber, toHex, toNumber } from './bytes.js';
import { workOf } from './difficulty.js';
import { MAX_PAYMENT_SIZE } from './payment.js';
import { CONTROL, MAX_ITEM_SIZE, RELEASE } from './bridge.js';
import { home } from './limits.js';
import { ANSWER_SIZE, answerExchange, checkIdentity, IDENTITY_SIZE, MODES, nodeKey, OFFER_SIZE, proveIdentity, startExchange, TAG_SIZE } from './link.js';
import { Refused } from './refused.js';
import { MAX_BLOCK_SIZE, maxBlockSizeOf } from './rules.js';

export const HOST = '127.0.0.1'; // this computer only

// Another node is a port on this computer, or an address like node.example.org:4300. With "#" and a node key's 64
// characters after it, this node only talks to it over a protected link, and only if it proves that key.
// The network's height now, from the newest header this node has checked (1.2.2): nodes say only how much work their chain
// has, never its height, so it is that header's height plus one block for every `blockSeconds` since its time (blocks are
// aimed at that pace; the mainnet has kept 59 to 61 s). `exact` once that header is less than 10 block times old.
export function networkHeight({ height, time }, now, blockSeconds) {
  const late = Math.max(0, Math.floor((now - time) / blockSeconds));
  return { height: height + late, exact: late < 10 };
}

export function readPeer(text) {
  const [, host = HOST, port, key] = /^(?:([a-z0-9.-]+):)?(\d{1,5})(?:#([0-9a-f]{64}))?$/i.exec(text) ?? [];
  if (!port || Number(port) < 1 || Number(port) > 65535) throw new Error('--peer must be a port, or an address like node.example.org:4300. A node key can follow it: node.example.org:4300#<64 characters>.');
  return { host, port: Number(port), ...(key && { key: key.toLowerCase() }) };
}
// 9 to 11 set up and carry a protected link. 12 only ever travels inside a `sealed` message.
// 13 and 14 pass on where other nodes are.
export const TYPES = { hello: 1, getHeaders: 2, headers: 3, getBlock: 4, block: 5, payment: 6, tip: 7, about: 8, linkOffer: 9, linkAnswer: 10, sealed: 11, identity: 12, getNodes: 13, nodes: 14 };

const MAX_LOCATOR = 64;
const MAX_HEADERS = 500; // in one message
// Headers looked at from one node before giving up, while its branch still has less work than ours. Bodies are only
// fetched once a branch's headers show more work than our chain, so a node can't be made to download and keep blocks
// that never win (chain.js keeps at most MAX_SIDE_BYTES of them).
export const MAX_PLANNED = 2_000;
// Headers checked while catching up whose blocks aren't here yet, kept for every node: when several nodes send the same
// headers, or one goes and another carries on, each header costs one check (one scrypt) instead of one per node.
export const MAX_CHECKED = 4 * MAX_PLANNED;
const FAR_KEPT = 24 * 60 * 60 * 1000; // how long a branch that splits too far back is remembered, for each home
const MAX_UNSENT = 4_000_000; // bytes waiting for a slow node, at least. A network with bigger blocks allows one whole block and more (`maxUnsent`)
const AHEAD = 16; // blocks asked for ahead of the one being checked while catching up, so a far-away node doesn't cost a round trip for each
const BAN = 24 * 60 * 60 * 1000; // how long a node that broke a rule is shut out, in milliseconds
const MAX_BANS = 10_000;
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
const BREATH_MS = 40; // the longest the node works through messages before the API and the screen get a turn (1.2.2)
const PAYMENT_RATE = 20; // payments a second one node may send us, on average
const PAYMENT_BURST = 200; // ... and at once, enough for a whole queue after hello
const MAX_STRIKES = 5; // payments with bad signatures before a node is banned
const ALONE_AFTER = 2 * 60_000; // with no other node for this long, a node no longer counts as caught up
const CATCH_UP = 10 * 60_000; // ... until it has caught up with the nodes it finds again, or this long after
const MAX_SHARED = 32; // node addresses in one message
const MAX_ADDRESS = 45; // characters of one address
const MAX_KNOWN = 1000; // node addresses a node remembers
const MAX_TAKEN = 256; // ... and how many it takes from one node in an hour
// Season 1 report B1 (1.2.3): a node that connects again and again got the whole waiting list each time. Now a public node
// takes at most NEW_PER_MINUTE new connections a minute from one home (the onion service's visitors, which all come from this
// computer, share ONION_NEW_PER_MINUTE), a fresh node first gets at most WELCOME_BYTES of waiting payments and the rest once it
// has stayed WELCOME_REST_MS, and the miner hears of new nodes at most once every PEERS_CHANGED_MS.
const NEW_PER_MINUTE = 20, ONION_NEW_PER_MINUTE = 120, WELCOME_BYTES = 256 * 1024, WELCOME_REST_MS = 20_000, PEERS_CHANGED_MS = 1000;
const OUTBOUND = 8; // nodes a node tries to have dialled itself, when it looks for nodes
const FRESH = 24 * 60 * 60_000; // an address is passed on if this node reached a node there within this long
const KEPT = 14 * 24 * 60 * 60_000; // ... and kept over a restart for this long
const SLACK = 3n; // blocks of work another node may be ahead before this node counts as behind: a new block is announced a moment before it arrives
const LIMITS = {
  [TYPES.hello]: 72, // blockchain 32 | work 32 | mark 3 | level 1 | random number 4
  [TYPES.getHeaders]: MAX_LOCATOR * 32,
  [TYPES.headers]: MAX_HEADERS * HEADER_SIZE,
  [TYPES.getBlock]: 32,
  [TYPES.block]: MAX_BLOCK_SIZE, // empty means "I don't have it". A network with bigger blocks sets its own (`this.limits`)
  [TYPES.payment]: Math.max(MAX_PAYMENT_SIZE, MAX_ITEM_SIZE), // a bridge item (bridge.js) can be bigger than a payment
  [TYPES.tip]: 32, // how much work our chain has
  [TYPES.about]: 36, // version 3 | flags 1 | reward address 32
  [TYPES.getNodes]: 0,
  [TYPES.nodes]: MAX_SHARED * (1 + MAX_ADDRESS + 2), // each: length 1 | address | port 2. Length 0: the sender itself, at the address it is seen from
};

// Versions up to 0.3.3 ban a node that sends a message type they don't know, and they only take a hello of 72 bytes.
// So a hello never changes its size. Its last 8 bytes were a random number, there so a node notices a connection to
// itself, and older versions only compare it with their own. Newer versions say in it what they understand:
// "NST", then a level, then 4 random bytes. Level 1 and up: the node takes `about`. A node only sends a message to
// a node whose hello shows a level that has it, so an older node never gets a type it would ban for.
// Level 2 and up: the node knows the messages for protected links and for passing on where nodes are. The level is
// the low 6 bits of its byte. The top bit says "but I don't set up protected links" (a node with them turned off).
// Level 3 and up (1.0.2): the bit 0x40 says "I dialled this connection once, to try an address from my book" (`ONCE`),
// and the node takes bridge items in `payment` messages (`BRIDGE_LEVEL`).
// It isn't part of who a node is: it is cleared before greetings are compared.
const MARK = Buffer.from('NST');
const LEVEL = 3;
const LINK_LEVEL = 2;
const FIND_LEVEL = 2; // the messages that pass on where nodes are
const MARKS_ONCE = 3;
const LEVEL_BITS = 0x3f;
const ONCE = 0x40;
const NO_LINKS = 0x80;
// From level 3 (1.0.2) a node knows bridge items (bridge.js). An older one would take one for a payment message that is
// too big, and ban the node that sent it, so it is never sent one.
const BRIDGE_LEVEL = 3;
const takes = (peer, bytes) => (bytes[0] !== RELEASE && bytes[0] !== CONTROL) || peer.level >= BRIDGE_LEVEL;
export const LINKS = 'prefer'; // what a node does when nothing else is said: see `links` below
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
// Where a node connects from: one IPv4 address, or one IPv6 /56 (limits.js).
const homeOf = peer => peer.from ?? home(plain(peer.socket.remoteAddress ?? ''));
// Not breaking a rule: this node doesn't talk to it, but doesn't ban it either.
function turnAway(peer, reason) {
  peer.harmless = true;
  return cheat(reason);
}
const size = (body, wanted) => {
  if (body.length !== wanted) throw cheat('A message had the wrong size.');
};

// Where nodes are, for `nodes`. Only IPv4 addresses are passed on: that is what a public node listens on.
export const encodeNodes = nodes => concat(...nodes.map(({ host = '', port }) => concat([host.length], Buffer.from(host, 'latin1'), fromNumber(port, 2))));
export function decodeNodes(body) {
  const nodes = [];
  for (let at = 0; at < body.length;) {
    const length = body[at];
    if (length > MAX_ADDRESS || at + 3 + length > body.length || nodes.length >= MAX_SHARED) throw cheat('A message had the wrong size.');
    const host = body.toString('latin1', at + 1, at + 1 + length);
    const port = body.readUInt16BE(at + 1 + length);
    if (!port || (length && !/^[0-9a-f.:]+$/i.test(host))) throw cheat('It sent a node address that is not one.');
    nodes.push({ host, port });
    at += 3 + length;
  }
  return nodes;
}
// An address that only means something on one computer or one local network. It is only taken from, and only
// passed on to, a node that is itself on such an address.
export const isLocal = host => /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host) || !isIPv4(host);

export const encodeMessage = (type, body = new Uint8Array(0)) => concat([type], fromNumber(body.length, 4), body);

// Reads messages one at a time. Memory is only set aside after the length is checked.
async function* readMessages(socket, limits = LIMITS) {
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
        if (!(length <= limits[head[0]])) throw cheat('A message was too big or had an unknown type.');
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
//
// `links`: 'prefer' sets up a protected link with every node that can, and talks plainly with the rest. 'require'
// talks over protected links only. 'off' never sets one up. `key`: this node's key (link.js), made new if not given.
//
// `find`: look for more nodes than the ones given in `peers`, and tell nodes that ask where nodes are. Then the node
// keeps up to `outbound` nodes it dialled itself, and remembers where it found nodes in `file` for its next start.
export class Peers {
  constructor({ chain, queue, submit, port, peers = [], log = () => {}, planned = MAX_PLANNED, retry = 5000, keepalive = 30_000, patience = 30_000, batch = MAX_HEADERS, maxInbound = 64, open = false, proxy = null, maxPerHome = open ? 8 : maxInbound, onionPlaces = open ? 32 : maxInbound, newPerMinute = open ? NEW_PER_MINUTE : Infinity, onionNewPerMinute = open ? ONION_NEW_PER_MINUTE : Infinity, ban = BAN, banLoopback = false, reserve = [], grace = 60_000, idle = 15 * 60_000, paymentRate = PAYMENT_RATE, aloneAfter = ALONE_AFTER, catchUp = CATCH_UP, onPeers = () => {}, about = {}, checkEvery = 0, oneLocal = false, links = LINKS, key, find = false, outbound = OUTBOUND, findEvery = 5000, askEvery = 10 * 60_000, shareEvery = 60_000, retryKnown = 10 * 60_000, selfWait = 10 * 60_000, file }) {
    Object.assign(this, { chain, queue, submit, port, log, planned, retry, keepalive, patience, batch, maxInbound, open, proxy, maxPerHome, onionPlaces, newPerMinute, onionNewPerMinute, ban, banLoopback, grace, idle, paymentRate, aloneAfter, catchUp, onPeers, checkEvery, oneLocal, links, find, outbound, findEvery, askEvery, shareEvery, retryKnown, selfWait, file });
    if (!MODES.includes(links)) throw new Error(`Protected links can be ${MODES.join(', ')}.`);
    if (links === 'off' && [...peers].some(to => readPeer(String(to)).key)) throw new Error('A node key after --peer needs protected links, and they are turned off.');
    if (proxy && open) throw new Error('A node that connects through a proxy cannot accept other nodes: --public and --proxy do not go together.');
    this.key = links === 'off' ? null : key ?? nodeKey();
    // A node that just started doesn't know what happened while it was off, or whether it was mining alone before:
    // it counts as caught up only once it has caught up with the nodes it finds.
    this.chain.alone = true;
    this.aloneSince = Date.now();
    this.arrivals = new Map(); // home -> when its new connections of the last minute came (1.2.3)
    this.peersTold = 0; // when onPeers was last called, and the call waiting to be made (1.2.3)
    this.peersLater = null;
    this.rejoined = null;
    this.reserve = new Set(reserve.map(address => home(plain(address))));
    // home -> when the ban ends. Nodes on this computer aren't banned unless asked, so tests and local setups recover.
    this.bans = new Map();
    this.strikes = new Map(); // home -> payments with bad signatures it sent, and far branches it showed again
    this.far = new Map(); // "home first-block-id" -> until when: branches a node showed that split too far back
    this.self = Buffer.concat([MARK, Buffer.from([LEVEL | (links === 'off' ? NO_LINKS : 0)]), randomBytes(4)]);
    this.about = encodeAbout({ ...about, open });
    this.connections = new Set();
    this.relayed = { in: 0, out: 0 }; // blocks downloaded from peers, and blocks sent to peers that asked, since the start
    this.checked = new Map(); // id -> a header checked while catching up, until its block is here (MAX_CHECKED)
    this.dials = new Set(peers);
    // `inner`: what may travel inside a protected link. `limits`: what may arrive on the wire.
    this.inner = { ...LIMITS, [TYPES.block]: maxBlockSizeOf(chain.network), [TYPES.identity]: IDENTITY_SIZE };
    this.limits = { ...LIMITS, [TYPES.block]: maxBlockSizeOf(chain.network) };
    if (links !== 'off') Object.assign(this.limits, { [TYPES.linkOffer]: OFFER_SIZE, [TYPES.linkAnswer]: ANSWER_SIZE, [TYPES.sealed]: 1 + Math.max(...Object.values(this.inner)) + TAG_SIZE });
    this.redials = new Set();
    // One whole block must fit in what waits for a slow node, with room for what is sent to it meanwhile.
    this.maxUnsent = Math.max(MAX_UNSENT, maxBlockSizeOf(chain.network) + 2_000_000);
    // Where nodes are: "address:port" -> { good: when this node last reached a node there (0: never), tried, fails }.
    this.book = new Map();
    this.lastBreath = performance.now(); // the last time the message loops let the rest of the node run (talk)
    // Addresses and dial targets that answered with this node's own greeting, and until when they wait. The greeting
    // proves nothing, so it is never final (report I5): long enough that a node listed among its own seeds doesn't keep
    // dialling itself, short enough that whoever answers a dial can't cut a node off from it until a restart.
    this.own = new Map(); // book address -> until when it stays out of the book
    this.selfUntil = new Map(); // dial target -> no dial before then
    if (find) this.load();
  }

  get count() { return [...this.connections].filter(peer => peer.ready).length; }
  // How many of them are on a protected link.
  get protected() { return [...this.connections].filter(peer => peer.ready && peer.link).length; }
  // The most work we have reason to believe another node's chain has: what a node we chose says (one we connected
  // to, or one with a reserved place), or what any node has proved by sending headers with that work. A stranger's
  // word alone doesn't count, so nobody can make this node look behind. Not a rule: only for `behind` and the status.
  // The newest block any node has shown this node so far (its header, checked), at least our own tip (1.2.2). Headers come
  // 500 at a time, so its height is not the network's: networkHeight() projects it to now.
  get newestKnown() {
    let newest = this.chain.tip;
    for (const peer of this.connections) {
      const last = peer.ready && !peer.far ? peer.sync?.last : null;
      if (last && last.height > newest.height) newest = last;
    }
    return newest;
  }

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
      // One visitor can't take every place. From 1.2.2 the visitors from this computer, which are the onion service's (Tor hands
      // every onion visitor over from 127.0.0.1), share their own cap, `onionPlaces`, not the 8 of one address.
      const cap = LOOPBACK.test(plain(socket.remoteAddress ?? '')) ? this.onionPlaces : this.maxPerHome;
      if (!reserved && inbound.filter(peer => peer.from === from).length >= cap) return socket.destroy();
      if (!reserved && !this.arrive(from, LOOPBACK.test(plain(socket.remoteAddress ?? '')) ? this.onionNewPerMinute : this.newPerMinute)) return socket.destroy();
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
    if (this.find) this.timers.push(setInterval(() => this.findMore(), this.findEvery), setInterval(() => this.askAround(), this.askEvery), setInterval(() => this.save(), 10 * 60_000));
  }

  // True if `from` may open one more connection now: at most `perMinute` in any minute (1.2.3).
  arrive(from, perMinute) {
    if (perMinute === Infinity) return true;
    const now = Date.now(), recent = (this.arrivals.get(from) ?? []).filter(at => now - at < 60_000);
    if (recent.length >= perMinute) { this.arrivals.set(from, recent); return false; }
    recent.push(now);
    this.arrivals.set(from, recent);
    if (this.arrivals.size > 4096) for (const [home, times] of this.arrivals) if (!times.some(at => now - at < 60_000)) this.arrivals.delete(home);
    return true;
  }

  // The miner hears that the nodes changed at most once every PEERS_CHANGED_MS, so connecting again and again can't keep it
  // starting its job over (1.2.3). The last change is always told.
  peersChanged() {
    if (this.peersLater || this.closed) return;
    const wait = this.peersTold + PEERS_CHANGED_MS - Date.now();
    if (wait <= 0) { this.peersTold = Date.now(); return this.onPeers(); }
    this.peersLater = setTimeout(() => { this.peersLater = null; if (this.closed) return; this.peersTold = Date.now(); this.onPeers(); }, wait);
  }

  // `once`: an address from the book. It is tried one time, and not dialled again when the connection ends.
  dial(to, { once = false } = {}) {
    const { host, port } = readPeer(String(to));
    // Dial again after a pause, unless this was a one-time try, or the node is closing, or the address was dropped.
    const later = address => {
      if (this.closed || once || !this.dials.has(to)) return;
      const until = Math.max(this.bans.get(home(address ?? '')) ?? 0, this.selfUntil.get(String(to)) ?? 0);
      const timer = setTimeout(() => {
        this.redials.delete(timer);
        this.dial(to);
      }, Math.max(this.retry, until - Date.now()));
      this.redials.add(timer);
    };
    // Nodes on this computer are never sent through the proxy: nothing leaves the machine, and local tests keep working.
    if (!this.proxy || LOOPBACK.test(host) || host === 'localhost') {
      const socket = connect(port, host);
      socket.on('close', () => later(socket.remoteAddress));
      this.talk(socket, to, undefined, false, once);
      return;
    }
    socksConnect(this.proxy, host, port).then(socket => {
      if (this.closed) return void socket.destroy();
      // Through a proxy the socket's own address is the proxy's. The node we asked for is the one that counts.
      Object.defineProperty(socket, 'remoteAddress', { value: host });
      this.proxyProblem = null;
      socket.on('close', () => later(host));
      this.talk(socket, to, undefined, false, once);
    }, error => {
      if (this.proxyProblem !== error.message) this.log(`Proxy: ${error.message} The node keeps trying.`);
      this.proxyProblem = error.message;
      later(host);
    });
  }

  // The incoming node to push out for a newcomer: never a reserved one, and only one that sent nothing useful for
  // `grace` (a reserved newcomer doesn't wait for that).
  leastUseful(inbound, forReserved) {
    const now = Date.now();
    const candidates = inbound.filter(peer => !peer.reserved && (forReserved || now - peer.useful > this.grace));
    return candidates.reduce((worst, peer) => (!worst || peer.useful < worst.useful ? peer : worst), null);
  }

  async talk(socket, dialled, from, reserved = false, once = false) {
    const now = Date.now();
    const peer = { socket, dialled, from, reserved, once, ready: false, work: 0n, sync: null, asked: 0, heard: now, useful: now, tokens: PAYMENT_BURST, filled: now };
    if (dialled !== undefined) peer.pin = readPeer(String(dialled)).key;
    this.connections.add(peer);
    socket.on('error', () => {}); // a lost connection is normal. 'close' always follows.
    socket.setNoDelay?.(true); // messages are small and each one is awaited: holding one back to fill a packet costs a round trip
    socket.on('close', () => {
      peer.gone = true; // headers of this node still being checked are not checked any further
      this.connections.delete(peer);
      clearTimeout(peer.welcomeRest);
      if (peer.ready) this.peersChanged();
    });
    // A connection dialled once, to try an address from the book, says so (`ONCE`), so two nodes that dial each other at
    // the same moment can agree which connection stays (`spareOf`).
    const self = once ? Buffer.from(this.self) : this.self;
    if (once) self[3] |= ONCE;
    peer.said = concat(fromHex(this.chain.best[0].id), fromNumber(this.chain.tip.work, 32), self);
    this.send(peer, TYPES.hello, peer.said);
    try {
      for await (const { type, body } of readMessages(socket, this.limits)) {
        peer.heard = Date.now();
        // While this node works through a message (checking a batch of headers takes a while on a slow computer), it
        // reads nothing more from that node: the wait is ours, so the node doesn't count as silent meanwhile.
        peer.busy = true;
        try {
          await this.handle(peer, type, body);
        } finally {
          peer.busy = false;
          peer.heard = Date.now();
        }
        if (peer.spare) break; // this node hung up on purpose: what the other side sent meanwhile is not read
        await drained(socket); // a node that doesn't read its answers gets no more of them
        // From 1.2.2: a node syncing takes block after block from its peers' buffers without a break (each costs a work
        // check and signatures, 15 to 55 ms), so the API and the screen waited seconds. Once 40 ms have gone by without a
        // turn for the rest of the node (one clock for all peers), this connection lets it run before the next message.
        if (performance.now() - this.lastBreath > BREATH_MS) {
          await breathe();
          this.lastBreath = performance.now();
        }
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
    if (once && !peer.reached) this.missed(String(dialled));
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
    if (peer.socket.writableLength > this.maxUnsent) peer.socket.destroy();
    else peer.socket.write(peer.link ? encodeMessage(TYPES.sealed, peer.link.seal(type, body)) : encodeMessage(type, body));
  }

  broadcast(type, body, except) {
    for (const peer of this.connections) if (peer.ready && peer !== except) this.send(peer, type, body);
  }
  announce() { this.broadcast(TYPES.tip, fromNumber(this.chain.tip.work, 32)); }
  sharePayment(payment, except) {
    for (const peer of this.connections) if (peer.ready && peer !== except && takes(peer, payment.bytes)) this.send(peer, TYPES.payment, payment.bytes);
  }

  dropSilent() {
    const now = Date.now();
    const crowded = [...this.connections].filter(peer => !peer.dialled).length > this.maxInbound / 2;
    for (const peer of this.connections) {
      const late = peer.asked && now - peer.asked > this.patience;
      const silent = !peer.busy && now - peer.heard > (peer.ready ? this.keepalive * 3 : this.patience);
      const idle = crowded && !peer.dialled && !peer.reserved && now - peer.useful > this.idle;
      if (!late && !silent && !idle) continue;
      if (peer.sync && (late || silent)) this.log(`A node stopped answering in the middle of a download, at block ${this.chain.tip.height}. Another node carries on.`);
      peer.socket.destroy();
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
      this.onPeers(); // a miner that waited for the chain starts now (node.js)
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
  strike(peer, reason = 'It kept sending payments with bad signatures.') {
    const from = homeOf(peer);
    const count = (this.strikes.get(from) ?? 0) + 1;
    if (this.strikes.size >= MAX_BANS) this.strikes.delete(this.strikes.keys().next().value);
    this.strikes.set(from, count);
    if (count >= MAX_STRIKES) {
      this.strikes.delete(from);
      throw cheat(reason);
    }
  }

  now() { return Date.now(); }

  // Its branch splits from our chain further back than this node rewrites (or before a checkpoint). We keep ours and
  // stop asking it until it reconnects. Showing the same branch again within a day is a strike: the first time may be
  // an honest node on the other side of a split, but checking its headers again and again would only cost us.
  // `checked`: the branch's headers as far as they were checked. With more work than ours, the branch is noted for the
  // alarm (GET /api/reorgs) once one of its headers shows real proof of work, so made-up headers can't raise it.
  refuseFar(peer, first, checked) {
    peer.sync = null;
    peer.far = true;
    // `more`: the work the other node says it has (its hello). Only one header of it is checked here, so a node with one
    // real header can claim more than it has. That costs it real proof of work per alarm, and repeats are struck.
    const more = peer.work > this.chain.tip.work;
    let entry = null;
    if (checked && more) {
      try {
        entry = checked();
      } catch (error) {
        // A header without its proof of work breaks a rule: dropped and banned, as anywhere, and no alarm is said.
        if (error.cheat) throw error;
      } // a clock or a checkpoint: refused all the same, and noted nowhere
    }
    if (more) this.log(`A node is on a branch that splits more than ${this.chain.network.maxReorg} blocks back. Keeping ours: if the network split, an operator must choose.`);
    else this.log(`A node showed a branch with less work than ours that splits more than ${this.chain.network.maxReorg} blocks back. Ignored.`);
    if (entry) this.chain.noteRefused(entry, peer.work);
    if (!first) return undefined;
    const key = `${homeOf(peer)} ${first}`;
    const now = this.now();
    const until = this.far.get(key);
    this.far.delete(key);
    if (this.far.size >= MAX_BANS) this.far.delete(this.far.keys().next().value);
    this.far.set(key, now + FAR_KEPT);
    if (until > now) this.strike(peer, 'It kept showing a branch that splits too far back.');
    return undefined;
  }

  async handle(peer, type, body) {
    if (peer.link) {
      // Once the link is protected, nothing travels outside it.
      if (type !== TYPES.sealed) throw cheat('It sent an unprotected message on a protected link.');
      ({ type, body } = peer.link.open(body));
      if (!(body.length <= this.inner[type])) throw cheat('A message was too big or had an unknown type.');
      if (!peer.ready) return this.takeIdentity(peer, type, body);
    } else if (!peer.ready) {
      if (peer.linking) return this.takeLink(peer, type, body);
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
      case TYPES.getNodes:
        size(body, 0);
        return this.shareNodes(peer);
      case TYPES.nodes: return this.takeNodes(peer, body);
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
      default: throw cheat(type === TYPES.hello ? 'It said hello twice.' : 'It sent a message that has no place here.');
    }
  }

  hello(peer, body) {
    size(body, 72);
    peer.harmless = true; // these two are honest mistakes: drop it, but don't ban it
    if (toHex(body.subarray(0, 32)) !== this.chain.best[0].id) throw cheat("It's on another blockchain.");
    const marked = MARK.equals(body.subarray(64, 67));
    const tail = Buffer.from(body.subarray(64)); // who the node is: the same for every connection to one running node
    if (marked) tail[3] &= ~ONCE;
    if (this.self.equals(tail)) {
      if (peer.dialled !== undefined) this.selfUntil.set(String(peer.dialled), Date.now() + this.selfWait); // only this connection closes
      if (peer.once) this.forget(String(peer.dialled), true);
      throw cheat("It's this node itself.");
    }
    peer.harmless = false;
    peer.work = toNumber(body.subarray(32, 64));
    peer.level = marked ? body[67] & LEVEL_BITS : 0; // 0: a version that only knows types 1 to 7
    peer.tail = tail;
    peer.saidOnce = marked && peer.level >= MARKS_ONCE && Boolean(body[67] & ONCE); // the other node dialled this once
    // Over a protected link, twins are looked for once the link has proved the node key (takeIdentity): a greeting's tail can
    // be copied, a node key can't (Season 1 report B2, 1.2.3).
    if (this.links !== 'off' && peer.level >= LINK_LEVEL && !(body[67] & NO_LINKS)) return this.startLink(peer, body);
    if (this.closeTwins(peer)) return undefined;
    if (peer.pin) throw turnAway(peer, "It can't set up a protected link, and this node was given its node key to check.");
    if (this.links === 'require') throw turnAway(peer, "It can't set up a protected link, and this node only takes those.");
    return this.welcome(peer);
  }

  // The same node on another connection (its greeting's last 8 bytes are the same on every connection to it). One connection
  // to it is enough, so one may close (`spareOf`). True if `peer` itself closed.
  // 1.2.3 (report B2): anyone can copy another node's tail into a greeting. So a connection over a protected link is the twin
  // only of one that proved the same node key, and a plain one only of another plain one; and a plain connection this node
  // didn't dial never closes one that is already here: then both stay.
  closeTwins(peer) {
    const proven = peer.node !== undefined, plainly = c => !c.link && !c.linking;
    for (const twin of [...this.connections].filter(other => other !== peer && other.tail?.equals(peer.tail) && (proven ? other.node === peer.node : plainly(other)))) {
      const spare = this.spareOf(peer, twin);
      if (spare === peer) {
        if (peer.once) {
          this.reach(peer); // now this node knows that node's address for sure
          twin.at ??= peer.at;
        }
        peer.spare = true;
        peer.socket.destroy();
        return true;
      }
      if (spare && !proven && peer.dialled === undefined) continue; // only its word that it is that node
      if (spare) {
        spare.spare = true;
        spare.socket.destroy();
      }
    }
    return false;
  }

  // Of two connections to the same node, the one to close, or null to keep both.
  // - Both dialled by this node: one from the book (`once`) and one it was told to dial (a seed, --peer), found while the
  //   other waited to be dialled again. The book's closes: the other is the one dialled again if it drops, and otherwise
  //   every node would take two of a seed's places.
  // - One dialled by each node. A connection dialled to try an address from the book says so in its greeting (`ONCE`),
  //   so both nodes know what both connections are and work out the same answer, whichever greeting arrives first:
  //   one tried from the book and one dialled because it was told to (a seed, --peer): the book's closes, since the
  //   other would be dialled again at once. Both tried from the book at about the same moment: the one dialled by the
  //   node with the higher greeting closes. Before, each closed its own, so both closed, and they tried again only ten
  //   minutes later. Both told to: both stay. An older node doesn't say, and closes its own one-time connection itself.
  spareOf(peer, twin) {
    const ours = connection => connection.dialled !== undefined;
    if (ours(peer) && ours(twin)) return peer.once ? peer : twin.once ? twin : null;
    if (ours(peer) === ours(twin)) return null;
    const mine = ours(peer) ? peer : twin, theirs = mine === peer ? twin : peer;
    if (!mine.once) return null; // a seed's or --peer's: it would be dialled again at once. The other node's goes, if one does
    if (theirs.level < MARKS_ONCE) return null; // an older node closes its own one-time connection itself, so ours stays
    if (!theirs.saidOnce) return mine; // theirs is a seed's or --peer's: ours is the spare
    // Both tried an address from their book at about the same moment. The one dialled by the node with the higher greeting
    // goes, and each node works that out alike.
    return Buffer.compare(this.self, theirs.tail) > 0 ? mine : theirs;
  }

  // The other node is who this node will talk to from here on: plainly, or over a protected link that is up.
  welcome(peer) {
    peer.ready = true;
    this.peersChanged();
    if (peer.level >= 1) this.send(peer, TYPES.about, this.about);
    // The waiting payments: the best first, up to WELCOME_BYTES; the rest once the node has stayed a while (1.2.3).
    const sent = new Set();
    let bytes = 0;
    for (const payment of this.queue.pick()) {
      if (!takes(peer, payment.bytes)) continue;
      if (bytes + payment.bytes.length > WELCOME_BYTES) {
        peer.welcomeRest = setTimeout(() => {
          if (this.closed || peer.gone || !this.connections.has(peer)) return;
          for (const later of this.queue.pick()) if (!sent.has(later.id) && takes(peer, later.bytes)) this.send(peer, TYPES.payment, later.bytes);
        }, WELCOME_REST_MS);
        break;
      }
      bytes += payment.bytes.length;
      sent.add(payment.id);
      this.send(peer, TYPES.payment, payment.bytes);
    }
    if (peer.dialled !== undefined) this.reach(peer);
    if (this.find && peer.level >= FIND_LEVEL) {
      // A node others can connect to says so to the nodes it dials: "I listen on this port".
      if (this.open && peer.dialled !== undefined) this.send(peer, TYPES.nodes, encodeNodes([{ port: this.port }]));
      this.askNodes(peer);
    }
    this.sync(peer);
  }

  // --- Where other nodes are ------------------------------------------------------------------------
  //
  // The book holds addresses. One is "good" once this node dialled it and found a node of this blockchain there:
  // only those are passed on, so nobody can spread addresses that lead nowhere, or to someone who never asked.
  // Addresses heard from others wait in the book until this node has tried them itself.

  // This node dialled `peer` and it is a node of this blockchain: its address is good.
  reach(peer) {
    const host = plain(peer.socket.remoteAddress ?? ''); // the address itself, also when a name was dialled
    peer.reached = true;
    if (!isIPv4(host)) return;
    peer.at = `${host}:${readPeer(String(peer.dialled)).port}`;
    this.know(peer.at, Date.now());
  }

  know(key, good = 0) {
    if ((this.own.get(key) ?? 0) > Date.now()) return;
    let entry = this.book.get(key);
    if (!entry) {
      if (this.book.size >= MAX_KNOWN && !this.makeRoom(good)) return;
      entry = { good: 0, tried: 0, fails: 0 };
      this.book.set(key, entry);
    }
    if (good) Object.assign(entry, { good, fails: 0 });
  }

  // A full book gives up an address that never worked. For one that works, it gives up the one that worked longest ago.
  makeRoom(good) {
    let oldest = null;
    for (const [key, entry] of this.book) {
      if (!entry.good) return this.book.delete(key);
      if (!oldest || entry.good < this.book.get(oldest).good) oldest = key;
    }
    return Boolean(good) && this.book.delete(oldest);
  }

  forget(key, own = false) {
    this.book.delete(key);
    if (own) this.own.set(key, Date.now() + this.selfWait);
  }

  // A dial to an address from the book found no node. After three tries, one that never worked is dropped.
  missed(key) {
    const entry = this.book.get(key);
    if (!entry) return;
    entry.fails++;
    if (!entry.good && entry.fails >= 3) this.book.delete(key);
  }

  askNodes(peer) { this.send(peer, TYPES.getNodes); }
  // While this node has fewer nodes than it wants, it asks the ones it has for more, every so often.
  askAround() {
    if ([...this.connections].filter(peer => peer.dialled !== undefined).length >= this.outbound) return;
    for (const peer of this.connections) if (peer.ready && peer.level >= FIND_LEVEL) this.askNodes(peer);
  }

  // Answers `getNodes`: up to 32 addresses this node reached lately, picked at random. Not more than once a minute.
  shareNodes(peer) {
    const now = Date.now();
    if (!this.find || now - (peer.shared ?? -Infinity) < this.shareEvery) return;
    peer.shared = now;
    const toLocal = isLocal(plain(peer.socket.remoteAddress ?? ''));
    const keys = new Set();
    for (const other of this.connections) if (other.ready && other.at) keys.add(other.at); // reached, and still here
    for (const [key, entry] of this.book) if (entry.good && now - entry.good < FRESH) keys.add(key);
    keys.delete(peer.at);
    keys.delete(peer.claims);
    const nodes = [...keys].map(key => readPeer(key)).filter(({ host }) => toLocal || !isLocal(host));
    for (let at = nodes.length - 1; at > 0; at--) {
      const other = randomInt(at + 1);
      [nodes[at], nodes[other]] = [nodes[other], nodes[at]];
    }
    this.send(peer, TYPES.nodes, encodeNodes(nodes.slice(0, MAX_SHARED)));
  }

  // Takes addresses from another node into the book, to try later. Nothing here is believed yet.
  takeNodes(peer, body) {
    const nodes = decodeNodes(body);
    if (!this.find) return;
    const now = Date.now();
    if (now - (peer.takenSince ?? 0) > 60 * 60_000) Object.assign(peer, { takenSince: now, taken: 0 });
    const from = plain(peer.socket.remoteAddress ?? '');
    for (const { host, port } of nodes) {
      if (peer.taken >= MAX_TAKEN) return;
      if (!host) {
        // The sender's own: the address this node sees it from, and the port it says it listens on.
        if (!isIPv4(from) || (from.startsWith('127.') && port === this.port)) continue;
        peer.claims = `${from}:${port}`;
        if (peer.claims !== peer.at) this.know(peer.claims);
      } else if (isIPv4(host) && (!isLocal(host) || isLocal(from)) && !(host.startsWith('127.') && port === this.port)) this.know(`${host}:${port}`);
      else continue;
      peer.taken++;
    }
  }

  // Every few seconds, while this node has dialled fewer nodes than it wants: one address from the book is tried.
  // Half the time one that worked before, half the time one that was only heard of. One that failed waits longer
  // each time. So a list of made-up addresses costs this node one connection every few seconds at most.
  findMore() {
    if (this.closed || [...this.connections].filter(peer => peer.dialled !== undefined).length >= this.outbound) return;
    const now = Date.now();
    const taken = new Set();
    for (const peer of this.connections) {
      if (peer.at) taken.add(peer.at);
      if (peer.once) taken.add(String(peer.dialled));
      // A node dialled by name is known by its address only once it has said hello. Its open connection counts already.
      const host = plain(peer.socket.remoteAddress ?? '');
      if (peer.dialled !== undefined && isIPv4(host)) taken.add(`${host}:${readPeer(String(peer.dialled)).port}`);
    }
    const waits = entry => (entry.tried ? Math.min(6 * 60 * 60_000, this.retryKnown * 2 ** Math.min(entry.fails, 10)) : 0);
    // In Veil mode (from 1.2.2) only onion addresses: an IP address through Tor would leave through an exit, and Hostinger,
    // like many hosts, drops traffic from Tor exits.
    const free = [...this.book].filter(([key, entry]) => !taken.has(key) && now - entry.tried >= waits(entry) && !this.banned(home(readPeer(key).host))
      && (!this.proxy || /\.onion$/i.test(readPeer(key).host)));
    const worked = free.filter(([, entry]) => entry.good);
    const heard = free.filter(([, entry]) => !entry.good);
    // A node that claimed an address and is connected right now is checked first: its address is the most useful.
    const claimed = heard.filter(([key]) => [...this.connections].some(peer => peer.claims === key));
    const pool = claimed.length ? claimed : heard.length && (!worked.length || randomInt(2)) ? heard : worked;
    if (!pool.length) return;
    const [key, entry] = pool[randomInt(pool.length)];
    entry.tried = now;
    this.dial(key, { once: true });
  }

  // The book over a restart: the addresses that worked, the newest 200. So a node that ran before finds the network
  // again without its seeds, and without their names.
  load() {
    if (!this.file) return;
    try {
      const now = Date.now();
      for (const { at, good } of JSON.parse(readFileSync(this.file, 'utf8')).nodes) {
        const { host, port } = readPeer(String(at));
        if (isIPv4(host) && Number.isSafeInteger(good) && good <= now && now - good < KEPT) this.book.set(`${host}:${port}`, { good, tried: 0, fails: 0 });
        if (this.book.size >= MAX_KNOWN) break;
      }
    } catch {} // no file yet, or one that can't be read: the node starts from its seeds
  }

  save() {
    if (!this.file || !this.find) return;
    const nodes = [...this.book].filter(([, entry]) => entry.good).sort((a, b) => b[1].good - a[1].good).slice(0, 200).map(([at, { good }]) => ({ at, good }));
    try {
      writeFileSync(`${this.file}.part`, `${JSON.stringify({ version: 1, nodes })}\n`);
      renameSync(`${this.file}.part`, this.file);
    } catch (error) {
      this.log(`Couldn't save where the other nodes are: ${error.message}`);
    }
  }

  // --- Setting up a protected link (link.js, docs/protocol.md) -------------------------------------
  //
  // After the two hellos:   the node that dialled -> linkOffer        (its two public keys, in the clear)
  //                         the node it dialled   -> linkAnswer       (its answer to both, in the clear)
  //                         the node that dialled -> sealed identity  (its node key, and a signature over this link)
  //                         the node it dialled   -> sealed identity
  // Only then does either side treat the other as a node: `ready` stays false until its identity is checked.

  startLink(peer, theirHello) {
    const dialler = peer.dialled !== undefined;
    peer.linking = { hellos: dialler ? { helloDialler: peer.said, helloListener: theirHello } : { helloDialler: theirHello, helloListener: peer.said } };
    if (!dialler) return;
    peer.linking.exchange = startExchange();
    this.send(peer, TYPES.linkOffer, peer.linking.exchange.offer);
  }

  takeLink(peer, type, body) {
    const { exchange, hellos } = peer.linking;
    if (type !== (exchange ? TYPES.linkAnswer : TYPES.linkOffer)) throw cheat("It didn't go on with the protected link it offered.");
    peer.linking = null;
    if (exchange) {
      peer.link = exchange.finish(body, hellos);
      this.send(peer, TYPES.identity, proveIdentity(this.key, peer.link)); // the first sealed message
      return;
    }
    const { answer, link } = answerExchange(body, hellos);
    this.send(peer, TYPES.linkAnswer, answer); // still in the clear: the other node needs it to get the keys
    peer.link = link;
  }

  // The node that dialled proves itself first, so nobody gets this node's signature without giving theirs.
  takeIdentity(peer, type, body) {
    if (type !== TYPES.identity) throw cheat("It didn't prove its node key first.");
    const id = checkIdentity(body, peer.link);
    if (peer.pin && peer.pin !== id) throw turnAway(peer, "It proved another node key than the one this node was given for it. This node doesn't talk to it.");
    peer.node = id;
    if (peer.dialled === undefined) this.send(peer, TYPES.identity, proveIdentity(this.key, peer.link));
    if (this.closeTwins(peer)) return;
    this.welcome(peer);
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
    let first = true;
    for (let at = 0; at < body.length; at += HEADER_SIZE) {
      if (peer.gone) return undefined; // it went while we were checking: another node carries on, with what was checked
      const block = decodeHeader(body.subarray(at, at + HEADER_SIZE));
      const known = this.chain.entries.get(block.id);
      if (known) {
        sync.last = known;
        continue;
      }
      const parent = sync.last?.id === block.previous ? sync.last : this.chain.entries.get(block.previous);
      if (!parent) throw cheat("Its headers don't connect.");
      if (first) {
        first = false;
        // Where the branch leaves our chain is known before any work is checked, so a branch that splits too far
        // back costs nothing to refuse.
        if (this.chain.tooDeep(parent)) return this.refuseFar(peer, block.id, () => this.chain.checkHeader(block, parent));
      }
      // The same header from another node, or from one that went, was checked already: the same id is the same header.
      // It is linked to the parent of this pass, since its old parent may since have become a block of our chain (the
      // reorganisation limit finds the fork by walking parents back to our chain: chain.js `tooDeep`).
      const kept = this.checked.get(block.id);
      let entry = kept && { ...kept, parent };
      if (!entry) {
        try {
          entry = this.chain.checkHeader(block, parent);
        } catch (error) {
          if (!error.later) throw error;
          peer.sync = null; // a clock is wrong, theirs or ours. Try again at the next announcement.
          return undefined;
        }
        this.checked.set(block.id, entry);
        if (this.checked.size > MAX_CHECKED) this.checked.delete(this.checked.keys().next().value);
        await breathe(); // checking work takes time, so let the rest of the node run in between
      }
      sync.last = entry;
      sync.ids.push(block.id);
      peer.useful = Date.now();
    }
    if (sync.last && this.chain.tooDeep(sync.last)) return this.refuseFar(peer, undefined, () => sync.last); // its chain splits from ours too far back
    // Bodies only for a branch whose headers already have more work than our chain: one that would win.
    if (sync.last && sync.last.work > this.chain.tip.work) return this.nextBlock(peer);
    if (this.chain.tip.work >= peer.work || sync.ids.length >= this.planned) {
      peer.sync = null; // someone else was faster, or its branch still has less work after `planned` headers
      return undefined;
    }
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
    this.checked.delete(wanted);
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
    if (!this.closed) this.save();
    this.closed = true;
    this.timers?.forEach(clearInterval);
    this.redials.forEach(clearTimeout);
    clearTimeout(this.peersLater);
    for (const peer of this.connections) clearTimeout(peer.welcomeRest);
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
