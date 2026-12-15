// The numbers every node must agree on. Changing one makes a different blockchain. Works in a browser too.
import { sha256 } from '../vendor/hashes/sha2.js';

export const COIN = 100_000_000n; // the smallest unit is 1 / 100,000,000 of a coin
export const REWARD = 10n * COIN; // the testnet's reward, every block: for testing only
export const REWARD_WAIT = 20; // blocks before a mining reward can be spent
export const MAX_BLOCK_SIZE = 1_000_000; // bytes, on a network that doesn't set its own (`maxBlockSize`)
export const MEDIAN_BLOCKS = 11; // a block must be later than the middle of this many
export const MAX_AHEAD = 10 * 60; // seconds a block's time may be ahead of the clock
export const DIFFICULTY_BLOCKS = 90; // mining difficulty follows the speed of this many blocks, on a network that doesn't set its own (`difficultyBlocks`)
export const LONGEST_WAIT = 6; // in the difficulty, a wait between two blocks counts as at most this many block times (`longestWait`)
export const SCRYPT = { N: 4096, r: 8, p: 1 };

// The lowest fee a node takes is priced by size: on the testnet 0.0001 coins for each 1,000 bytes, rounded up to a
// whole unit. Every fee goes to the miner, and no part of a fee is burned. Not a rule of blocks: it only keeps each
// node's queue fair, so a miner may still put cheaper payments in its own blocks. A network can ask more
// (`feePerKB`): mainnet's rules ask 0.001 coins for each 1,000 bytes, so filling blocks with junk costs a
// non-miner 10 times as much (a usual payment is then 0.0113 N, or 0.0132 N when it carries its keys).
export const FEE_PER_KB = 10_000n;
export const MAINNET_FEE_PER_KB = 100_000n;
export const feePerKBOf = network => network?.feePerKB ?? FEE_PER_KB;
export const minFee = (size, network) => (BigInt(size) * feePerKBOf(network) + 999n) / 1000n;

// Mining rewards, as a schedule. `first` halves every `halving` blocks (never, if 0). Once the halved amount would
// be below `tail`, every block has `tail` forever (0: none, the schedule runs out). `burn` is the part of each
// block's scheduled amount that is burned, in hundredths: the miner is paid the rest, and the burned part is paid
// to nobody, so it never exists. Fees are not part of the schedule: every fee goes to the miner, whole.
export const FLAT_REWARD = { first: REWARD, halving: 0, tail: 0n }; // the testnet: 10 coins a block, always, nothing burned
// Mainnet, decided 8 December 2026: a schedule of 500 million coins, halving every 4 years of 60-second blocks until
// nothing is left (118.91171993 coins = 500 million / (2 x 2,102,400)). A quarter of every block's amount is burned,
// so miners are paid 375 million in all. No tail: with the 500 million reserve, 1 billion is a limit no rule can
// pass, and the burn keeps the real total under 875 million.
export const MAINNET_REWARD = { first: 500_000_000n * COIN / (2n * 2_102_400n), halving: 2_102_400, tail: 0n, burn: 25 };

// The reserve, decided 8 December 2026: 500 million coins set aside in mainnet's first block for the one-way swap.
// It is a number in the rules and nothing else. It has no address and no keys, so no payment can move it, and the
// mining rewards never touch it. There is no rule that pays out of it. Such a rule can only come as a planned
// upgrade at a set block height, after an outside review, and every node would have to take it.
export const MAINNET_RESERVE = 500_000_000n * COIN;
export const reserveOf = network => network.reserve ?? 0n; // what a network set aside at its first block
export const maxBlockSizeOf = network => network?.maxBlockSize ?? MAX_BLOCK_SIZE;

// What the schedule has for the block at `height`, before the burn.
export function scheduledAt({ reward = FLAT_REWARD }, height) {
  if (height < 1) return 0n;
  if (!reward.halving) return reward.first;
  const era = Math.floor((height - 1) / reward.halving);
  const halved = era >= 64 ? 0n : reward.first >> BigInt(era);
  return halved < reward.tail ? reward.tail : halved;
}
// What the miner of that block is paid: the scheduled amount less the burn, rounded down to a whole unit.
export function rewardAt(network, height) {
  return (scheduledAt(network, height) * BigInt(100 - (network.reward?.burn ?? 0))) / 100n;
}
// What is burned in that block: the rest of the scheduled amount. It is paid to no address.
export const burnedAt = (network, height) => scheduledAt(network, height) - rewardAt(network, height);

// One of those three added up from block 1 to `height`, one halving era at a time.
function total(at, network, height) {
  const { halving } = network.reward ?? FLAT_REWARD;
  if (!halving) return at(network, 1) * BigInt(Math.max(0, height));
  let sum = 0n;
  for (let start = 1; start <= height && at(network, start); start += halving) sum += at(network, start) * BigInt(Math.min(halving, height - start + 1));
  return sum;
}
export const mined = (network, height) => total(rewardAt, network, height); // every reward paid to miners so far
export const burned = (network, height) => total(burnedAt, network, height); // every coin burned so far
// The most coins a network can ever have, or null if there is no such number (a flat reward or a tail never ends):
// the whole schedule and the reserve. With a burn, fewer than this will ever exist.
export function supplyLimit(network) {
  const { halving, tail } = network.reward ?? FLAT_REWARD;
  return !halving || tail ? null : total(scheduledAt, network, 64 * halving) + reserveOf(network);
}

// `startWork` is how many tries a block takes at first, on average. It never gets easier than that.
// `port` and `api` are where a node listens unless told otherwise. They aren't rules: nodes may use any port.
// `maxReorg`: a node never rewrites more than this many of its own blocks, even for a branch with more work. This
// stops a private miner from reversing a payment with that many blocks on top. The cost: if the network splits for
// longer than this, the sides don't join by themselves, and node operators must choose one (delete the other's data).
// The limit only applies once the node has caught up (`synced`), so a new node can't be locked onto a short fake
// chain from the start: its newest block must be less than `syncedAge` seconds old and its chain must have at least
// `minWork` (raised in later versions, like a checkpoint, as the real chain grows). A node that had no other node to
// talk to for a while doesn't count as caught up either, until it has caught up with them again (peers.js).
// `pauseAlone`: miners stop while their node has no other node to talk to, so they don't build a branch of their own.
// `checkpoints`: blocks every node of this version agrees on, as { height: id }. A node never takes another block at
// one of these heights, and never leaves a checkpoint block it has, however much work another branch shows. So the
// chain up to the newest checkpoint can't be rewritten by anyone, also not for a node that is new or was cut off.
// They are not part of the genesis: a later version adds newer ones as the chain grows.
// `maxBlockSize`, `difficultyBlocks`, `longestWait` and `reserve` are rules, and part of the genesis where they
// differ from the testnet's. So is the burned part of the reward (`reward.burn`). So are the two rules about block times: `easeFromNewest` (the emergency easing counts
// the wait from the newest of the last 11 blocks) and `maxBehind` (a block's time may be at most this many seconds
// before the newest of the last 11; null for no such limit). See difficulty.js. `seeds`: the nodes a new node dials when it is given no --peer. Not a rule.
const network = (title, name, blockSeconds, startWork, startTime, { port = 4300, api = 4310, reward = FLAT_REWARD, maxReorg = 6, syncedAge = 24 * 60 * 60, minWork = 0n, pauseAlone = false, checkpoints = {}, maxBlockSize = MAX_BLOCK_SIZE, difficultyBlocks = DIFFICULTY_BLOCKS, longestWait = LONGEST_WAIT, reserve = 0n, easeFromNewest = false, maxBehind = null, seeds = [], settled = null, test = true, coin = 'testnet N', feePerKB = FEE_PER_KB } = {}) => ({
  title, // for people
  name, // part of every signature
  blockSeconds,
  easiest: 2n ** 256n / startWork - 1n,
  startTime, // no block can be older than this
  port,
  api,
  reward,
  maxReorg,
  syncedAge,
  minWork,
  pauseAlone,
  checkpoints,
  maxBlockSize,
  difficultyBlocks,
  longestWait,
  reserve,
  easeFromNewest,
  maxBehind,
  seeds,
  settled, // for apps, not a rule and not in the genesis: see `settledAt`
  test, // for people, not a rule: false only on a network whose coins are real
  coin, // for people, not a rule: what this network's coin is called in the words the node and wallet print
  feePerKB, // node policy, not a rule: the lowest fee for each 1,000 bytes (`minFee`)
});

const START = Date.UTC(2026, 11, 3) / 1000;

// The genesis id commits to every consensus setting of the network, so two networks that differ in any of them
// can't share a genesis, and nothing signed on one is valid on the other.
// A network with the testnet's block size, difficulty numbers and no reserve keeps the first form (v1), so the
// testnet's genesis is what it always was. Any other network uses v2, which names those four as well.
export function genesisFor({ name, blockSeconds, easiest, startTime, reward = FLAT_REWARD, maxBlockSize = MAX_BLOCK_SIZE, difficultyBlocks = DIFFICULTY_BLOCKS, longestWait = LONGEST_WAIT, reserve = 0n, easeFromNewest = false, maxBehind = null }) {
  const first = `${name}\n${blockSeconds}\n${easiest}\n${startTime}\n${reward.first}\n${reward.halving}\n${reward.tail}`;
  const burn = reward.burn ?? 0;
  if (!Number.isInteger(burn) || burn < 0 || burn > 100) throw new Error('The burn is a whole number of hundredths, 0 to 100.');
  const asTestnet = maxBlockSize === MAX_BLOCK_SIZE && difficultyBlocks === DIFFICULTY_BLOCKS && longestWait === LONGEST_WAIT && reserve === 0n && !easeFromNewest && maxBehind === null && !burn;
  const settings = asTestnet ? `Nostra genesis v1\n${first}` : `Nostra genesis v2\n${first}\n${maxBlockSize}\n${difficultyBlocks}\n${longestWait}\n${reserve}\n${easeFromNewest ? 'newest' : 'parent'}\n${maxBehind ?? 'none'}\n${burn}`;
  return Array.from(sha256(new TextEncoder().encode(settings)), byte => byte.toString(16).padStart(2, '0')).join('');
}

// For apps, not a rule of blocks: how many blocks (the payment's own block counted) make a payment settled.
// A node that has caught up never rewrites more than `maxReorg` of its own blocks, so with one more than that this
// node will not take the payment back. For a large amount, wait for `SETTLED_LARGE` and ask a second node too:
// one node alone can't tell whether it is on the side most of the network is on.
// A network can name one number of its own (`settled`), which then stands for both. Mainnet's is 100 at its start:
// while few computers mine, someone could rent enough power to rewrite recent blocks, and an app that waits 100
// blocks (about 100 minutes) makes that cost far more. It is lowered only with published numbers of chain changes.
export const SETTLED_LARGE = 30;
export const MAINNET_SETTLED = 100;
export const settledAt = network => (network.settled
  ? { usual: network.settled, large: network.settled }
  : { usual: (network.maxReorg ?? 6) + 1, large: SETTLED_LARGE });

// How long a payment stays valid by default: about a day of blocks. After that it can't go into any block.
export const expiryFrom = (network, height) => height + Math.ceil((24 * 60 * 60) / network.blockSeconds);

// Blocks of the public testnet, read from it on 7 and 8 December 2026 and checked by downloading the whole chain with
// these checkpoints on. Block 3,110 is 12 blocks above the payment that funded the Half-Key challenge's address (block
// 3,098), so that payment can't be rewritten. TESTNET_MIN_WORK is the chain's total work at the newest one (block 3,350).
const TESTNET_CHECKPOINTS = {
  500: '9f7bb200f4d22cbe57bf126ba13fb1a21270b089b2179c2efeec90226d66c7f9',
  1000: 'f0175ce18405e935db7864a71ba709c05ebfdc5b38af0a6937045592b71962f3',
  1500: '12bd20e29faa3340abd7a1422d61793cb717b57ed43a3ce9d2de6a4e69c0f40e',
  2000: '240ec1f39b1cbaf2872a3bb55777f815f693e7e69c07dd0cd8987c2b4699b128',
  2300: '17108230fbbf24dfcdce5e251c22d1420b313860216496f1346ce542d5992980',
  3110: 'ddb6a54d9310fbaa435fc2ab1f57a5195b4180481a80265b6628c6c942e39fa2',
  3350: '53320e4a8e2cab8d00beb46efc2071d8414e2b49c1edd3b339013b9051720723',
};
const TESTNET_MIN_WORK = 79_663_538n;

export const NETWORKS = {
  testnet: network('Nostra testnet', 'nostra-testnet-1', 60, 2048n, START, { pauseAlone: true, checkpoints: TESTNET_CHECKPOINTS, minWork: TESTNET_MIN_WORK, seeds: ['nostra.sh:4300'] }), // the public test network
  local: network('Nostra on this computer', 'nostra-local', 5, 100n, START), // quick blocks, for trying it on one computer
  instant: network('Nostra test', 'nostra-instant', 60, 1n, START), // for the automatic tests
};

// Mainnet's rules: 60-second blocks of up to 4 MB, the halving rewards with no tail and a quarter burned, the reserve, and a difficulty
// that follows the last 60 blocks and counts a wait as up to 20 block times. With these two numbers the chain is back
// to pace about twice as fast after a big miner leaves as with the testnet's 90 and 6, and a miner that dates its
// blocks late can't slow it down (both simulated with the node's own difficulty code, 8 December 2026).
// The easiest difficulty is the testnet's: 2,048 tries, so one computer can always keep the chain moving.
// `extra` changes single settings, for a rehearsal and for the tests.
// Mainnet's reorganisation limit is 30 blocks (about 30 minutes), not the testnet's 6: with 60-second blocks, a split
// of over 6 minutes (a seed restart, a big miner's internet dropping) would otherwise leave caught-up nodes apart for
// good, as seen once during the rehearsal's r3 upgrade. Node policy, not a rule of blocks: not part of the genesis.
// Payments still count as settled after MAINNET_SETTLED (100) blocks, well past it (founder, 11 Dec 2026).
export const MAINNET_MAX_REORG = 30;
export const mainnetLike = (title, name, startTime, { startWork = 2048n, ...extra } = {}) => {
  const made = network(title, name, 60, startWork, startTime, { port: 4200, api: 4210, reward: MAINNET_REWARD, pauseAlone: true, maxBlockSize: 4_000_000, difficultyBlocks: 60, longestWait: 20, reserve: MAINNET_RESERVE, easeFromNewest: true, maxBehind: MAX_AHEAD, settled: MAINNET_SETTLED, feePerKB: MAINNET_FEE_PER_KB, maxReorg: MAINNET_MAX_REORG, ...extra });
  made.genesis = genesisFor(made);
  return made;
};

// A private network with mainnet's rules under another name, for trying them out. Nothing on it is mainnet.
// Its seeds are the mainnet's three servers, on the rehearsal's own port.
// Its own start, so its first block is new: 9 December 2026, 00:00 UTC (rehearsal r1).
export const REHEARSAL_START = Date.UTC(2026, 11, 9) / 1000;
export const REHEARSAL_SEEDS = ['seed1.nostra.sh:4250', 'seed2.nostra.sh:4250', 'seed3.nostra.sh:4250'];
NETWORKS.rehearsal = mainnetLike('Nostra mainnet rehearsal', 'nostra-rehearsal-1', REHEARSAL_START, { port: 4250, api: 4260, coin: 'rehearsal N', seeds: REHEARSAL_SEEDS });

// Mainnet itself. Its first block names its start time, so it exists only once that is set here, in seconds.
// Until then no node can run on it, and no wallet can sign for it. The seeds are several, on separate servers.
const MAINNET_START = Date.UTC(2026, 11, 14, 14, 38, 5) / 1000; // 2026-12-14T14:38:05Z
export const MAINNET_SEEDS = ['seed1.nostra.sh:4200', 'seed2.nostra.sh:4200', 'seed3.nostra.sh:4200'];
// 1.0.0 was made before the first block, so it had none of these. Every release after it
// adds a checkpoint and sets the lowest work to the chain's work at it: `node checkpoint.js` proposes both from two
// nodes, and `node checkpoint.js --check` refuses a release whose newest one is more than two weeks of blocks old.
// With them, a new node that is shown a made-up chain (through a wrong name server, say) never counts it as caught
// up, and moves to the real chain as soon as it meets one node that has it.
export const MAINNET_CHECKPOINTS = {
  170: '045ae616e557c3f266f6b72080a67b183dad64844a6bcb06fd9fca72adf3f837',
};
export const MAINNET_MIN_WORK = 37_000_107n; // the chain's work at block 170
if (MAINNET_START) NETWORKS.mainnet = mainnetLike('Nostra', 'nostra-mainnet-1', MAINNET_START, { seeds: MAINNET_SEEDS, checkpoints: MAINNET_CHECKPOINTS, minWork: MAINNET_MIN_WORK, test: false, coin: 'N' });

for (const network of Object.values(NETWORKS)) network.genesis = genesisFor(network);

// The network a node, the wallet and the tools use when --network is not given. A release for another network
// (the rehearsal, mainnet) changes this one word, and the help texts, ports and coin names follow from it.
export const DEFAULT_NETWORK = 'mainnet';

// The genesis id of a network, also when only its name is known (as in the wallet and explorer).
export function genesisOf(network) {
  if (network.genesis) return network.genesis;
  const known = Object.values(NETWORKS).find(({ name }) => name === network.name);
  if (!known) throw new Error(`Unknown network: ${network.name}.`);
  return known.genesis;
}
