// A small web API for the block explorer and the wallet app. It never takes a secret key.
// Amounts are strings, in the smallest unit. Times are seconds since 1970.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { decodeAddress } from './address.js';
import { HEADER_SIZE } from './block.js';
import { fromHex, fromNumber, toHex } from './bytes.js';
import { Limits, visitor } from './limits.js';
import { HOST } from './peers.js';
import { MIN_FEE } from './queue.js';
import { Refused, TooMany } from './refused.js';
import { workOf } from './difficulty.js';
import { COIN, FEE_PER_KB, MAX_BLOCK_SIZE, REWARD_WAIT } from './rules.js';
import { Stats } from './stats.js';
import { MAX_WORK, MAX_WORK_SENT, Work } from './work.js';

const MAX_BODY = 64 * 1024; // the biggest payment takes about 30 KB as text
// What this node can do, so wallets can switch features on by themselves.
export const FEATURES = { keyChange: true, keysOnce: true };
const MAX_LISTED = 50; // newest payments shown for an account
const MAX_SENT = 60; // payments and key changes one visitor may send in a minute
const MAX_RANGE = 35 * 24 * 60 * 60; // seconds one leaderboard may cover
const LOCAL_PAGE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));

const coins = units => `${units / COIN}.${String(units % COIN).padStart(8, '0')}`.replace(/\.?0+$/, '');

class Problem extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export async function startApi(node, port, site) {
  const { chain, queue, peers, submit, faucet, paused = () => false } = node;
  const limits = new Limits();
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
  const slowDown = (name, request, most) => {
    if (!limits.take(`${name} ${visitor(request)}`, most, 60_000)) throw new TooMany('You asked too often. Wait a minute.');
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
  const blockView = entry => {
    const { height, id, time, miner, count, size, difficulty, fees, reward } = entry;
    return {
      height, id, time, miner, payments: count, size, difficulty: String(difficulty), reward: String(reward + fees), took: stats.took(entry),
      ...(node.miner?.mined.has(id) && { thisNode: true }), // mined by this node, not only paid to the same address
    };
  };
  const page = query => [number(query.get('page'), 1, 1e6) - 1, number(query.get('limit'), 20, 100)];
  const number = (value, fallback, max) => {
    if (value === null) return fallback;
    if (!/^\d{1,10}$/.test(value) || Number(value) < 1) throw new Problem(400, 'This needs a whole number above zero.');
    return Math.min(Number(value), max);
  };

  const routes = {
    'GET status': () => ({
      network: chain.network.name,
      genesis: chain.best[0].id, // every node on the same network shows the same one
      height: chain.tip.height,
      tip: chain.tip.id,
      difficulty: String(workOf(chain.nextTarget(chain.tip))),
      peers: peers.count,
      sync: { work: String(chain.tip.work), best: String(peers.knownWork > chain.tip.work ? peers.knownWork : chain.tip.work) }, // how far a sync has come
      synced: chain.synced() && !peers.behind(), // false while this node still has blocks to fetch, however long that takes, or after a while with no other node
      miningPaused: paused(), // true on a public network while this node has no other node to talk to
      waiting: queue.size,
      relayed: { ...peers.relayed }, // blocks downloaded from peers and sent to peers since the start, for the node screen
      public: Boolean(peers.open), // whether nodes on other computers may connect
      minFee: String(MIN_FEE), // the lowest fee for a payment that carries its keys, the biggest usual one
      feePerKB: String(FEE_PER_KB), // the lowest fee is this for each 1,000 bytes, rounded up
      features: FEATURES,
      // This node's own miner, if it mines: for the live screen (watch.js). The miner starts after the API.
      mining: node.miner ? { address: node.miner.address, hashrate: node.miner.hashrate(), average: node.miner.average(), history: node.miner.history, threads: node.miner.workers.length, ...minedBy(node.miner.address) } : null,
      uptime: Math.round((Date.now() - (node.started ?? Date.now())) / 1000), // seconds since this node started
    }),
    // For the testnet page, so it's all written for people.
    'GET network': () => ({
      name: chain.network.title,
      id: chain.network.name,
      prefix: '0x',
      blockTime: `About ${chain.network.blockSeconds} seconds`,
      mining: 'Proof of work, scrypt',
      reward: chain.network.reward.halving
        ? `${coins(chain.network.reward.first)} coins a block, halving every ${chain.network.reward.halving.toLocaleString('en-GB')} blocks, then ${coins(chain.network.reward.tail)} a block forever`
        : `${coins(chain.network.reward.first)} testnet N a block`,
      fees: `At least ${coins(FEE_PER_KB)} N for each 1,000 bytes. All of it goes to the miner`,
      signatures: 'ML-DSA-65 and SLH-DSA-SHA2-128s',
      unit: '0.00000001 N',
      blockSize: `${MAX_BLOCK_SIZE / 1_000_000} MB`,
      features: FEATURES,
      version,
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
      return { ...blockView(entry), ...stats.header(entry), payments: entry.payments.map(paymentView) };
    },
    'GET stats': () => ({ height: chain.tip.height, time: chain.tip.time, waiting: queue.size, ...stats.summary() }),
    'GET charts': (span = 'day') => {
      if (!['day', 'week', 'all'].includes(span)) throw new Problem(404, 'Choose day, week or all.');
      return stats.charts(span);
    },
    'GET search': (key, query, request) => {
      slowDown('search', request, 120);
      return stats.search((query.get('q') ?? '').trim().toLowerCase());
    },
    'GET signed': (id, query, request) => {
      slowDown('signed', request, 60);
      const payment = chain.payment(id) ?? queue.get(id);
      if (!payment) throw new Problem(404, 'There is no payment like this.');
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
      const payment = chain.payment(id) ?? queue.get(id);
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
      const payments = [...(chain.history.get(address) ?? []).slice(-MAX_LISTED), ...(queue.lines.get(address) ?? [])];
      return {
        address, balance: String(balance), spendable: String(spendable), nonce: String(nonce),
        nextNonce: String(queue.nextNonce(address)), // counts payments that are still waiting
        keysStored, // true once the chain keeps this account's keys: sign the short form
        generation, // key changes made so far: 0 is the first keys
        keyChangeWaiting: (queue.lines.get(address) ?? []).some(payment => payment.kind === 'keyChange'),
        payments: payments.reverse().map(paymentView),
        count: chain.history.get(address)?.length ?? 0,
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
      slowDown('pay', request, MAX_SENT);
      return { id: submit(await readHex(request, 'payment', 'payment')).id };
    },
    // A key change: new keys for the same address, signed by both current keys.
    'POST keys': async (key, query, request) => {
      slowDown('pay', request, MAX_SENT);
      const bytes = await readHex(request, 'change', 'key change');
      if (bytes[0] !== 3 && bytes[0] !== 4) throw new Problem(400, 'This is not a key change. Send payments to /api/payments.');
      const { id, generation } = submit(bytes);
      return { id, generation: generation + 1 };
    },
    'GET work': (key, query, request) => {
      slowDown('ask', request, MAX_WORK);
      const { header, target } = work.give(query.get('miner'));
      return { header: toHex(header), target: toHex(fromNumber(target, 32)) };
    },
    'POST work': async (key, query, request) => {
      slowDown('send', request, MAX_WORK_SENT);
      let header;
      try {
        header = fromHex(JSON.parse(await readBody(request)).header, HEADER_SIZE);
      } catch (error) {
        if (error instanceof Problem) throw error;
        throw new Problem(400, 'Send JSON like { "header": "..." }, with the mined header as lowercase hex.');
      }
      const { height, id } = work.take(header);
      return { height, id };
    },
    'POST faucet': async (key, query, request) => {
      if (!faucet) throw new Problem(404, 'This node has no faucet.');
      slowDown('faucet', request, 20); // far more than a person needs, and a script can't keep the faucet's signing busy
      const body = await readBody(request);
      let address;
      try {
        // Browsers ask us before another website may send this type, so it can't use up a visitor's turn.
        if (!request.headers['content-type']?.startsWith('application/json')) throw new TypeError();
        ({ address } = JSON.parse(body));
      } catch {
        throw new Problem(400, 'Send JSON like { "address": "0x..." }.');
      }
      const { id, amount } = await faucet.give(address, visitor(request));
      return { id, amount: String(amount) };
    },
  };

  const server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
    let code = 200;
    let answer;
    try {
      const { pathname, searchParams } = new URL(request.url, `http://${HOST}`);
      const [, api, name, key, ...rest] = pathname.split('/');
      const route = Object.hasOwn(routes, `${request.method} ${name}`) && routes[`${request.method} ${name}`];
      if (request.method === 'OPTIONS') answer = {};
      else if (api !== 'api' || !route || rest.length) throw new Problem(404, "This address doesn't exist.");
      else answer = await route(key, searchParams, request);
    } catch (error) {
      code = error instanceof Problem ? error.code : error instanceof TooMany ? 429 : error instanceof Refused ? 400 : 500;
      answer = { error: code === 500 ? 'Something went wrong in the node.' : error.message };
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
