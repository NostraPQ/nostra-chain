// The alarm's check. It asks a node's API whether all is well, prints what isn't, and ends with code 1 if
// something is wrong, so a timer or any alarm service can run it and pass the lines on. It changes nothing.
//   node check.js                                    the testnet node on this computer (its API port is in rules.js)
//   node check.js --network rehearsal                another network's node on this computer
//   node check.js --api 4210                         another port on this computer
//   node check.js --url https://example.org/api      a node somewhere else, on whichever network it says it is on
//                                                    (add --network to also check that it is that one)
// What counts as wrong:
//   --peers 1      fewer other nodes than this
//   --late 30      no block for this many minutes
//   --depth 2      the chain changed by this many blocks or more (a branch with more work replaced our blocks)
//   always         a branch with more work that the node refuses to follow, a node that hasn't caught up, no answer,
//                  a node on another network than the one asked for
//   --compare <url>   also: another node has a different block where both should agree (10 blocks under the lower tip)
//   --folder <path>   also: the disk that holds this folder (the node's blocks) has less than --disk GB free (default 5).
//                     Full 4 MB blocks would add 5.8 GB a day, so on mainnet 5 GB is less than a day of warning
//   --state <file>    remembers the last run, so each chain change and refused branch is reported once
// To a phone, as a push (see `pushesFor` below):
//   NOSTRA_ALARM_URL=https://<push service>/<topic>   in the environment, so the topic is in no command and no log
//   --name seed1      what the push is called. --again 60: a problem that stays is pushed again after this many minutes
//   --push-test       sends one test push and stops
import { parseClean } from './style.js';
import { readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DEFAULT_NETWORK, NETWORKS } from './rules.js';

// `network`: the name the node must give (status.network). `problems` are lines for people. `details` says of each
// what kind it is, and whether it is an event (it happened once) or a state (it lasts until it is over).
// `keyChanges`: alarm when one account has made more key changes than this (1.2.4; nodes from 1.2.4 say).
export async function check({ url, peers = 1, late = 30, depth = 2, compare, seen = 0, network, now = Math.floor(Date.now() / 1000), get = read, keyChanges = 50 }) {
  const details = [];
  const notes = [];
  const add = (kind, text, event = false) => details.push({ kind, text, event });
  const done = (summary, lastSeen) => ({ problems: details.map(detail => detail.text), details, notes, summary, seen: lastSeen });
  const status = await get(`${url}/status`).catch(() => null);
  if (!status?.network) {
    add('silent', `The node doesn't answer at ${url}.`);
    return done(null, seen);
  }
  if (network && status.network !== network) {
    add('network', `The node at ${url} is on ${status.network}, not on ${network}. Is this the right port?`);
    return done(null, seen);
  }
  if (!status.synced) add('behind', "The node hasn't caught up with the network.");
  if (status.mostKeyChanges > keyChanges) add('keys', `One account has made ${status.mostKeyChanges} key changes. That is unusual: look at it.`);
  if (!(status.peers >= peers)) add('peers', `The node has ${status.peers ?? 'no count of'} other node${status.peers === 1 ? '' : 's'}. It should have ${peers} or more.`);
  // Only a 404 means a version without the list. Any other failure (a timeout, a 500) keeps `seen` where it was, so the
  // chain changes of this window are said at the next check, not skipped (1.2.4).
  let unanswered = false;
  const watch = await get(`${url}/reorgs`).catch(error => { if (error?.message !== '404') unanswered = true; return null; });
  if (unanswered) notes.push("The node didn't answer for its list of chain changes: they are checked next time.");
  // Times in the node's list are from the node's clock, so they are compared with the node's clock, not with ours.
  const clock = watch?.now ?? now;
  // Versions before the chain-change list still show their newest block.
  const tip = watch?.tip ?? (await get(`${url}/blocks?limit=1`).catch(() => []))[0];
  // How long since the newest block: from when the node got it, if it says. A block's own time can be up to 10
  // minutes ahead, or behind when a miner dates blocks late.
  const since = watch?.tipSince ?? tip?.time;
  const minutes = since ? Math.floor((clock - since) / 60) : 0;
  if (status.height > 0 && minutes >= late) add('late', `No block for ${minutes} minutes. The last one is block ${tip.height}.`);
  if (!watch?.tip) {
    if (!unanswered) notes.push("This node's version has no list of chain changes, so those aren't checked.");
  } else {
    if (watch.since > seen && seen) notes.push('The node was restarted since the last check.');
    // `>=`: a change in the very second of the last check is said twice sooner than not at all.
    for (const reorg of watch.reorgs.filter(reorg => reorg.time >= seen && reorg.depth >= depth)) {
      add('reorg', `The chain changed: ${reorg.depth} blocks from block ${reorg.from} on gave way to a branch with more work, at ${stamp(reorg.time)}. Payments in those blocks may have been taken back.`, true);
    }
    for (const branch of watch.refused.filter(branch => branch.time >= seen)) {
      add('refused', branch.checkpoint
        ? `Another node showed a branch that leaves the chain before a checkpoint, at block ${branch.from}. The node doesn't follow it. Last seen ${stamp(branch.time)}.`
        : `Another node showed a branch with more work that would replace ${branch.depth} blocks, from block ${branch.from} on. The node doesn't follow it (the limit is ${watch.limit}). Someone may be trying to take payments back, or this node is on the wrong side. Last seen ${stamp(branch.time)}.`, true);
    }
  }
  if (compare) {
    const other = await get(`${compare}/status`).catch(() => null);
    if (!other?.network) add('other', `The other node doesn't answer at ${compare}.`);
    else if (other.genesis !== status.genesis) add('other', `The other node at ${compare} is on another network.`);
    else {
      const height = Math.min(status.height, other.height) - 10;
      const [ours, theirs] = height > 0 ? await Promise.all([get(`${url}/blocks/${height}`), get(`${compare}/blocks/${height}`)]).catch(() => []) : [];
      if (ours?.id && theirs?.id && ours.id !== theirs.id) add('split', `This node and ${compare} have different blocks at height ${height}. The network has split, or one of them is on a wrong branch.`);
      if (Math.abs(status.height - other.height) > 30) add('apart', `This node is at block ${status.height} and ${compare} is at block ${other.height}.`);
    }
  }
  const result = done(`${status.network}, block ${status.height}, ${status.peers} other node${status.peers === 1 ? '' : 's'}`, watch?.tip ? clock : unanswered ? seen : now);
  result.short = `block ${status.height}, ${status.peers} other node${status.peers === 1 ? '' : 's'}`; // without the network's name, for a push
  return result;
}

// The disk that holds `folder`: a problem line when less than `least` GB is free, else null. `stat` is for the tests.
export function diskProblem(folder, least = 5, stat = statfsSync) {
  let free;
  try {
    const disk = stat(folder);
    free = Number(BigInt(disk.bavail) * BigInt(disk.bsize)) / 1e9;
  } catch {
    return `The folder ${folder} can't be read, so the free disk space is unknown.`;
  }
  return free < least ? `Only ${free.toFixed(1)} GB free on the disk of ${folder} (the alarm is at ${least} GB). The node stops when the disk is full.` : null;
}

const stamp = time => `${new Date(time * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
async function read(address) {
  const response = await fetch(address, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${response.status}`);
  return parseClean(await response.text()); // no control characters from a node into the alarm's lines (1.2.4)
}

// --- To a phone ------------------------------------------------------------------------------------
//
// The check runs every few minutes, and a phone should not ring every few minutes. So:
// - an event (the chain changed, a branch was refused) is pushed once, when it is seen;
// - a state (no answer, no block, too few nodes, a split) is pushed when it starts, again when another kind joins
//   it, and again every `again` minutes while it lasts;
// - when every state is over, one push says so.
// `alarm` is what the last run left: { since, last, kinds }, or null when all was fine. Returns the pushes to send
// and the `alarm` to keep. Nothing here names the network: a push says only what the check's lines say.
const LOUD = new Set(['reorg', 'refused', 'split', 'network', 'disk']); // a full disk stops the node
export function pushesFor({ details, short }, alarm, { now, again = 60, name = 'Node check' }) {
  const pushes = [];
  const lines = found => found.map(detail => detail.text).join('\n');
  const counted = count => `${count} problem${count === 1 ? '' : 's'}`;
  const events = details.filter(detail => detail.event);
  const states = details.filter(detail => !detail.event);
  if (events.length) pushes.push({ title: `${name}: ${counted(events.length)}`, text: lines(events), priority: 'urgent', tags: 'rotating_light' });
  if (!states.length) {
    if (alarm) pushes.push({ title: `${name}: all fine again`, text: `All fine again${short ? `: ${short}` : ''}. It lasted ${span(now - alarm.since)}.`, priority: 'default', tags: 'white_check_mark' });
    return { pushes, alarm: null };
  }
  const kinds = [...new Set(states.map(detail => detail.kind))].sort();
  const fresh = !alarm || kinds.some(kind => !alarm.kinds.includes(kind));
  const due = alarm && now - alarm.last >= again * 60;
  if (!fresh && !due) return { pushes, alarm: { ...alarm, kinds } };
  const loud = states.some(detail => LOUD.has(detail.kind));
  pushes.push({
    title: fresh ? `${name}: ${counted(states.length)}` : `${name}: still ${counted(states.length)}, for ${span(now - alarm.since)}`,
    text: lines(states),
    priority: loud ? 'urgent' : 'high',
    tags: loud ? 'rotating_light' : 'warning',
  });
  return { pushes, alarm: { since: alarm?.since ?? now, last: now, kinds } };
}
const span = seconds => (seconds < 5400 ? `${Math.max(1, Math.round(seconds / 60))} minutes` : `${Math.round(seconds / 3600)} hours`);

// Sends one push: the text as the body, the rest as headers, the way ntfy takes it. The address holds the topic,
// which is the only secret here, so it never appears in an error or a log line.
export async function push(address, { title, text, priority = 'default', tags = '' }, post = fetch) {
  let target;
  try {
    target = new URL(address);
  } catch {
    throw new Error('The push address is not an address.');
  }
  const here = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && here)) throw new Error('The push address must start with https://, so the topic is not readable on the way.');
  const ascii = words => words.replace(/[^\x20-\x7e]/g, '?'); // a header can't carry more
  let response;
  try {
    response = await post(target, { method: 'POST', body: text, headers: { Title: ascii(title), Priority: priority, Tags: tags }, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    throw new Error(`The push service doesn't answer (${error.cause?.code ?? error.name}).`);
  }
  if (!response.ok) throw new Error(`The push service answered ${response.status}.`);
}

if (import.meta.filename === process.argv[1]) {
  const { values } = parseArgs({ options: {
    network: { type: 'string' }, api: { type: 'string' }, url: { type: 'string' }, peers: { type: 'string', default: '1' }, late: { type: 'string', default: '30' },
    depth: { type: 'string', default: '2' }, compare: { type: 'string' }, state: { type: 'string' }, folder: { type: 'string' }, disk: { type: 'string', default: '5' },
    push: { type: 'string' }, name: { type: 'string', default: 'Node check' }, again: { type: 'string', default: '60' }, 'push-test': { type: 'boolean', default: false },
  } });
  const number = name => {
    if (!/^\d{1,6}$/.test(values[name])) throw new Error(`--${name} needs a whole number.`);
    return Number(values[name]);
  };
  const address = values.push ?? process.env.NOSTRA_ALARM_URL;
  try {
    if (values['push-test']) {
      if (!address) throw new Error('There is no push address. Set NOSTRA_ALARM_URL.');
      await push(address, { title: `${values.name}: test`, text: 'A test from the node check. If you can read this on your phone, the alarm works.', priority: 'default', tags: 'white_check_mark' });
      console.log('The test push was sent.');
      process.exit(0);
    }
    // A node on this computer is found by its network's API port. A node given by --url says which network it is on:
    // the name is only checked when --network is given too.
    if (values.network !== undefined && !Object.hasOwn(NETWORKS, values.network)) throw new Error(`--network can be ${Object.keys(NETWORKS).join(', ')}.`);
    const network = NETWORKS[values.network ?? DEFAULT_NETWORK];
    const expected = values.url !== undefined && values.network === undefined ? undefined : network.name;
    if (values.api !== undefined) number('api');
    let state = {};
    try { state = JSON.parse(readFileSync(values.state, 'utf8')) ?? {}; } catch {}
    const now = Math.floor(Date.now() / 1000);
    const result = await check({ url: values.url ?? `http://127.0.0.1:${values.api ?? network.api}/api`, network: expected, peers: number('peers'), late: number('late'), depth: number('depth'), compare: values.compare, seen: Number(state.seen) || 0, now });
    if (values.folder) {
      const disk = diskProblem(values.folder, number('disk'));
      if (disk) { result.details.push({ kind: 'disk', text: disk, event: false }); result.problems.push(disk); }
    }
    for (const problem of result.problems) console.log(`PROBLEM: ${problem}`);
    for (const note of result.notes) console.log(`Note: ${note}`);
    if (!result.problems.length) console.log(`All fine: ${result.summary}.`);
    let alarm = state.alarm ?? null;
    if (address) {
      const next = pushesFor(result, alarm, { now, again: number('again'), name: values.name });
      try {
        for (const one of next.pushes) await push(address, one);
        alarm = next.alarm;
      } catch (error) {
        console.log(`Note: the push to the phone failed. ${error.message} It is tried again at the next check.`);
        result.seen = Number(state.seen) || 0; // so a chain change that didn't reach the phone is found again
      }
    }
    if (values.state) writeFileSync(values.state, JSON.stringify({ seen: result.seen, alarm }));
    process.exit(result.problems.length ? 1 : 0);
  } catch (error) {
    console.log(error.message);
    process.exit(2);
  }
}
