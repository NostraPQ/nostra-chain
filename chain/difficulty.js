// LWMA, a well-known method for small blockchains: it looks at how fast the last blocks came (90 on the testnet), and newer
// blocks count more. Whole numbers only. It recovers quickly when miners come, go, or all stop for a day.
// A block counts as mined when its scrypt result is at or below the target, so a lower target is harder.
import { DIFFICULTY_BLOCKS, LONGEST_WAIT, MEDIAN_BLOCKS } from './rules.js';

const MAX_JUMP = 10n; // how much harder it can get compared with the last blocks
// Emergency easing, for when most miners leave at once: a block that comes 20 block times or more after its parent
// needs half the work, and half again for every 10 block times more. It starts at 20, not 10, because a block's time
// may be up to 600 seconds (10 block times on the testnet) ahead of the clock, so nobody can claim it without a real
// wait of at least 10 block times with no block.
export const EASE_AFTER = 20n;
export const EASE_EVERY = 10n;
const MAX_EASE = 64n;

// The times of the last 11 blocks, `parent` first.
function lastTimes(parent) {
  const times = [];
  for (let entry = parent; entry && times.length < MEDIAN_BLOCKS; entry = entry.parent) times.push(entry.time);
  return times;
}

// The earliest time the block after `parent` may carry: one second after the middle of the last 11 blocks. On a
// network with `maxBehind`, also not more than that many seconds before the newest of them. So a miner with most of
// the power can't walk the chain's clock far behind the real time by dating every block as early as allowed.
export function earliestTime({ maxBehind }, parent) {
  const times = lastTimes(parent);
  const newest = Math.max(...times);
  const middle = times.sort((a, b) => a - b)[Math.floor(times.length / 2)] + 1;
  return maxBehind == null ? middle : Math.max(middle, newest - maxBehind);
}

// How many times the work is halved for a block with this time on top of `parent`.
// `easeFromNewest`: the wait is counted from the newest of the last 11 blocks, not from the parent alone. Otherwise a
// miner could date one block early and the next one late, and get the easing with no real wait in between.
export function easing({ blockSeconds, easeFromNewest }, parent, time) {
  if (time === undefined || parent.height === 0) return 0n;
  const gap = BigInt(time - (easeFromNewest ? Math.max(...lastTimes(parent)) : parent.time));
  const onTime = BigInt(blockSeconds);
  if (gap < EASE_AFTER * onTime) return 0n;
  const halvings = 1n + (gap - EASE_AFTER * onTime) / (EASE_EVERY * onTime);
  return halvings < MAX_EASE ? halvings : MAX_EASE;
}

// How many tries a block with this target takes on average.
export const workOf = target => 2n ** 256n / (target + 1n);

// The target for the block after `parent`. With the new block's `time`, it includes the emergency easing.
export function nextTarget(network, parent, time) {
  const target = steadyTarget(network, parent);
  const halvings = easing(network, parent, time);
  if (!halvings) return target;
  const eased = ((target + 1n) << halvings) - 1n; // half the work for each halving
  return eased > network.easiest ? network.easiest : eased;
}

// `difficultyBlocks`: how many blocks it looks at. `longestWait`: a wait counts as at most this many block times.
// From a RandomX switch (rules.js `randomxFrom`) the difficulty starts again: only blocks from the switch on count, and the
// missing ones count as on time at RandomX's starting difficulty. It may still fall to the network's easiest from there.
function steadyTarget({ blockSeconds, easiest, difficultyBlocks = DIFFICULTY_BLOCKS, longestWait = LONGEST_WAIT, randomx = null }, parent) {
  const LONGEST = BigInt(longestWait);
  const switched = randomx !== null && parent.height + 1 >= randomx.from;
  const first = switched ? randomx.from : 1;
  const start = switched ? randomx.start : easiest; // the target the missing blocks count with
  const blocks = []; // newest first, and one extra to know when the oldest began
  for (let block = parent; block.height >= first && blocks.length <= difficultyBlocks; block = block.parent) blocks.push(block);
  if (blocks.length < 2) return start;

  // Until there are enough blocks, the missing ones count as on time, with the starting difficulty.
  const onTime = BigInt(blockSeconds);
  const missing = BigInt(difficultyBlocks - blocks.length + 1);
  let weight = missing;
  let seconds = (onTime * missing * (missing + 1n)) / 2n;
  let work = workOf(start) * missing;
  let before = blocks.pop().time;
  for (const { time, difficulty } of blocks.reverse()) {
    const ended = Math.max(time, before + 1); // a clock that goes back can't undo time that was counted
    const took = BigInt(ended - before);
    before = ended;
    weight++;
    seconds += weight * (took < LONGEST * onTime ? took : LONGEST * onTime);
    work += difficulty;
  }

  const expected = (onTime * weight * (weight + 1n)) / 2n;
  if (seconds < expected / MAX_JUMP) seconds = expected / MAX_JUMP;
  const difficulty = (work * expected) / (weight * seconds);
  const target = 2n ** 256n / (difficulty > 0n ? difficulty : 1n) - 1n;
  return target > easiest ? easiest : target;
}
