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
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, isIP, isIPv4 } from 'node:net';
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
const MAX_STRIKES = 5; // payments with bad signatures before a node is banned ...
const STRIKE_HOURS = 1; // ... within this many hours (1.2.4: before, strikes never ran out)
const UNSTRUCK_PER_HOUR = 20, COOL_MINUTES = 10, OTHER_TIP_CHECKS = 20; // 1.2.4: see `unstruck`
const FAILED_CHECKS = 20, FAILED_MINUTES = 10; // 1.2.4: see `failedAt`
const ONION_SETTLED = 10 * 60_000; // an onion visitor that proved its node key and stayed this long isn't pushed out by a newcomer (1.2.4)
const HANDSHAKE_GRACE = 15_000; // a newcomer may push out a connection that hasn't finished its greeting after this long (1.2.4)
const ALONE_AFTER = 2 * 60_000; // with no other node for this long, a node no longer counts as caught up
const CATCH_UP = 10 * 60_000; // ... until it has caught up with the nodes it finds again, or this long after
const MAX_SHARED = 32; // node addresses in one message
const MAX_ADDRESS = 45; // characters of one address
const MAX_KNOWN = 1000; // node addresses a node remembers
const MAX_TAKEN = 256; // ... and how many it takes from one node in an hour
// Before 1.2.3 a node that connects again and again got the whole waiting list each time. Now a public node
// takes at most NEW_PER_MINUTE new connections a minute from one home (the onion service's visitors, which all come from this
// computer, share ONION_NEW_PER_MINUTE), a fresh node first gets at most WELCOME_BYTES of waiting payments and the rest once it
// has stayed WELCOME_REST_MS, and the miner hears of new nodes at most once every PEERS_CHANGED_MS.
const NEW_PER_MINUTE = 20, ONION_NEW_PER_MINUTE = 120, WELCOME_BYTES = 256 * 1024, WELCOME_REST_MS = 20_000, PEERS_CHANGED_MS = 1000;
const OUTBOUND = 8; // nodes a node tries to have dialled itself, when it looks for nodes
const FRESH = 24 * 60 * 60_000; // an address is passed on if this node reached a node there within this long
const KEPT = 14 * 24 * 60 * 60_000; // ... and kept over a restart for this long
const SLACK = 3n; // blocks of work another node may be ahead before this node counts as behind: a new block is announced a moment before it arrives
// Spot checks (the node count only, not a rule): how many blocks one check asks for at once, and the time a real node
// gets to answer them: CHECK_TIME, plus a second for each CHECK_RATE bytes asked for, at most two thirds of `patience`.
const CHECK_BLOCKS = 3;
const CHECK_TIME = 5000;
const CHECK_RATE = 100_000; // about what a slow home connection sends
const MAX_HELD = 4 * AHEAD; // block requests one node may have waiting while a check holds them back
const short = peer => `${peer.about.reward.slice(0, 6)}…${peer.about.reward.slice(-4)}`;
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
// Level 3 and up (1.1.0): the bit 0x40 says "I dialled this connection once, to try an address from my book" (`ONCE`),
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
// From level 3 (1.1.0) a node knows bridge items (bridge.js). An older one would take one for a payment message that is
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
// passed on to, a node that is itself on such an address. 100.64.0.0 to 100.127.255.255 is what internet providers and private networks
// hand out behind one shared address (1.2.7).
export const isLocal = host => /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/.test(host) || !isIPv4(host);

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
        if (!(length <= (typeof limits === 'function' ? limits(head[0], length) : limits[head[0]]))) throw cheat('A message was too big or had an unknown type.');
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
  constructor({ chain, queue, submit, port, peers = [], log = () => {}, planned = MAX_PLANNED, retry = 5000, keepalive = 30_000, patience = 30_000, batch = MAX_HEADERS, maxInbound = 64, open = false, proxy = null, maxPerHome = open ? 8 : maxInbound, onionPlaces = open ? 32 : maxInbound, newPerMinute = open ? NEW_PER_MINUTE : Infinity, onionVisitors = open, onionNewPerMinute = open ? ONION_NEW_PER_MINUTE : Infinity, ban = BAN, banLoopback = false, reserve = [], grace = 60_000, idle = 15 * 60_000, paymentRate = PAYMENT_RATE, aloneAfter = ALONE_AFTER, catchUp = CATCH_UP, onPeers = () => {}, about = {}, checkEvery = 0, oneLocal = false, links = LINKS, key, find = false, outbound = OUTBOUND, findEvery = 5000, askEvery = 10 * 60_000, shareEvery = 60_000, retryKnown = 10 * 60_000, selfWait = 10 * 60_000, file }) {
    Object.assign(this, { chain, queue, submit, port, log, planned, retry, keepalive, patience, batch, maxInbound, open, proxy, maxPerHome, onionPlaces, newPerMinute, onionVisitors, onionNewPerMinute, ban, banLoopback, grace, idle, paymentRate, aloneAfter, catchUp, onPeers, checkEvery, oneLocal, links, find, outbound, findEvery, askEvery, shareEvery, retryKnown, selfWait, file });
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
    this.unstruckTimes = new Map(); // home -> when it sent payments refused without a strike
    this.cooling = new Map(); // home -> until when its new connections are refused (no ban)
    this.failed = new Map(); // home (all of Tor: 'onion') -> when checks of its payments failed while it was on another tip (1.2.4)
    this.otherTip = { tokens: OTHER_TIP_CHECKS, filled: Date.now() };
    this.far = new Map(); // "home first-block-id" -> until when: branches a node showed that split too far back
    this.self = Buffer.concat([MARK, Buffer.from([LEVEL | (links === 'off' ? NO_LINKS : 0)]), randomBytes(4)]);
    this.about = encodeAbout({ ...about, open });
    this.connections = new Set();
    this.relayed = { in: 0, out: 0 }; // blocks downloaded from peers, and blocks sent to peers that asked, since the start
    this.checked = new Map(); // id -> a header checked while catching up, until its block is here (MAX_CHECKED)
    this.dials = new Set(peers);
    this.toldHomes = new Set(); // homes where one of `dials` answered as a node (1.2.7)
    this.takenFrom = new Map(); // home -> { since, taken }: addresses taken from it in the last hour (1.2.7)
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
    // proves nothing, so it is never final: long enough that a node listed among its own seeds doesn't keep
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
  // True while this node shouldn't pass payments on: it is catching up (`alone`), or a header it checked itself proves the
  // network is ahead (1.2.4: `alone` ends after `catchUp` even in the middle of a slow first download).
  // Checked headers carry real work, so a node that only claims more can't switch the relay off.
  get holding() {
    if (this.chain.alone) return true;
    return this.mostShown > this.chain.tip.work + SLACK * workOf(this.chain.nextTarget(this.chain.tip));
  }

  // The most work any node has proved with checked headers. Not `newestKnown`: that goes by height, for the status, and a longer branch
  // with less work would hide a heavier one (1.2.7).
  get mostShown() {
    let most = 0n;
    for (const peer of this.connections) {
      const work = peer.ready && !peer.far ? peer.sync?.last?.work ?? 0n : 0n;
      if (work > most) most = work;
    }
    return most;
  }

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
      // A claim alone counts only from a node this one was told to dial, or keeps a place for. One from the address book is
      // anybody's: what it proves with headers counts, what it only says doesn't (1.2.7).
      const work = ((peer.dialled !== undefined && !peer.once) || peer.reserved) && peer.work > shown ? peer.work : shown;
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
      const reserved = this.reserve.has(from), loop = LOOPBACK.test(plain(socket.remoteAddress ?? ''));
      let inbound = [...this.connections].filter(peer => !peer.dialled);
      if (this.banned(from) || (!reserved && (this.cooling.get(from) ?? 0) > Date.now())) return socket.destroy();
      // The rate first, so a refused newcomer pushes nobody out (1.2.4).
      if (!reserved && !this.arrive(from, loop ? this.onionNewPerMinute : this.newPerMinute)) return socket.destroy();
      // One visitor can't take every place. From 1.2.2 the visitors from this computer, which are the onion service's (Tor hands
      // every onion visitor over from 127.0.0.1), share their own cap, `onionPlaces`, not the 8 of one address.
      const cap = loop ? this.onionPlaces : this.maxPerHome;
      const same = inbound.filter(peer => peer.from === from);
      if (!reserved && same.length >= cap) {
        // All of Tor arrives from here, so before 1.2.4 one person could hold every onion place and keep new
        // Veil-mode nodes out. Now a new onion visitor can push out one that isn't settled: settled ones finished their
        // greeting, proved a node key and stayed ONION_SETTLED. Picked at random (the one useful longest ago was, most
        // often, an honest node). Other addresses keep their hard cap.
        // Only one past the usual rules (unfinished after HANDSHAKE_GRACE, or nothing useful for `grace`), at random among the
        // newest half of those: someone who keeps opening connections mostly pushes out his own.
        // At most half the onion places are kept as settled, the longest-connected (otherwise idle
        // connections that only proved a key could hold every place for good).
        const now = Date.now(), longLived = same.filter(peer => peer.ready && peer.node !== undefined && now - peer.opened > ONION_SETTLED)
          .sort((a, b) => a.opened - b.opened).slice(0, Math.floor(cap / 2));
        const settled = peer => longLived.includes(peer);
        const due = peer => (!peer.ready && now - peer.opened > HANDSHAKE_GRACE) || now - peer.useful > this.grace;
        const open = same[0]?.onion ? same.filter(peer => !peer.reserved && !settled(peer) && due(peer)).sort((a, b) => b.opened - a.opened) : [];
        const newest = open.slice(0, Math.ceil(open.length / 2));
        const victim = newest.length ? newest[randomInt(newest.length)] : null;
        if (!victim) return socket.destroy();
        victim.socket.destroy();
        this.connections.delete(victim);
        inbound = inbound.filter(peer => peer !== victim); // the general check below counts without it
      }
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

  // The largest message `peer` may send now (1.2.4): before its hello only a hello, while setting up a link
  // only the link's offer or answer, before its identity only that; the full limits once it is ready. Before, a message
  // header alone made the node set aside up to a block's size for a connection that had sent nothing else.
  // A type that has no place yet may still be small (SMALL bytes), so it is refused with the reason, not only its size.
  // On a protected link the first 5 bytes of a message, its type and length, travel in the clear: when they make no sense, anyone on
  // the way can have changed them, so the connection ends without a ban (1.2.7).
  limitFor(peer, type, length = 0) {
    const most = this.mostFor(peer, type);
    if (peer.link && !(type === TYPES.sealed && length <= most)) peer.harmless = true;
    return most;
  }

  mostFor(peer, type) {
    const SMALL = 64;
    if (peer.ready) return this.limits[type];
    if (peer.tail === undefined) return type === TYPES.hello ? 72 : SMALL;
    if (peer.linking) return type === TYPES.linkOffer || type === TYPES.linkAnswer ? this.limits[type] : SMALL;
    if (peer.link) return type === TYPES.sealed ? 1 + IDENTITY_SIZE + TAG_SIZE + 64 : SMALL;
    return this.limits[type];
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
    // Only a real loopback address or `localhost`: a name like 127.example.com or 127.<...>.onion goes through the proxy
    // (1.2.4: before, it was looked up and dialled directly, past Tor).
    if (!this.proxy || (isIP(host) && LOOPBACK.test(host)) || host.toLowerCase() === 'localhost') {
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
  // 1.2.4: a connection that never finished its greeting is closed after `patience` (30 s), before it could
  // reach `grace` (60 s), so it was never pushed out: connections that only ever opened could keep every place. Now one that
  // hasn't finished after HANDSHAKE_GRACE can be pushed out too, and those go first.
  leastUseful(inbound, forReserved) {
    const now = Date.now();
    const unfinished = peer => !peer.ready && now - peer.opened > HANDSHAKE_GRACE;
    const candidates = inbound.filter(peer => !peer.reserved && (forReserved || unfinished(peer) || now - peer.useful > this.grace));
    const worse = (a, b) => (unfinished(a) !== unfinished(b) ? unfinished(a) : a.useful < b.useful);
    return candidates.reduce((worst, peer) => (!worst || worse(peer, worst) ? peer : worst), null);
  }

  async talk(socket, dialled, from, reserved = false, once = false) {
    const now = Date.now();
    const peer = { socket, dialled, from, reserved, once, ready: false, work: 0n, sync: null, asked: 0, heard: now, useful: now, opened: now, tokens: PAYMENT_BURST, filled: now };
    // On a public node every connection from this computer is an onion visitor (Tor hands them over from 127.0.0.1): nobody
    // knows where it is, so it is never treated as local, can't name an address of its own, and all of them count as one
    // home in the node count (1.2.4). `onionVisitors: false` is for several public nodes on one computer (tests).
    peer.onion = dialled === undefined && this.onionVisitors && LOOPBACK.test(plain(socket.remoteAddress ?? ''));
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
      for await (const { type, body } of readMessages(socket, (kind, length) => this.limitFor(peer, kind, length))) {
        if (this.closed) break; // this node is stopping: what had already arrived is not handled any more (1.2.7)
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
        // An address from the book that answers with something else before any greeting isn't a node that cheats: anyone may have
        // named it, with the port of another service (SSH, mail) on an honest node's computer. It counts as a dial that found
        // no node (`missed`), with no ban. And a try from the book never bans the home of a node this one was told to
        // dial, or keeps a place for (1.2.7).
        const unproven = once && (peer.tail === undefined || this.toldHomes.has(home(address)) || this.reserve.has(home(address)));
        if (error.cheat && !peer.harmless && !unproven && (this.banLoopback || !LOOPBACK.test(address))) this.banFor(home(address));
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

  // Offers `peer` every payment that waits now, the best first: up to `first` bytes at once, then up to one block's worth every
  // WELCOME_REST_MS. Before 1.2.7 it ended after one block's worth, so a new node never heard of the rest from this one. What comes
  // in later is passed on by itself.
  offerWaiting(peer, first = WELCOME_BYTES) {
    clearTimeout(peer.welcomeRest);
    const list = this.queue.all().filter(payment => takes(peer, payment.bytes));
    let at = 0;
    const step = most => {
      for (let bytes = 0; at < list.length; at++) {
        if (!this.queue.get(list[at].id)) continue; // in a block by now, or gone
        if (bytes + list[at].bytes.length > most) break;
        bytes += list[at].bytes.length;
        this.send(peer, TYPES.payment, list[at].bytes);
      }
      if (at < list.length) peer.welcomeRest = setTimeout(() => {
        // Not while catching up (all is offered again after it), and not to a node that doesn't read what it is sent.
        if (this.closed || peer.gone || !this.connections.has(peer) || this.holding || peer.socket.writableLength > this.maxUnsent / 4) return;
        step(this.queue.room);
      }, WELCOME_REST_MS);
    };
    step(first);
  }
  offerAll() { for (const peer of this.connections) if (peer.ready) this.offerWaiting(peer, this.queue.room); }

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
    // 1.2.4: before, any one ready node that claimed no more work than ours ended
    // this at once, also a node that connected to us first while the seeds hadn't answered yet, so a restarting node on a
    // side branch kept it under the reorganisation limit. Now one of the nodes this node was told to dial (a seed, --peer)
    // must be here and caught up too; nodes on branches refused as too far back don't count. Without such a node, after
    // `catchUp` as before.
    const told = ready.filter(peer => peer.dialled !== undefined && !peer.once);
    const caughtUp = (!this.dials.size || told.some(peer => !peer.far)) && ready.every(peer => peer.far || (!peer.sync && peer.work <= this.chain.tip.work));
    // The fallback after `catchUp` stays unconditional: a node that only claims more work and never delivers must not hold this
    // node (and its miner) "not caught up" for ever (see the tests in synced.test.js and peers.test.js).
    if (caughtUp || now - this.rejoined >= this.catchUp) {
      this.chain.alone = false;
      this.rejoined = null;
      for (const peer of ready) peer.far = false;
      this.log('Caught up with the other nodes again.');
      // What waited while this node caught up goes out now, once (1.2.4: while `alone` nothing is passed on).
      if (!this.holding) this.offerAll();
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
    // Onion visitors all come from this computer: each is counted alone, so one can't use up another's strikes
    // (1.2.4). They are never banned, only disconnected, as before.
    // From 1.2.4 an onion visitor's strikes stay on its connection, and every strike counts for an hour.
    const now = Date.now(), fresh = list => (list ?? []).filter(at => now - at < STRIKE_HOURS * 60 * 60_000);
    if (peer.onion) {
      peer.strikes = [...fresh(peer.strikes), now];
      if (peer.strikes.length >= MAX_STRIKES) throw cheat(reason);
      return;
    }
    const from = homeOf(peer);
    const times = [...fresh(this.strikes.get(from)), now];
    this.strikes.delete(from);
    if (this.strikes.size >= MAX_BANS) this.strikes.delete(this.strikes.keys().next().value);
    this.strikes.set(from, times);
    if (times.length >= MAX_STRIKES) {
      this.strikes.delete(from);
      throw cheat(reason);
    }
  }

  // What no honest node does, but isn't clearly cheating either: a bad signature from a node behind our tip, old keys (of the last
  // few blocks) from a node at our tip, blocks it showed and then didn't have. At most UNSTRUCK_PER_HOUR from one home in an hour,
  // counted across its connections; past it the node is let go and its home's new connections are refused for COOL_MINUTES, with
  // no ban. An onion visitor is counted on its own connection (all of Tor shares one address). What an honest node on another
  // tip can do is never counted here: see `failedAt`.
  unstruck(peer, reason) {
    const now = Date.now(), recent = list => (list ?? []).filter(at => now - at < 60 * 60_000);
    if (peer.onion) {
      peer.unstruckTimes = [...recent(peer.unstruckTimes), now];
      if (peer.unstruckTimes.length > UNSTRUCK_PER_HOUR) throw turnAway(peer, reason);
      return;
    }
    const from = homeOf(peer), times = [...recent(this.unstruckTimes.get(from)), now];
    this.unstruckTimes.delete(from);
    if (this.unstruckTimes.size >= MAX_BANS) this.unstruckTimes.delete(this.unstruckTimes.keys().next().value);
    this.unstruckTimes.set(from, times);
    if (times.length > UNSTRUCK_PER_HOUR) {
      this.unstruckTimes.delete(from);
      if (this.cooling.size >= MAX_BANS) this.cooling.delete(this.cooling.keys().next().value);
      this.cooling.set(from, now + COOL_MINUTES * 60_000);
      throw turnAway(peer, reason);
    }
  }

  // A node on another tip than ours honestly passes on payments that fail here: it has a key change we don't have yet, or lacks one
  // we have. Someone can send it such payments to pass on, so it is never struck, let go or refused for them. But a check that
  // fails costs this node time, so one home gets FAILED_CHECKS of them in FAILED_MINUTES. Past that its payments are left
  // unchecked while it is on another tip; at our tip they count as always. Lying about its tip gains a node nothing: ahead or
  // behind, it has the same few. Returns those of the last minutes.
  failedAt(peer) {
    const now = Date.now(), from = peer.onion ? 'onion' : homeOf(peer);
    const times = (this.failed.get(from) ?? []).filter(at => now - at < FAILED_MINUTES * 60_000);
    return { from, times, full: times.length >= FAILED_CHECKS };
  }
  noteFailed(peer) {
    const { from, times } = this.failedAt(peer);
    this.failed.delete(from);
    if (this.failed.size >= MAX_BANS) this.failed.delete(this.failed.keys().next().value);
    this.failed.set(from, [...times, Date.now()]);
  }

  // The budget for checking payments from nodes on another tip: OTHER_TIP_CHECKS a second, across all nodes.
  otherTipBudget() {
    const now = Date.now(), bucket = this.otherTip;
    bucket.tokens = Math.min(OTHER_TIP_CHECKS, bucket.tokens + ((now - bucket.filled) / 1000) * OTHER_TIP_CHECKS);
    bucket.filled = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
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
      if (type !== TYPES.sealed) throw turnAway(peer, 'It sent an unprotected message on a protected link.');
      // A message that doesn't open was changed on the way, and nothing says that the other node did it: anyone on the path can.
      // The connection ends, without a ban (1.2.7).
      try { ({ type, body } = peer.link.open(body)); } catch (error) { peer.harmless = true; throw error; }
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
      case TYPES.getBlock:
        size(body, 32);
        return this.serveBlock(peer, toHex(body));
      case TYPES.block: return peer.check ? this.takeCheck(peer, body) : this.takeBlock(peer, body);
      case TYPES.about:
        size(body, 36);
        peer.about ??= decodeAbout(body); // what it said first stays for this connection
        return undefined;
      case TYPES.getNodes:
        size(body, 0);
        return this.shareNodes(peer);
      case TYPES.nodes: return this.takeNodes(peer, body);
      case TYPES.payment: {
        if (!this.takeToken(peer)) return undefined;
        const elsewhere = peer.work !== this.chain.tip.work; // it is on another tip than this node
        let checks = 0, counted = false; // signature checks this payment took so far; whether a failed one was counted
        // From a node on another tip a payment's signatures can fail honestly, so such payments are never struck. Their
        // checks share one budget across all nodes, OTHER_TIP_CHECKS a second; past it they are dropped unchecked, which an
        // honest node's payment survives (other nodes pass it on too). Without it, nodes that claimed another work could keep a
        // node checking signatures without end. Charged right before a check, after the free ones, so junk can't use it up.
        try {
          this.submit(body, peer, !elsewhere ? {} : { beforeCheck: () => {
            // Asked a second time for the same payment: the first check has failed already, whatever comes now (1.2.5).
            if (checks && !counted) { this.noteFailed(peer); counted = true; }
            if (this.failedAt(peer).full || !this.otherTipBudget()) throw new Refused('Too many payments to check at the moment.');
            checks++;
          } });
          peer.useful = Date.now();
        } catch (error) {
          if (!(error instanceof Refused) || error.cheat) throw error;
          // 1.2.4: a short-form payment's signatures are checked with the keys THIS node's chain has. A node
          // on another tip passes one on honestly (more work: a key change we don't have yet; less: one it lacks). So a bad
          // signature counts most when it claims exactly our tip's work. From a node behind us it is no honest mistake either
          // (old keys of the last few blocks are told apart: queue.js STALE_BLOCKS), so a node that keeps sending such payments is
          // let go, not banned. From one ahead of us it can be. Payments that carry their keys stay cheating (`error.cheat`).
          if (elsewhere && checks && !counted && (error.badSignature || error.stale)) this.noteFailed(peer);
          if (error.badSignature) {
            // The same work can still be another block: two blocks at one height, and only one of them has the key change. So a node at
            // our own work is let go like one behind us, not banned (1.2.5). Tor visitors are never banned: they keep the lower limit.
            if (!elsewhere && peer.onion) this.strike(peer);
            else if (!elsewhere) this.unstruck(peer, 'It kept sending payments with bad signatures.');
            else if (peer.work < this.chain.tip.work) this.unstruck(peer, 'Too many payments whose signatures fail here.');
          }
          // Old keys: a node at our tip knows they were changed; one on another tip may not.
          // Each of these took two checks, so a Tor visitor at our work gets the lower limit here too (1.2.5).
          if (error.stale && !elsewhere) peer.onion ? this.strike(peer, 'Too many payments signed with keys their accounts changed.') : this.unstruck(peer, 'Too many payments signed with keys their accounts changed.');
          // the rest can happen to honest nodes
        }
        return undefined;
      }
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
    // be copied, a node key can't (1.2.3).
    if (this.links !== 'off' && peer.level >= LINK_LEVEL && !(body[67] & NO_LINKS)) return this.startLink(peer, body);
    if (this.closeTwins(peer)) return undefined;
    if (peer.pin) throw turnAway(peer, "It can't set up a protected link, and this node was given its node key to check.");
    if (this.links === 'require') throw turnAway(peer, "It can't set up a protected link, and this node only takes those.");
    return this.welcome(peer);
  }

  // The same node on another connection (its greeting's last 8 bytes are the same on every connection to it). One connection
  // to it is enough, so one may close (`spareOf`). True if `peer` itself closed.
  // 1.2.3: anyone can copy another node's tail into a greeting. So a connection over a protected link is the twin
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
    // While this node is behind the network it doesn't pass on waiting payments: its view of the accounts may be old (1.2.4:
    // payments signed with keys an account has since changed got a catching-up node banned by its peers).
    if (!this.holding) this.offerWaiting(peer);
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
    if (!peer.once && !LOOPBACK.test(host)) this.toldHomes.add(home(host));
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
    const toLocal = !peer.onion && isLocal(plain(peer.socket.remoteAddress ?? ''));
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
    const from = plain(peer.socket.remoteAddress ?? '');
    // Counted per home, not per connection, so connecting again doesn't start a new count (1.2.7). All of Tor is one home.
    const source = peer.onion ? 'onion' : home(from);
    let count = this.takenFrom.get(source);
    if (!count || now - count.since > 60 * 60_000) {
      this.takenFrom.delete(source);
      if (this.takenFrom.size >= MAX_BANS) this.takenFrom.delete(this.takenFrom.keys().next().value);
      this.takenFrom.set(source, count = { since: now, taken: 0 });
    }
    for (const { host, port } of nodes) {
      if (count.taken >= MAX_TAKEN) return;
      if (!host) {
        // The sender's own: the address this node sees it from, and the port it says it listens on.
        if (peer.onion || !isIPv4(from) || (from.startsWith('127.') && port === this.port)) continue;
        peer.claims = `${from}:${port}`;
        if (peer.claims !== peer.at) this.know(peer.claims);
      } else if (isIPv4(host) && (!isLocal(host) || (!peer.onion && isLocal(from))) && !(host.startsWith('127.') && port === this.port)) this.know(`${host}:${port}`);
      else continue;
      count.taken++;
    }
  }

  // Every few seconds, while this node has dialled fewer nodes than it wants: one address from the book is tried.
  // Half the time one that worked before, half the time one that was only heard of. One that failed waits longer
  // each time. So a list of made-up addresses costs this node one connection every few seconds at most.
  findMore() {
    if (this.closed || [...this.connections].filter(peer => peer.dialled !== undefined).length >= this.outbound) return;
    const now = Date.now();
    const taken = new Set();
    // One dialled node per home, so one computer with many ports can't take this node's places (1.2.7). Local addresses
    // aren't held to that: several nodes on one computer or network are a test or a home setup.
    const homes = new Set();
    for (const peer of this.connections) {
      const there = plain(peer.socket.remoteAddress ?? '') || (peer.dialled !== undefined ? readPeer(String(peer.dialled)).host : '');
      if (peer.dialled !== undefined && there && !isLocal(there)) homes.add(home(there));
      if (peer.at) taken.add(peer.at);
      if (peer.once) taken.add(String(peer.dialled));
      // A node dialled by name is known by its address only once it has said hello. Its open connection counts already.
      const host = plain(peer.socket.remoteAddress ?? '');
      if (peer.dialled !== undefined && isIPv4(host)) taken.add(`${host}:${readPeer(String(peer.dialled)).port}`);
    }
    const waits = entry => (entry.tried ? Math.min(6 * 60 * 60_000, this.retryKnown * 2 ** Math.min(entry.fails, 10)) : 0);
    // In Veil mode (from 1.2.2) only onion addresses: an IP address through Tor would leave through an exit, and many
    // hosts drop traffic from Tor exits.
    const free = [...this.book].filter(([key, entry]) => !taken.has(key) && !homes.has(home(readPeer(key).host)) && now - entry.tried >= waits(entry) && !this.banned(home(readPeer(key).host))
      && !((this.cooling.get(home(readPeer(key).host)) ?? 0) > now) // one that was let go isn't looked for again while it cools off (1.2.5)
      && (!this.proxy || /\.onion$/i.test(readPeer(key).host)));
    const worked = free.filter(([, entry]) => entry.good);
    const heard = free.filter(([, entry]) => !entry.good);
    // An address a connected node claims for itself gets no head start: anyone can claim one, and connect again to claim the
    // next (1.2.7). The home is picked first and then one of its addresses, so many ports on one home are no better than one.
    const pool = heard.length && (!worked.length || randomInt(2)) ? heard : worked;
    if (!pool.length) return;
    const byHome = new Map();
    for (const item of pool) {
      const { host } = readPeer(item[0]), of = isLocal(host) ? item[0] : home(host);
      byHome.set(of, [...(byHome.get(of) ?? []), item]);
    }
    const choices = [...byHome.values()][randomInt(byHome.size)];
    const [key, entry] = choices[randomInt(choices.length)];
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
      rmSync(`${this.file}.part`, { force: true }); // a name planted there (a link to a file elsewhere) is removed first and never written through (1.2.8)
      writeFileSync(`${this.file}.part`, `${JSON.stringify({ version: 1, nodes })}\n`, { flag: 'wx' });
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
    // `asked`: blocks asked for and not here yet, in order. `claimed`: the work it said it has when this began.
    peer.sync = { last: null, ids: [], next: 0, asked: [], claimed: peer.work };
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
      // A block this node found broken, or one built on it, is never fetched again (1.2.4: known and
      // already-checked headers skipped every check, so the same broken branch could be shown again and again).
      if (this.chain.broken.has(block.id) || this.chain.broken.has(block.previous)) throw cheat('It showed a block that breaks the rules.');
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
        // The alarm's check never builds a RandomX cache: a claim of more work costs the claimer nothing (1.2.4).
        if (this.chain.tooDeep(parent)) return this.refuseFar(peer, block.id, () => this.chain.checkHeader(block, parent, { cachedOnly: true }));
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
          // A clock is wrong, theirs or ours, or a RandomX cache can't be built yet. What was checked already isn't lost: if it
          // has more work than our chain, its blocks are fetched now (1.2.4), else try at the next announcement.
          if (sync.last && sync.last.work > this.chain.tip.work) return this.nextBlock(peer);
          peer.sync = null;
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
    // A header of our own chain is no branch: it can't split from ours (1.2.4: one old header of our chain, from a node
    // that claimed more work, raised a checkpoint alarm).
    if (sync.last && !this.chain.isBest(sync.last) && this.chain.tooDeep(sync.last)) return this.refuseFar(peer, undefined, () => sync.last); // its chain splits from ours too far back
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
    // Empty is "I don't have it" (docs/protocol.md, type 5), which an honest node may say of a branch it left and dropped.
    // Before 1.2.4 it was banned for a day for that.
    const missing = Boolean(wanted) && body.length === 0;
    if (!missing && (!wanted || blockId(body.subarray(0, HEADER_SIZE)) !== wanted)) throw cheat("It sent a block we didn't ask for.");
    sync.asked.shift();
    peer.asked = sync.asked.length ? Date.now() : 0; // the wait starts again for the next one that's on its way
    if (missing && !sync.short) {
      sync.short = true;
      this.unstruck(peer, 'Too many blocks it showed and then didn\'t have.');
    }
    if (sync.short) {
      // The blocks after the missing one can't be joined to our chain. The answers still on their way are only waited for; then
      // this download is over, and its next announcement (or one that came meanwhile) starts a new one. Other nodes carry on.
      if (sync.asked.length) return undefined;
      peer.sync = null;
      return peer.work === sync.claimed ? undefined : this.sync(peer);
    }
    if (this.closed) return undefined; // stopped meanwhile: the file with the blocks is closed, or about to be (1.2.7)
    if (!this.chain.entries.has(wanted)) this.chain.add(body); // unless another node brought it first
    this.checked.delete(wanted);
    this.relayed.in++;
    peer.useful = Date.now();
    this.nextBlock(peer);
  }

  // --- The node count (nodes.js), on a node started with --count-nodes ------------------------------

  // Whether a node says its chain has about as much work as ours. Its word alone: the spot check is the proof.
  caughtUp(peer) { return peer.work + SLACK * workOf(this.chain.nextTarget(this.chain.tip)) >= this.chain.tip.work; }

  // Every `checkEvery` or so, each node that announced a reward address is asked for CHECK_BLOCKS blocks at once,
  // picked at random from the part of our chain that no longer changes, and its answers are compared with our copies.
  // A real node answers from its own disk without noticing. A script that only says hello can't. Nor can a relay
  // that fetches the answers from this node: while a check is under way, this node holds back the blocks asked for by
  // that node or by anyone from its home, and the blocks being checked from everyone, until the answers are in or the
  // time is up (serveBlock). A relay that fetches them from another node must do it in the time a real node gets.
  // Nothing is fetched from the checked node until its answers are here, so they can't be mixed up with other
  // blocks. The node count only: no rule of blocks or payments changes.
  spotCheck() {
    const now = Date.now();
    for (const peer of this.connections) {
      const { check } = peer;
      if (!check || check.over || now <= check.deadline) continue;
      check.over = true; // too slow: the count stops now. Its answers may still come, and are taken as answers.
      peer.checked = false;
      this.log(`Spot check: ${short(peer)} didn't answer in time.`);
    }
    this.release(now);
    const { height } = this.chain.tip;
    const settled = height - this.chain.network.maxReorg;
    const most = settled >= 1 ? settled : height;
    if (most < 1) return;
    for (const peer of this.connections) {
      if (!peer.ready || !peer.about?.reward || peer.sync || peer.check || peer.far || now < (peer.nextCheck ?? 0) || !this.caughtUp(peer)) continue;
      const heights = new Set();
      while (heights.size < Math.min(CHECK_BLOCKS, most)) heights.add(randomInt(1, most + 1));
      const ids = [...heights].map(at => this.chain.best[at].id);
      const bytes = ids.reduce((sum, id) => sum + this.chain.store.read(this.chain.entries.get(id).place).length, 0);
      const time = Math.min((this.patience * 2) / 3, CHECK_TIME + (1000 * bytes) / CHECK_RATE);
      peer.check = { ids, answers: 0, ok: true, over: false, deadline: now + time };
      for (const id of ids) this.ask(peer, TYPES.getBlock, fromHex(id));
    }
  }

  // A wrong, empty or late answer is not breaking a rule: the count for that address stops, and it's asked again
  // sooner.
  takeCheck(peer, body) {
    const { check } = peer;
    const entry = this.chain.entries.get(check.ids[check.answers++]);
    const ours = entry?.place === undefined ? null : this.chain.store.read(entry.place);
    if (!(ours && body.length > 0 && body.equals(ours))) check.ok = false;
    const now = Date.now();
    if (check.answers < check.ids.length) {
      peer.asked = now; // the next answer is on its way
      return;
    }
    peer.check = null;
    peer.asked = 0;
    peer.checked = check.ok && !check.over && now <= check.deadline;
    peer.nextCheck = now + (peer.checked ? this.checkEvery * (0.5 + Math.random() * 0.75) : this.checkEvery / 10);
    if (peer.checked) peer.useful = now; // it holds the chain, so it isn't dropped as idle when the node is crowded
    this.release(now);
    this.sync(peer); // an announcement may have come while waiting
  }

  // The nodes whose check under way a block request from `peer` must wait for: its own, and those of the other
  // connections from its home (homes as in counted(): nodes on this computer only with `oneLocal`).
  checksFor(peer, now) {
    const address = plain(peer.socket.remoteAddress ?? '');
    const from = this.oneLocal || !LOOPBACK.test(address) ? home(address) : null;
    const found = [];
    for (const other of this.connections) {
      const { check } = other;
      if (!check || check.over || now > check.deadline) continue;
      if (other === peer || (from !== null && home(plain(other.socket.remoteAddress ?? '')) === from)) found.push(other);
    }
    return found;
  }

  beingChecked(id, now) {
    for (const { check } of this.connections) if (check && !check.over && now <= check.deadline && check.ids.includes(id)) return true;
    return false;
  }

  // A block another node asked for. On a node that counts nodes, it waits while a check holds it back (spotCheck), and
  // a node's requests are answered in the order asked. A node that asks for a block it is being checked on is fetching its
  // answer: that check fails. A real node has the block: it said it has caught up. Another node of the same home may ask for one
  // while it catches up, so that only waits, and an answer fetched that way comes too late.
  serveBlock(peer, id) {
    if (!this.checkEvery) return this.sendBlock(peer, id);
    const now = Date.now();
    const checks = this.checksFor(peer, now);
    if (checks.includes(peer) && peer.check.ok && peer.check.ids.includes(id)) {
      peer.check.ok = false;
      this.log(`Spot check: ${short(peer)} asked for a block it is being checked on. The check fails.`);
    }
    if (peer.held?.length || checks.length || this.beingChecked(id, now)) {
      peer.held ??= [];
      if (peer.held.length >= MAX_HELD) return peer.socket.destroy(); // far more than a node catching up asks for
      peer.held.push(id);
      return undefined;
    }
    return this.sendBlock(peer, id);
  }

  sendBlock(peer, id) {
    const entry = this.chain.entries.get(id);
    if (entry?.place !== undefined) this.relayed.out++;
    return this.send(peer, TYPES.block, entry?.place === undefined ? undefined : this.chain.store.read(entry.place));
  }

  // Answers the requests held back, in order, as far as no check holds them any more: one block at a time, as a node reads them.
  // All at once, big blocks would be more than may wait for one node (`maxUnsent`), and it would be cut off.
  release(now = Date.now()) {
    for (const peer of this.connections) {
      const { socket } = peer;
      while (peer.held?.length && !socket.writableNeedDrain && !this.checksFor(peer, now).length && !this.beingChecked(peer.held[0], now)) this.sendBlock(peer, peer.held.shift());
      if (!peer.held?.length || !socket.writableNeedDrain || peer.draining) continue;
      peer.draining = true;
      socket.once('drain', () => { peer.draining = false; this.release(); });
    }
  }

  // The reward addresses that count right now, each with the version of the node that announced it: the node is
  // connected, says it has caught up, and passed its last spot check. A home (one IPv4 address, or one IPv6 /56)
  // counts for one address at a time: the one its first checked connection announced. Nodes on this computer aren't held to
  // that unless asked, so local setups work. Homes are only looked at here, and never kept.
  counted() {
    const homes = new Map(); // home -> the address it counts for
    const found = new Map(); // address -> version
    for (const peer of this.connections) { // in the order they connected
      const reward = peer.ready && peer.about?.reward;
      if (!reward) continue;
      const address = plain(peer.socket.remoteAddress ?? '');
      if (this.oneLocal || peer.onion || !LOOPBACK.test(address)) {
        const from = peer.onion ? 'onion' : home(address); // all of Tor is one home: it can't show more (1.2.4)
        // Only a node that passed its check and has caught up takes its home's place: before 1.2.7 a visitor without a
        // chain could hold it.
        if (!(peer.checked && !peer.far && this.caughtUp(peer))) continue;
        if (!homes.has(from)) homes.set(from, reward);
        if (homes.get(from) !== reward) continue;
      }
      if (peer.checked && !peer.far && this.caughtUp(peer)) found.set(reward, peer.about.version);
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
