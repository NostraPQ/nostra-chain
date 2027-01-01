// Numbers for the explorer's charts and lists. They're worked out once for each new block, then kept.
import { decodeHeader } from './block.js';
import { toHex, toNumber } from './bytes.js';
import { mined, REWARD_WAIT } from './rules.js';

const DAY = 24 * 60 * 60;
const SPANS = { day: DAY, week: 7 * DAY, all: Infinity };
const POINTS = 48; // in a chart
const RECENT = 90; // blocks behind "right now" numbers, the same ones that set the difficulty
const DOTS = 1440;

export class Stats {
  constructor(chain) {
    this.chain = chain;
    this.kept = new Map();
  }

  // The answer stays the same until the chain changes.
  once(name, make) {
    if (this.tip !== this.chain.tip) {
      this.tip = this.chain.tip;
      this.kept.clear();
    }
    if (!this.kept.has(name)) this.kept.set(name, make());
    return this.kept.get(name);
  }

  // Seconds since the block before. The first block has nothing to compare with.
  took({ height, time }) { return height > 1 ? Math.max(1, time - this.chain.best[height - 1].time) : null; }

  since(seconds) {
    const { best } = this.chain;
    let from = best.length;
    while (from > 1 && this.chain.tip.time - best[from - 1].time < seconds) from--;
    return best.slice(from);
  }

  summary() {
    return this.once('summary', () => {
      const { best, tip } = this.chain;
      const recent = best.slice(Math.max(2, best.length - RECENT));
      const seconds = recent.length ? Math.max(1, tip.time - best[recent[0].height - 1].time) : 0;
      const day = this.since(DAY);
      const miners = new Map();
      for (const { miner, fees, reward, time } of day) {
        const found = miners.get(miner) ?? { address: miner, blocks: 0, earned: 0n };
        found.blocks++;
        found.earned += reward + fees;
        found.last = time;
        miners.set(miner, found);
      }
      const ranked = [...miners.values()].sort((a, b) => b.blocks - a.blocks);
      let half = 0;
      for (let blocks = 0; blocks * 2 < day.length; half++) blocks += ranked[half].blocks;
      return {
        power: seconds ? recent.reduce((sum, { difficulty }) => sum + Number(difficulty), 0) / seconds : 0,
        blockTime: recent.length ? seconds / recent.length : null,
        day: { blocks: day.length, payments: day.reduce((sum, { payments }) => sum + payments.length, 0), miners: miners.size, fees: String(day.reduce((sum, { fees }) => sum + fees, 0n)) },
        accounts: this.accounts(0, 1).holders,
        size: recent.length ? Math.round(recent.reduce((sum, { size }) => sum + size, 0) / recent.length) : 0, // an average block, in bytes
        bytes: best.slice(1).reduce((sum, { size }) => sum + size, 0), // every block together
        started: best[1]?.time ?? null,
        mined: String(mined(this.chain.network, tip.height)),
        payments: this.chain.payments.size,
        half,
        miners: ranked.slice(0, 50).map(miner => ({ ...miner, earned: String(miner.earned) })),
        dots: { from: Math.max(1, best.length - DOTS), payments: best.slice(Math.max(1, best.length - DOTS)).map(({ payments }) => payments.length) }, // payments only: a block's `count` has its bridge items too (1.2.7)
      };
    });
  }

  charts(span) {
    return this.once(`charts ${span}`, () => {
      const { best, tip } = this.chain;
      const all = this.since(SPANS[span]), blocks = all.filter(({ height }) => height > 1);
      if (!blocks.length) return { points: [], waits: [] };
      const start = best[blocks[0].height - 1].time;
      const size = Math.max(1, (tip.time - start) / POINTS);
      const groups = Array.from({ length: POINTS }, () => ({ work: 0, waits: 0, blocks: 0, payments: 0, fees: 0n, difficulty: 0, bytes: 0, height: 0, miners: new Set() }));
      const waits = Array(10).fill(0); // in halves of the planned block time
      for (const block of all) {
        const group = groups[Math.min(POINTS - 1, Math.max(0, Math.ceil((block.time - start) / size) - 1))];
        group.blocks++;
        group.payments += block.payments.length;
        group.fees += block.fees;
        group.difficulty = Number(block.difficulty);
        group.bytes += block.size;
        group.height = block.height;
        group.miners.add(block.miner);
        if (block.height === 1) continue; // nothing came before the first block, so it has no wait, and no time its work was done in (1.2.7: it was left out whole)
        group.work += Number(block.difficulty);
        group.waits++;
        waits[Math.min(9, Math.floor((this.took(block) * 2) / this.chain.network.blockSeconds))]++;
      }
      let difficulty = Number(blocks[0].difficulty);
      let height = blocks[0].height - 1;
      const points = groups.map((group, index) => {
        difficulty = group.difficulty || difficulty;
        height = group.height || height;
        return {
          time: Math.round(start + size * (index + 1)), power: group.work / size, difficulty,
          blockTime: size / Math.max(1, group.waits), payments: group.payments, fees: String(group.fees),
          blocks: group.blocks, size: group.blocks ? Math.round(group.bytes / group.blocks) : 0, miners: group.miners.size, mined: String(mined(this.chain.network, height)),
        };
      });
      return { points, waits };
    });
  }

  // Blocks found by each address between two times, for a leaderboard: `from` counts, `to` doesn't. It goes by the
  // time written in each block of the best chain, like `miners` in the summary. Most blocks first. With the same
  // number of blocks, the address whose last block is lower in the chain comes first: it reached that number first.
  // `first` and `last` are the times of an address's first and last block in the range.
  minersBetween(from, to) {
    const count = () => {
      const found = new Map();
      let blocks = 0;
      for (const { height, miner, fees, reward, time } of this.chain.best) {
        if (!height || time < from || time >= to) continue;
        blocks++;
        const one = found.get(miner) ?? { address: miner, blocks: 0, earned: 0n, first: time };
        one.blocks++;
        one.earned += reward + fees;
        one.last = time;
        one.height = height;
        found.set(miner, one);
      }
      const ranked = [...found.values()].sort((a, b) => b.blocks - a.blocks || a.height - b.height);
      return { from, to, blocks, total: ranked.length, miners: ranked.map(({ address, blocks, earned, first, last }) => ({ address, blocks, earned: String(earned), first, last })) };
    };
    // Kept until the next block like the other answers, but only so many ranges, so the memory can't be filled.
    if (this.tip === this.chain.tip && this.kept.size >= 100) return count();
    return this.once(`miners ${from} ${to}`, count);
  }
  payments(skip, limit) {
    const all = this.once('payments', () => [...this.chain.payments.values()].reverse());
    return { total: all.length, payments: all.slice(skip, skip + limit) };
  }

  mined(address) {
    const all = this.once('mined', () => {
      const found = new Map();
      for (const { height, miner } of this.chain.best) {
        if (!miner) continue;
        if (!found.has(miner)) found.set(miner, []);
        found.get(miner).push(height);
      }
      return found;
    });
    return all.get(address) ?? [];
  }

  // Every address the chain has an account for, biggest balance first. Rewards that can't be spent yet count too. `holders`: how many of
  // them hold something (1.2.7). The list and `total` keep those that spent all they had: who checks a node compares every account.
  accounts(skip, limit) {
    const all = this.once('accounts', () => {
      const balances = new Map([...this.chain.accounts].map(([address, { balance }]) => [address, balance]));
      for (const { miner, fees, reward } of this.chain.best.slice(Math.max(1, this.chain.best.length - REWARD_WAIT + 1))) {
        balances.set(miner, (balances.get(miner) ?? 0n) + reward + fees);
      }
      return [...balances].sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0));
    });
    return {
      total: all.length,
      holders: all.filter(([, balance]) => balance > 0n).length,
      accounts: all.slice(skip, skip + limit).map(([address, balance]) => ({
        address, balance: String(balance), payments: this.chain.history.get(address)?.length ?? 0, mined: this.mined(address).length,
      })),
    };
  }

  // How one account's balance changed over time.
  balances(address) {
    const { best, history, tip } = this.chain;
    const changes = this.mined(address).map(height => [height, best[height].reward + best[height].fees]);
    for (const { from, to, amount, fee, height } of history.get(address) ?? []) {
      changes.push([height, (to === address ? amount : 0n) - (from === address ? amount + fee : 0n)]);
    }
    for (const { height, amount } of this.chain.bridgeCredits?.get(address) ?? []) changes.push([height, amount]); // bridge payouts (1.2.4)
    if (!changes.length) return [];
    changes.sort((a, b) => a[0] - b[0]);
    const first = changes[0][0];
    const points = Math.min(60, tip.height - first + 1);
    let balance = 0n;
    let next = 0;
    return Array.from({ length: points }, (_, index) => {
      const height = points > 1 ? first + Math.round(((tip.height - first) * index) / (points - 1)) : tip.height;
      for (; next < changes.length && changes[next][0] <= height; next++) balance += changes[next][1];
      return { time: best[height].time, balance: String(balance) };
    });
  }

  // What's written in a block's header, besides what the lists already show.
  header({ header }) {
    const { previous, payments } = decodeHeader(header);
    return { previous, paymentsHash: payments, number: String(toNumber(header.subarray(109))) };
  }

  // The payment exactly as it was signed, so anyone can check both signatures.
  signed(payment) {
    const bytes = payment.bytes ?? this.chain.readPayments(this.chain.best[payment.height]).find(({ id }) => id === payment.id).bytes;
    return toHex(bytes);
  }

  search(words) {
    const found = [];
    const { best, payments, accounts } = this.chain;
    if (/^\d{1,10}$/.test(words) && best[Number(words)]?.miner) found.push({ type: 'block', height: Number(words) });
    const hex = words.startsWith('0x') ? words.slice(2) : words; // the apps show ids with 0x in front, like addresses
    const collect = (list, start, most, view) => {
      let count = 0;
      for (const key of list) {
        if (!key.startsWith(start)) continue;
        found.push(view(key));
        if (++count === most) return;
      }
    };
    if (/^0x[0-9a-f]{2,64}$/.test(words)) {
      collect(new Set([...accounts.keys(), ...best.slice(Math.max(1, best.length - REWARD_WAIT)).map(({ miner }) => miner)]), words, 5, address => ({ type: 'account', address }));
    }
    if (/^[0-9a-f]{4,64}$/.test(hex)) {
      collect(payments.keys(), hex, 4, id => ({ type: 'payment', id }));
      for (const { id, height, miner } of best) if (miner && id.startsWith(hex) && found.length < 6) found.push({ type: 'block', height });
    }
    return found;
  }
}
