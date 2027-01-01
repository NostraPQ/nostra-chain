// Proposes the next checkpoint for rules.js: a block deep under the tip, read from two nodes that must agree on it.
// It changes nothing. The lines it prints go into rules.js by hand, and then every test runs again.
//   node checkpoint.js --url https://example.org/api --second http://127.0.0.1:4310/api
//   --back 100      how many blocks under the lower tip (at least 30)
//   --height 5000   or one height, named
// Before a release, the other way round: are the checkpoints in rules.js still new enough? Ends with code 1 if not.
//   node checkpoint.js --check --url http://127.0.0.1:4310/api [--network testnet]
// A node that is new, or behind a wrong name server, trusts no chain below the newest checkpoint's work. So each
// release carries a checkpoint that is at most two weeks of blocks old.
import { parseArgs } from 'node:util';
import { readClean } from './style.js';
import { DEFAULT_NETWORK, NETWORKS } from './rules.js';

export const NEWEST_WITHIN = 14 * 24 * 60 * 60; // seconds of blocks a release's newest checkpoint may be behind

export async function propose({ url, second, back = 100, height, get = read }) {
  if (!url || !second || url === second) throw new Error('Name two different nodes: --url and --second.');
  if (back < 30) throw new Error('--back must be 30 or more: a checkpoint has to be a block that will not change.');
  const [a, b] = await Promise.all([get(`${url}/status`), get(`${second}/status`)]);
  if (a.genesis !== b.genesis) throw new Error('The two nodes are on different networks.');
  if (!a.synced || !b.synced) throw new Error("One of the two nodes hasn't caught up. Try again when both have.");
  const lower = Math.min(a.height, b.height);
  const at = height ?? Math.floor((lower - back) / 10) * 10;
  if (height === undefined && at < 1) throw new Error(`The chain is too short for that: the lower tip is block ${lower}. Name a height with --height, or use a smaller --back.`);
  if (!(at > 0) || at > lower - 30) throw new Error(`Block ${at} is not at least 30 blocks under both tips (${a.height} and ${b.height}).`);
  const [one, two] = await Promise.all([get(`${url}/blocks/${at}`), get(`${second}/blocks/${at}`)]);
  if (![one, two].every(block => /^[0-9a-f]{64}$/.test(block?.id))) throw new Error(`A node didn't give a block id at height ${at}.`);
  if (one.id !== two.id) throw new Error(`The two nodes have different blocks at height ${at}. Do not make a checkpoint: find out why first.`);
  if (!one.work || one.work !== two.work) throw new Error("The nodes don't give the chain's work at that block. Both need a version that has it.");
  return { network: a.network, height: at, id: one.id, work: one.work, tips: [a.height, b.height] };
}

// The checkpoints of `network` (from rules.js) against a node that has caught up. Returns what is wrong, as lines.
export async function checkRelease({ url, network, within = NEWEST_WITHIN, get = read }) {
  if (!url) throw new Error('Name a node: --url.');
  if (!network) throw new Error('This version has no such network.');
  const status = await get(`${url}/status`);
  if (status.genesis !== network.genesis) throw new Error(`The node at ${url} is not on ${network.name}.`);
  if (!status.synced) throw new Error("The node hasn't caught up. Try again when it has.");
  const heights = Object.keys(network.checkpoints ?? {}).map(Number).sort((a, b) => a - b);
  const newest = heights.at(-1) ?? 0;
  const limit = Math.ceil(within / network.blockSeconds);
  const problems = [];
  const notes = [];
  for (const height of heights.filter(height => height <= status.height)) {
    const block = await get(`${url}/blocks/${height}`);
    if (block.id !== network.checkpoints[height]) problems.push(`The node has another block at checkpoint ${height}. Do not release: find out why first.`);
    else if (height === newest && block.work === undefined) notes.push(`The node's version doesn't give the chain's work, so minWork (${network.minWork}) was not checked.`);
    else if (height === newest && BigInt(block.work) !== network.minWork) problems.push(`minWork is ${network.minWork}, but the chain's work at the newest checkpoint (block ${newest}) is ${block.work}. Set it to that.`);
  }
  if (newest > status.height) problems.push(`The newest checkpoint is block ${newest}, above the node's tip (${status.height}).`);
  const behind = status.height - newest;
  if (behind > limit) problems.push(`The newest checkpoint is ${newest ? `block ${newest}` : 'missing'}, and the chain is at block ${status.height}: ${behind.toLocaleString('en-GB')} blocks later. The most for a release is ${limit.toLocaleString('en-GB')}. Add a newer one (run this without --check, with two nodes).`);
  return { network: network.name, height: status.height, newest, behind, limit, problems, notes };
}

async function read(address) {
  const response = await fetch(address, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${address} answered ${response.status}.`);
  return readClean(response); // no control characters from a node into the lines this prints (1.2.7)
}

if (import.meta.filename === process.argv[1]) {
  const { values } = parseArgs({ options: { url: { type: 'string' }, second: { type: 'string' }, back: { type: 'string', default: '100' }, height: { type: 'string' }, check: { type: 'boolean' }, network: { type: 'string', default: DEFAULT_NETWORK } } });
  if (values.check) {
    try {
      const found = await checkRelease({ url: values.url, network: NETWORKS[values.network] });
      for (const problem of found.problems) console.log(`PROBLEM: ${problem}`);
      for (const note of found.notes) console.log(`Note: ${note}`);
      if (!found.problems.length) console.log(`All fine: ${found.network} is at block ${found.height}, and the newest checkpoint is block ${found.newest}, ${found.behind.toLocaleString('en-GB')} blocks back (the most is ${found.limit.toLocaleString('en-GB')}).`);
      process.exit(found.problems.length ? 1 : 0);
    } catch (error) {
      console.log(error.message);
      process.exit(1);
    }
  }
  try {
    const found = await propose({ url: values.url, second: values.second, back: Number(values.back), height: values.height === undefined ? undefined : Number(values.height) });
    console.log(`${found.network}: both nodes have the same block ${found.height} (their tips are ${found.tips.join(' and ')}).`);
    console.log('For rules.js, in the network\'s checkpoints:');
    console.log(`  ${found.height}: '${found.id}',`);
    console.log('And its lowest work for "caught up" (minWork):');
    console.log(`  ${BigInt(found.work).toLocaleString('en-GB').replaceAll(',', '_')}n`);
  } catch (error) {
    console.log(error.message);
    process.exit(1);
  }
}
