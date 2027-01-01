// A miner's odds of finding a block, the same in every Nostra miner. Not part of any rule: only for people watching.
//
//   speed       tries a second (one scrypt of a block header each), averaged over the last minutes
//   difficulty  the tries one block needs on average: `difficulty` in GET /api/status, which is 2^256 ÷ (target + 1)
//   reward      what a block pays its miner, in units (rules.js `rewardAt`); fees come on top
//
// Blocks come at random, so these are averages: some days bring none, some bring two.

const DAY = 86_400;

export function oddsOf({ speed, difficulty, reward }) {
  speed = Number(speed);
  difficulty = Number(difficulty);
  if (!(speed > 0) || !(difficulty > 0)) return null;
  const perDay = (speed * DAY) / difficulty; // blocks a day on average
  return {
    perDay,
    wait: difficulty / speed, // seconds between blocks on average
    chance: 1 - Math.exp(-perDay), // of at least one block in the next 24 hours
    coins: (perDay * Number(reward)) / 1e8, // N a day on average
    share: speed / (difficulty / 60), // of the network, if blocks come every 60 seconds
  };
}

const sig3 = value => value.toLocaleString('en-US', { maximumSignificantDigits: 3 });
const oneDecimal = value => value.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

// The words for those numbers: an average wait, the chance in the next 24 hours, and coins a day.
export function oddsWords(odds) {
  if (!odds) return null;
  const { wait, chance, coins } = odds;
  const days = oneDecimal(wait / DAY);
  const hours = oneDecimal(wait / 3600);
  const minutes = Math.round(wait / 60);
  const seconds = Math.max(1, Math.round(wait));
  // The unit is chosen by the rounded number, so it never says "60 minutes" or "24.0 hours" (1.2.7: under a minute it always said 1 minute).
  return {
    wait: Math.round(wait / 360) >= 240 ? `${days} day${days === '1.0' ? '' : 's'}`
      : minutes >= 60 ? `${hours} hour${hours === '1.0' ? '' : 's'}`
        : seconds >= 60 ? `${minutes} minute${minutes === 1 ? '' : 's'}`
          : `${seconds} second${seconds === 1 ? '' : 's'}`,
    chance: chance > 0.99 ? 'over 99%' : chance < 0.01 ? 'under 1%' : `${Math.round(chance * 100)}%`,
    coins: sig3(coins),
  };
}

// How close one try came: its share of a block, in percent to 3 significant figures. 100 or more is a block.
// A try is a near-miss from 0.1% (a hash at most 1,000 times the target).
export const NEAR = 1000n;
export function tryWorth(target, hash) {
  hash = BigInt(hash);
  if (hash <= 0n) return Infinity;
  const percent = Number((BigInt(target) * 10n ** 14n) / hash) / 1e12;
  const rounded = Number(percent.toPrecision(3));
  return hash > BigInt(target) && rounded >= 100 ? 99.9 : rounded; // rounding never makes a block of a try that isn't one (1.2.7)
}

// A try's worth in words: "14.6%" of a block, "0.00103%", or "a block" from 100% on. Never an exponent.
export const worthWords = percent => (percent >= 100 ? 'a block' : `${sig3(percent)}%`);
