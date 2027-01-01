// A small web API for the block explorer and the wallet app. It never takes a secret key.
// Amounts are strings, in the smallest unit. Times are seconds since 1970.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { decodeAddress } from './address.js';
import { HEADER_SIZE, minerTagged } from './block.js';
import { fromHex, fromNumber, toHex } from './bytes.js';
import { Limits, visitor } from './limits.js';
import { HOST, networkHeight } from './peers.js';
import { PAYMENT_SIZE } from './payment.js';
import { Refused, TooMany } from './refused.js';
import { workOf } from './difficulty.js';
import { burned, COIN, feePerKBOf, maxBlockSizeOf, minFee, mined, reserveOf, REWARD_WAIT, rewardAt, settledAt, supplyLimit } from './rules.js';
import { Stats } from './stats.js';
import { bridgeView, releasesView, reserveView } from './bridge.js';
import { MAX_WORK, MAX_WORK_SENT, Work } from './work.js';

const MAX_BODY = 256 * 1024; // the biggest payment takes about 30 KB as text, the biggest bridge item about 200 KB
// What this node can do, so wallets can switch features on by themselves.
export const FEATURES = { keyChange: true, keysOnce: true };
const MAX_LISTED = 50; // newest payments shown for an account
const MAX_SENT = 60; // payments and key changes one visitor may send in a minute
const MAX_RANGE = 35 * 24 * 60 * 60; // seconds one leaderboard may cover
// The routes that read something after their name, like /api/blocks/12. After any other name nothing may follow (1.2.5: it was ignored, so
// /api/status/height answered the whole status).
const WITH_KEY = new Set(['GET bridge', 'GET blocks', 'GET charts', 'GET signed', 'GET payments', 'GET accounts']);
const LOCAL_PAGE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));

const coins = units => `${units / COIN}.${String(units % COIN).padStart(8, '0')}`.replace(/\.?0+$/, '');

class Problem extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const SIGNATURES_A_SECOND = 40, WORK_A_SECOND = 10; // across all visitors (1.2.4): about 40% of one core at most

export async function startApi(node, port, site, { trustProxy = false } = {}) {
  const { chain, queue, peers, submit, faucet, paused = () => false } = node;
  const limits = new Limits();
  // Across all visitors (1.2.4): the routes that make this node check signatures or hash a header on
  // its one thread. Per-visitor limits alone let about 85 addresses fill it. Past the budget: 503, try again in a moment.
  const budget = new Limits();
  // Charged only right before a signature check or a hash, after every free check (before, junk filled it).
  // Past the budget each visitor still has one such request every 10 s of its own, so a crowd can't lock everyone out.
  const busy = (name, most, request) => () => {
    if (budget.take(name, most, 1000)) return;
    if (budget.take(`${name} ${visitor(request, trustProxy)}`, 1, 10_000)) return;
    throw new Problem(503, 'The node is busy. Try again in a moment.');
  };
  const work = new Work({ chain, queue, paused });
  const stats = new Stats(chain);
  // Blocks this address mined on the best chain, and what they paid it (reward and fees).
  // A block's reward is paid when the block REWARD_WAIT - 1 above it comes, so the newest ones are still waiting.
  const minedBy = address => {
    const heights = stats.mined(address);
    const paid = height => chain.best[height].reward + chain.best[height].fees;
    const next = heights.find(height => height + REWARD_WAIT - 1 > chain.tip.height);
    const onBest = id => {
      const entry = chain.entries.get(id);
      return entry && chain.best[entry.height]?.id === id;
    };
    return {
      blocks: heights.length, // every block paying this address, from any node
      thisNode: node.miner ? [...node.miner.mined].filter(onBest).length : 0, // the ones this node mined since it started
      earned: String(heights.reduce((sum, height) => sum + paid(height), 0n)),
      spendable: String(chain.account(address).spendable),
      nextUnlock: next === undefined ? null : { block: next, at: next + REWARD_WAIT - 1, in: next + REWARD_WAIT - 1 - chain.tip.height, amount: String(paid(next)) },
    };
  };
  // A page in someone's browser can send a POST to a node on that computer without asking it first, as long as the
  // type is plain text or a form's (outside report, 14 Dec). Such a request must not reach a route, nor use up the
  // owner's own limit, so it is refused before either. Browsers say where a request comes from (Origin, Sec-Fetch-Site),
  // and a request from one must say it is JSON: a page can only send that after asking this node, which says yes only
  // to its own pages (`site`). Programs that aren't browsers send neither header, and may leave the type out as before.
  const fromBrowserNotJson = request => {
    const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
    return type !== 'application/json' && (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined);
  };
  const needsJson = request => {
    if (fromBrowserNotJson(request)) throw new Problem(415, 'Send JSON, with the header Content-Type: application/json.');
  };
  const slowDown = (name, request, most) => {
    if (!limits.take(`${name} ${visitor(request, trustProxy)}`, most, 60_000)) throw new TooMany('You asked too often. Wait a minute.');
  };
  // `kind` is "payment" or "keyChange". A key change has no amount, `to` is its own address, and `generation` is
  // the key generation it replaced. For a payment, `generation` is the key generation that signed it.
  const paymentView = ({ id, kind = 'payment', from, to, amount, fee, nonce, generation, height = null }) => ({
    id, kind, from, to, amount: String(amount), fee: String(fee), nonce: String(nonce),
    ...(generation !== undefined && { generation }),
    height, time: height === null ? null : chain.best[height].time, confirmations: height === null ? 0 : chain.tip.height - height + 1,
  });
  // Reads { name: "<hex>" } from a request body.
  const readHex = async (request, name, what) => {
    try {
      return fromHex(JSON.parse(await readBody(request))[name]);
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem(400, `Send JSON like { "${name}": "..." }, with the signed ${what} as lowercase hex.`);
    }
  };
  // How fast the chain grows here, in blocks a minute over the last 90 s or so, for "about N min left" while it syncs (1.2.2).
  // Sampled when the status is read; nothing is kept but the samples.
  const paces = [];
  const pace = () => {
    const now = Date.now(), height = node.chain.tip.height;
    if (!paces.length || now - paces.at(-1).at >= 5000) paces.push({ at: now, height });
    while (paces.length > 2 && now - paces[0].at > 90_000) paces.shift();
    const first = paces[0];
    return now - first.at >= 10_000 ? Math.round(((height - first.height) * 60_000) / (now - first.at)) : 0;
  };
  const blockView = entry => {
    const { height, id, time, miner, payments, size, difficulty, fees, reward } = entry;
    return {
      height, id, time, miner, payments: payments.length, size, difficulty: String(difficulty), reward: String(reward + fees), took: stats.took(entry),
      ...(node.miner?.mined.has(id) && { thisNode: true }), // mined by this node, not only paid to the same address
      ...(minerTagged(entry.header) && { tag: true }), // from 1.2.0: mined by a 1.2.0 miner (MINER_TAG in its nonce, block.js)
    };
  };
  const page = query => [number(query.get('page'), 1, 1e6) - 1, number(query.get('limit'), 20, 100)];
  const number = (value, fallback, max) => {
    if (value === null) return fallback;
    if (!/^\d+$/.test(value) || Number(value) < 1) throw new Problem(400, 'This needs a whole number above zero.');
    return Math.min(Number(value), max);
  };

  // On a node that counts nodes (peers.js spotCheck), the blocks of a check under way are held back from other nodes. From
  // 1.2.7h they are held back here too: the header and the signed payments of such a block were enough to rebuild it
  // byte for byte and pass the check with no chain (outside report, 27 Dec). Only for the few seconds a check lasts.
  const held = id => {
    if (peers.beingChecked?.(id, Date.now())) throw new Problem(503, 'This block is busy for a few seconds. Try again in a moment.');
  };
  const routes = {
    'GET status': () => ({
      network: chain.network.name,
      genesis: chain.best[0].id, // every node on the same network shows the same one
      height: chain.tip.height,
      tip: chain.tip.id,
      mostKeyChanges: chain.mostKeyChanges, // the most key changes one account made (1.2.4: for the alarm)
      difficulty: String(workOf(chain.nextTarget(chain.tip))),
      peers: peers.count,
      // From 1.2.2: the connected nodes by the version each one announced (its "about" message), for checks before a switch.
      // Counts only, never an address. "unknown": a node that announced none yet.
      peerVersions: [...peers.connections].filter(peer => peer.ready).reduce((all, peer) => {
        const version = peer.about?.version ?? 'unknown';
        return { ...all, [version]: (all[version] ?? 0) + 1 };
      }, {}),
      links: { mode: peers.links, protected: peers.protected, plain: peers.count - peers.protected }, // how many of those nodes are on a protected link (link.js)
      known: peers.book.size, // addresses of other nodes this node has heard of or reached (peers.js)
      nodeKey: peers.key?.id ?? null, // names this node on protected links: another node can be told to expect it (--peer address#key)
      sync: { work: String(chain.tip.work), best: String(peers.knownWork > chain.tip.work ? peers.knownWork : chain.tip.work), ...networkHeight(peers.newestKnown, Math.floor(Date.now() / 1000), chain.network.blockSeconds), pace: pace() }, // how far a sync has come; from 1.2.2 the network's height (estimated until `exact`) and blocks a minute here
      synced: chain.synced() && !peers.behind(), // false while this node still has blocks to fetch, however long that takes, or after a while with no other node
      catchingUp: peers.holding || !chain.synced(), // from 1.2.5: still loading the chain, its newest block is old, or a header it checked itself proves more blocks. Unlike `synced`, another node's word alone can't bring this about, only make it last up to 10 minutes after a start (CATCH_UP in peers.js)
      miningPaused: Boolean(paused()), // true on a public network while this node has no other node to talk to, or is still loading the chain
      loading: Boolean(chain.network.pauseAlone && chain.alone), // true while the chain isn't complete (node.js `paused`), also with no other node to load it from (1.2.7)
      waiting: queue.size,
      refusedTries: node.tries?.total ?? 0, // payments this node refused for their signatures, all addresses together (tries.js)
      relayed: { ...peers.relayed }, // blocks downloaded from peers and sent to peers since the start, for the node screen
      public: Boolean(peers.open), // whether nodes on other computers may connect
      veil: Boolean(peers.proxy), // Veil mode (through Tor): this node reaches other nodes only through a SOCKS5 proxy (--proxy)
      minFee: String(minFee(PAYMENT_SIZE, chain.network)), // the lowest fee for a payment that carries its keys, the biggest usual one
      feePerKB: String(feePerKBOf(chain.network)), // the lowest fee is this for each 1,000 bytes, rounded up
      // From 1.2.0: of the newest `last` blocks (360 at most), how many a 1.2.0 miner made (MINER_TAG in the nonce, block.js).
      tagged: (() => { const last = Math.min(360, chain.tip.height); let count = 0; for (let h = chain.tip.height - last + 1; h <= chain.tip.height; h++) if (minerTagged(chain.best[h].header)) count++; return { last, count }; })(),
      features: FEATURES,
      // This node's own miner, if it mines: for the live screen (watch.js). The miner starts after the API.
      mining: node.miner ? { address: node.miner.address, hashrate: node.miner.hashrate(), average: node.miner.average(), history: node.miner.history, threads: node.miner.workers.length, reward: String(rewardAt(chain.network, chain.tip.height + 1)), best: node.miner.best(), mode: node.miner.mode, ...minedBy(node.miner.address) } : null,
      uptime: Math.round((Date.now() - (node.started ?? Date.now())) / 1000), // seconds since this node started
    }),
    // For the testnet page, so it's all written for people.
    'GET network': () => ({
      name: chain.network.title,
      id: chain.network.name,
      prefix: '0x',
      blockTime: `About ${chain.network.blockSeconds} seconds`,
      // From a RandomX switch (rules.js `randomx`): which work, and from which block.
      mining: chain.network.randomx ? `Proof of work: scrypt until block ${(chain.network.randomx.from - 1).toLocaleString('en-GB')}, RandomX from block ${chain.network.randomx.from.toLocaleString('en-GB')}` : 'Proof of work, scrypt',
      reward: chain.network.reward.halving
        ? `${coins(chain.network.reward.first)} coins a block by the schedule, halving every ${chain.network.reward.halving.toLocaleString('en-GB')} blocks${chain.network.reward.tail ? `, then ${coins(chain.network.reward.tail)} a block forever` : ' until none is left'}`
        : `${coins(chain.network.reward.first)} ${chain.network.coin ?? 'testnet N'} a block`,
      ...(chain.network.reward.burn && { burn: `${chain.network.reward.burn}% of each block's scheduled reward is burned: it is paid to no address. The miner is paid the rest, ${coins(rewardAt(chain.network, 1))} coins a block at the start, and every fee` }),
      fees: `At least ${coins(feePerKBOf(chain.network))} N for each 1,000 bytes. All of it goes to the miner`,
      signatures: 'ML-DSA-65 and SLH-DSA-SHA2-128s',
      unit: '0.00000001 N',
      blockSize: `${maxBlockSizeOf(chain.network) / 1_000_000} MB`,
      settled: settledAt(chain.network), // confirmations after which an app may call a payment settled: the usual number, and for large amounts
      ...(reserveOf(chain.network) && { reserve: `${(reserveOf(chain.network) / COIN).toLocaleString('en-GB')} coins set aside at the first block, with no address and no keys. ${chain.network.bridge ? `Only the bridge rule issues from it, from block ${chain.network.bridge.from.toLocaleString('en-GB')}` : 'No rule pays out of it yet'}` }),
      features: FEATURES,
      version,
    }),
    // Every coin there is: what miners have been paid up to this block, and the reserve the network set aside at its
    // first block (rules.js). Only the bridge rule issues from the reserve (bridge.js); without one, `claimed` is 0 and
    // `left` is all of it.
    // `burned` is the part of the block rewards that was paid to nobody, so it is in none of the other numbers.
    'GET supply': () => {
      const paid = mined(chain.network, chain.tip.height);
      const reserve = reserveOf(chain.network);
      // Rewards and fees of the newest blocks can't be spent yet (REWARD_WAIT), so they don't circulate.
      const waiting = chain.best.slice(Math.max(1, chain.best.length - REWARD_WAIT + 1)).reduce((sum, entry) => sum + entry.reward + entry.fees, 0n);
      return {
        height: chain.tip.height,
        mined: String(paid), // every reward paid to a miner so far
        burned: String(burned(chain.network, chain.tip.height)), // the burned part of every block's reward so far (rules.js): never paid to anyone
        waiting: String(waiting),
        // What accounts can spend: the rewards old enough to spend, and what the bridge paid to holders (bridge.js).
        circulating: String(paid - waiting + (chain.network.bridge ? chain.bridge.claimed : 0n)),
        // With the bridge rule, `claimed` is what holders were paid, `pending` what waits its 30 blocks (bridge.js).
        reserve: chain.network.bridge ? reserveView(chain.bridge, chain.network) : { set: String(reserve), claimed: '0', left: String(reserve) },
        total: String(paid + reserve), // everything that exists now
        // The most that can ever exist: the whole reward schedule and the reserve. What is burned comes off it, so
        // the real last number is lower. A network whose rewards never end (the testnet) has no such number.
        ...(supplyLimit(chain.network) !== null && { limit: String(supplyLimit(chain.network)) }),
      };
    },
    // For the alarm (check.js). `reorgs`: the times this node left blocks of its own for a branch with more work.
    // `refused`: branches with more work it did not follow, because they would rewrite more blocks than `limit` or a
    // checkpoint block. Both since the node started, the newest last, 50 at most.
    // The bridge rule (bridge.js): its settings, where it stands, and the reserve. `releases`: every batch from lock
    // `from` on, each lock paid, pending or voided, and every pause and resume.
    'GET bridge': (key, query, request) => {
      if (!chain.network.bridge) throw new Problem(404, 'This network has no bridge.');
      if (key === undefined) return bridgeView(chain.bridge, chain.tip.height, chain.network);
      if (key !== 'releases') throw new Problem(404, "This address doesn't exist.");
      slowDown('releases', request, 60); // each read walks the bridge's log
      const from = query.get('from');
      if (from !== null && !/^\d{1,19}$/.test(from)) throw new Problem(400, '`from` is a lock number.');
      return releasesView(chain.bridgeLog, chain.bridge, { from: BigInt(from ?? 0), limit: number(query.get('limit'), 100, 1000) });
    },
    'GET reorgs': () => ({
      since: Math.round((node.started ?? Date.now()) / 1000), limit: chain.network.maxReorg ?? null, checkpoint: chain.checkpointHeight(),
      now: chain.now(), tipSince: chain.tipSince ?? null, // this node's clock, and when it got its newest block (null: not since it started)
      tip: { height: chain.tip.height, id: chain.tip.id, time: chain.tip.time, work: String(chain.tip.work) },
      reorgs: chain.reorgs, refused: [...chain.refused.values()],
    }),
    'GET blocks': (key, query) => {
      if (key === undefined) {
        const before = number(query.get('before'), Infinity, chain.best.length);
        const limit = number(query.get('limit'), 20, 100);
        const end = Math.min(before, chain.best.length);
        return chain.best.slice(Math.max(1, end - limit), end).reverse().map(blockView);
      }
      const entry = /^\d{1,10}$/.test(key) ? chain.best[Number(key)] : chain.entries.get(key);
      if (!entry?.height || !chain.isBest(entry)) throw new Problem(404, 'There is no block like this.');
      held(entry.id);
      return { ...blockView(entry), ...stats.header(entry), work: String(entry.work), payments: entry.payments.map(paymentView) }; // `work`: all the chain's work up to this block (checkpoint.js)
    },
    'GET stats': () => ({ height: chain.tip.height, time: chain.tip.time, waiting: queue.size, ...stats.summary() }),
    // The span after the path (/api/charts/week) or, from 1.2.3, as ?span=week (before, it was ignored).
    'GET charts': (key, query) => {
      const span = key ?? query.get('span') ?? 'day';
      if (!['day', 'week', 'all'].includes(span)) throw new Problem(400, 'Choose day, week or all.');
      return stats.charts(span);
    },
    'GET search': (key, query, request) => {
      slowDown('search', request, 120);
      return stats.search((query.get('q') ?? '').trim().toLowerCase());
    },
    'GET signed': (id, query, request) => {
      slowDown('signed', request, 60);
      const payment = chain.payment(id) ?? queue.payments.get(id); // bridge items wait apart: /api/bridge
      if (!payment) throw new Problem(404, 'There is no payment like this.');
      if (payment.height !== undefined && payment.height !== null && chain.best[payment.height]) held(chain.best[payment.height].id);
      const hex = stats.signed(payment);
      if (hex.startsWith('01') || hex.startsWith('04')) return { payment: hex }; // these carry their own keys
      // The short forms leave the keys out, so this gives the keys that signed it.
      const { keys } = chain.account(payment.from);
      const signer = payment.generation === undefined ? keys.at(-1) : keys[payment.generation];
      return { payment: hex, keys: signer && { lattice: toHex(signer.lattice), hash: toHex(signer.hash) } };
    },
    'GET payments': (id, query) => {
      if (id === undefined) {
        const [at, limit] = page(query);
        const { total, payments } = stats.payments(at * limit, limit);
        const waiting = at ? [] : [...queue.payments.values()].slice(-limit).reverse();
        return { total, waiting: waiting.map(paymentView), payments: payments.map(paymentView) };
      }
      const payment = chain.payment(id) ?? queue.payments.get(id); // bridge items wait apart: /api/bridge
      if (!payment) throw new Problem(404, 'There is no payment like this.');
      return paymentView(payment);
    },
    'GET accounts': (address, query) => {
      if (address === undefined) {
        const [at, limit] = page(query);
        return stats.accounts(at * limit, limit);
      }
      decodeAddress(address);
      const { balance, spendable, nonce, keysStored, generation } = chain.account(address);
      const mined = stats.mined(address);
      const history = chain.history.get(address) ?? [];
      const payments = [...history.slice(-MAX_LISTED), ...(queue.lines.get(address) ?? [])];
      // The newest payment or key change this address sent that is in a block: a wallet checks the next counter against
      // it, and it can be older than the newest MAX_LISTED in `payments`.
      const lastSent = history.findLast(payment => payment.from === address);
      return {
        address, balance: String(balance), spendable: String(spendable), nonce: String(nonce),
        nextNonce: String(queue.nextNonce(address)), // counts payments that are still waiting
        keysStored, // true once the chain keeps this account's keys: sign the short form
        generation, // key changes made so far: 0 is the first keys
        keyChangeWaiting: (queue.lines.get(address) ?? []).some(payment => payment.kind === 'keyChange'),
        refusedTries: node.tries?.count(address) ?? 0, // payments from this address that this node refused for their signatures
        payments: payments.reverse().map(paymentView),
        lastSent: lastSent ? paymentView(lastSent) : null,
        count: history.length,
        sent: String(chain.sent.get(address) ?? 0n), // the amounts of every payment this address sent that is in a block, added up. Fees not counted
        mined: { count: mined.length, blocks: mined.slice(-MAX_LISTED).reverse().map(height => blockView(chain.best[height])) },
        balances: stats.balances(address),
      };
    },
    // Blocks found by each address between two times, for a leaderboard: `from` counts, `to` doesn't.
    'GET miners': (key, query, request) => {
      slowDown('miners', request, 60);
      const [from, to] = ['from', 'to'].map(name => (/^\d{1,10}$/.test(query.get(name) ?? '') ? Number(query.get(name)) : NaN));
      if (!(to > from) || to - from > MAX_RANGE) throw new Problem(400, 'Give from and to as times in seconds since 1970, with to after from and at most 35 days apart.');
      const { miners, ...totals } = stats.minersBetween(from, to);
      return { ...totals, miners: miners.slice(0, number(query.get('limit'), 200, 1000)) };
    },
    // The node count: reward addresses that nodes announced, and how long each has had a node up. Only on a node
    // started with --count-nodes. It never shows where a node is.
    'GET nodes': (key, query, request) => {
      if (!node.nodes) throw new Problem(404, "This node doesn't count nodes.");
      slowDown('nodes', request, 60);
      return node.nodes.view(number(query.get('limit'), 200, 1000));
    },
    'POST payments': async (key, query, request) => {
      needsJson(request);
      slowDown('pay', request, MAX_SENT);
      const bytes = await readHex(request, 'payment', 'payment');
      return { id: submit(bytes, undefined, { beforeCheck: busy('signatures', SIGNATURES_A_SECOND, request) }).id };
    },
    // A release batch or a pause or resume, signed by the bridge's signers (bridge.js). Anyone may send one.
    'POST bridge': async (key, query, request) => {
      needsJson(request); // as the other POST routes: a page's plain text or form is refused before the limit
      slowDown('pay', request, MAX_SENT);
      const bytes = await readHex(request, 'item', 'bridge item');
      if (bytes[0] !== 5 && bytes[0] !== 6) throw new Problem(400, 'This is not a bridge item. Send payments to /api/payments.');
      return { id: submit(bytes, undefined, { beforeCheck: busy('signatures', SIGNATURES_A_SECOND, request) }).id };
    },
    // A key change: new keys for the same address, signed by both current keys.
    'POST keys': async (key, query, request) => {
      needsJson(request);
      slowDown('pay', request, MAX_SENT);
      const bytes = await readHex(request, 'change', 'key change');
      if (bytes[0] !== 3 && bytes[0] !== 4) throw new Problem(400, 'This is not a key change. Send payments to /api/payments.');
      const { id, generation } = submit(bytes, undefined, { beforeCheck: busy('signatures', SIGNATURES_A_SECOND, request) });
      return { id, generation: generation + 1 };
    },
    'GET work': (key, query, request) => {
      slowDown('ask', request, MAX_WORK);
      const { header, target, key: seed } = work.give(query.get('miner'));
      // `algorithm`: 'scrypt', or from the RandomX switch 'randomx' with the `key` to hash with (randomx.js).
      return { header: toHex(header), target: toHex(fromNumber(target, 32)), algorithm: seed ? 'randomx' : 'scrypt', ...(seed && { key: toHex(seed) }) };
    },
    'POST work': async (key, query, request) => {
      needsJson(request);
      slowDown('send', request, MAX_WORK_SENT);
      let header;
      try {
        header = fromHex(JSON.parse(await readBody(request)).header, HEADER_SIZE);
      } catch (error) {
        if (error instanceof Problem) throw error;
        throw new Problem(400, 'Send JSON like { "header": "..." }, with the mined header as lowercase hex.');
      }
      const { height, id } = work.take(header, { beforeHash: busy('work', WORK_A_SECOND, request) });
      return { height, id };
    },
    'POST faucet': async (key, query, request) => {
      if (!faucet) throw new Problem(404, 'This node has no faucet.');
      // Browsers ask us before another website may send this type, so it can't use up a visitor's turn. The faucet
      // always wanted it, from programs too: checked before the turn is counted.
      if (!request.headers['content-type']?.startsWith('application/json')) throw new Problem(400, 'Send JSON like { "address": "0x..." }.');
      slowDown('faucet', request, 20); // far more than a person needs, and a script can't keep the faucet's signing busy
      const body = await readBody(request);
      let address;
      try {
        ({ address } = JSON.parse(body));
      } catch {
        throw new Problem(400, 'Send JSON like { "address": "0x..." }.');
      }
      const { id, amount } = await faucet.give(address, visitor(request, trustProxy));
      return { id, amount: String(amount) };
    },
  };

  const server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
    let code = 200;
    let answer;
    try {
      // From 1.2.3: a website whose name is made to point at 127.0.0.1 (DNS rebinding) is the same origin as
      // this API to the browser, and could read it. Such a request still names that website in its Host, so only this
      // computer's names (and the --site's) are answered. Behind a web server (--trust-proxy) the API is public anyway.
      if (!trustProxy && !hostAllowed(request.headers.host, site)) throw new Problem(421, "This node's API answers only to localhost, 127.0.0.1 or [::1]. Behind a web server, start the node with --trust-proxy.");
      if (!URL.canParse(request.url, `http://${HOST}`)) throw new Problem(400, "This isn't an address."); // `GET //`: it answered 500 (1.2.7)
      const { pathname, searchParams } = new URL(request.url, `http://${HOST}`);
      const [, api, name, key, ...rest] = pathname.split('/');
      const asked = `${request.method === 'HEAD' ? 'GET' : request.method} ${name}`; // HEAD: as GET, and Node.js sends no body (1.2.5)
      const route = Object.hasOwn(routes, asked) && routes[asked];
      if (request.method === 'OPTIONS') answer = {};
      else if (api !== 'api' || !route || rest.length || (key && !WITH_KEY.has(asked))) throw new Problem(404, "This address doesn't exist.");
      else answer = await route(key, searchParams, request);
    } catch (error) {
      code = error instanceof Problem ? error.code : error instanceof TooMany ? 429 : error instanceof Refused ? 400 : 500;
      // `held` (from 1.2.5): not in the queue yet, but this node keeps the payment and puts it in when its turn comes.
      answer = { error: code === 500 ? 'Something went wrong in the node.' : error.message, ...(error.held && { held: true }) };
    }
    const { origin } = request.headers;
    if (LOCAL_PAGE.test(origin) || (site && origin === site)) {
      response.setHeader('access-control-allow-origin', origin);
      response.setHeader('access-control-allow-headers', 'content-type');
    }
    response.writeHead(code, { 'content-type': 'application/json', vary: 'origin' }).end(JSON.stringify(answer));
    if (code === 413) response.on('finish', () => request.destroy());
  });
  server.maxConnections = 100;
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, HOST, resolve));
  return () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

// A Host header that names this computer, or the website given with --site. None at all (old programs) is this computer.
export function hostAllowed(host, site) {
  if (host === undefined) return true;
  const name = String(host).toLowerCase().replace(/:\d{1,5}$/, '');
  if (name === 'localhost' || name.endsWith('.localhost') || name === '127.0.0.1' || name === '[::1]') return true;
  try { return Boolean(site) && new URL(site).hostname.toLowerCase() === name; } catch { return false; }
}

async function readBody(request) {
  const parts = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > MAX_BODY) throw new Problem(413, 'This is too big to be a payment.');
    parts.push(part);
  }
  return Buffer.concat(parts).toString();
}
