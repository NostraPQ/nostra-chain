// The alarm: the chain notes when it changes branch and when it refuses one, and check.js turns that into lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { check, push, pushesFor } from '../check.js';
import { checkRelease, propose } from '../checkpoint.js';
import { Chain } from '../chain.js';
import { startNode } from '../node.js';
import { REWARD_WAIT } from '../rules.js';
import { memoryStore, mine, mineMany, network, newChain, person, until } from './helpers.js';

const thief = person('thief');

// A chain with `depth` blocks on top of `fork`.
function grown(depth, options) {
  const chain = newChain(options);
  mineMany(chain, REWARD_WAIT);
  const fork = chain.tip;
  mineMany(chain, depth);
  return { chain, fork };
}
const branch = (chain, from, count) => {
  let tip = from;
  for (let i = 0; i < count; i++) tip = mine(chain, { parent: tip, miner: thief.address });
  return tip;
};

test('the chain notes each time it leaves blocks of its own for a branch with more work', () => {
  const store = memoryStore();
  const { chain, fork } = grown(3, { store });
  const seen = [];
  chain.onReorg = reorg => seen.push(reorg);
  assert.deepEqual(chain.reorgs, []); // blocks one after another are no change of branch
  const left = chain.tip;
  const rival = branch(chain, fork, 4);
  assert.equal(chain.tip, rival);
  assert.equal(chain.reorgs.length, 1);
  const [{ time, ...reorg }] = chain.reorgs;
  assert.deepEqual(reorg, { depth: 3, from: fork.height + 1, left: left.id, tip: rival.id, height: rival.height });
  assert.ok(Math.abs(time - Date.now() / 1000) < 5);
  assert.deepEqual(seen, chain.reorgs);
  assert.equal(chain.refused.size, 0);
  // A node that reads the same blocks from its disk again has nothing to report.
  const again = new Chain({ network, store: memoryStore(store.saved) });
  assert.equal(again.tip.id, rival.id);
  assert.deepEqual(again.reorgs, []);
});

test('the chain notes a branch with more work that it refuses to follow, once', () => {
  const { chain, fork } = grown(7);
  const honest = chain.tip;
  const seen = [];
  chain.onRefused = note => seen.push(note);
  branch(chain, fork, 7); // as long as ours: not more work yet
  assert.equal(chain.refused.size, 0);
  const secret = branch(chain, fork, 9);
  assert.equal(chain.tip, honest);
  assert.equal(seen.length, 1, 'one note for the branch, not one for each block');
  assert.equal(chain.refused.size, 1);
  const [note] = chain.refused.values();
  assert.deepEqual({ ...note, first: 0, time: 0 }, { first: 0, time: 0, depth: 7, from: fork.height + 1, tip: secret.id, height: secret.height, ahead: String(secret.work - honest.work), checkpoint: false });
  assert.deepEqual(chain.reorgs, []);
  // A short branch is followed and noted as a change, not as refused.
  const short = branch(chain, chain.best[honest.height - 2], 3);
  assert.equal(chain.tip, short);
  assert.equal(chain.reorgs.length, 1);
  assert.equal(chain.reorgs[0].depth, 2);
});

// What check.js is told by a node, for the tests.
const answers = ({ status = {}, watch = {}, other, blocks = {} } = {}) => async address => {
  const now = 1_800_000_000;
  if (address === 'node/status') return { network: 'nostra-test', genesis: 'g', height: 500, peers: 3, synced: true, ...status };
  if (address === 'node/reorgs') return { since: now - 9000, limit: 6, checkpoint: 0, tip: { height: 500, id: 't', time: now - 60, work: '1' }, reorgs: [], refused: [], ...watch };
  if (address === 'other/status' && other) return { network: 'nostra-test', genesis: 'g', height: 500, peers: 3, synced: true, ...other };
  if (Object.hasOwn(blocks, address)) return { id: blocks[address] };
  throw new Error('no answer');
};
const run = (told, options) => check({ url: 'node', now: 1_800_000_000, get: answers(told), ...options });

test('check.js says all is fine, or what is wrong', async () => {
  const now = 1_800_000_000;
  assert.deepEqual(await run(), { problems: [], details: [], notes: [], summary: 'nostra-test, block 500, 3 other nodes', short: 'block 500, 3 other nodes', seen: now });
  assert.deepEqual((await check({ url: 'gone', now, get: answers() })).problems, ["The node doesn't answer at gone."]);
  assert.deepEqual((await run({ status: { synced: false } })).problems, ["The node hasn't caught up with the network."]);
  assert.deepEqual((await run({ status: { peers: 1 } }, { peers: 2 })).problems, ['The node has 1 other node. It should have 2 or more.']);
  assert.deepEqual((await run({ watch: { tip: { height: 500, time: now - 45 * 60 } } })).problems, ['No block for 45 minutes. The last one is block 500.']);
  assert.deepEqual((await run({ watch: { tip: { height: 500, time: now - 29 * 60 } } })).problems, []);
  // A change of one block is everyday. Two or more is reported, once.
  const reorgs = [{ time: now - 300, depth: 1, from: 499 }, { time: now - 200, depth: 3, from: 496 }];
  const first = await run({ watch: { reorgs } });
  assert.equal(first.problems.length, 1);
  assert.match(first.problems[0], /^The chain changed: 3 blocks from block 496 on gave way to a branch with more work, at 2027-01-15 07:56 UTC\./);
  assert.deepEqual((await run({ watch: { reorgs } }, { seen: first.seen })).problems, []);
  assert.equal((await run({ watch: { reorgs } }, { depth: 1 })).problems.length, 2);
  // A refused branch is always reported.
  const refused = [{ first: now - 500, time: now - 100, depth: 9, from: 490, checkpoint: false }];
  assert.match((await run({ watch: { refused } })).problems[0], /^Another node showed a branch with more work that would replace 9 blocks, from block 490 on\. The node doesn't follow it \(the limit is 6\)\./);
  assert.match((await run({ watch: { refused: [{ ...refused[0], checkpoint: true }] } })).problems[0], /before a checkpoint, at block 490/);
  // An older node has no list: said as a note, not as a problem.
  const old = await check({ url: 'node', now, get: async address => (address === 'node/status' ? { network: 'n', genesis: 'g', height: 5, peers: 1, synced: true } : Promise.reject(new Error('404'))) });
  assert.deepEqual(old.problems, []);
  assert.equal(old.notes.length, 1);
  // ... but it still shows its newest block, so a long wait is noticed.
  const oldAndLate = await check({ url: 'node', now, get: async address => ({ 'node/status': { network: 'n', genesis: 'g', height: 5, peers: 1, synced: true }, 'node/blocks?limit=1': [{ height: 5, time: now - 3600 }] })[address] ?? Promise.reject(new Error('404')) });
  assert.deepEqual(oldAndLate.problems, ['No block for 60 minutes. The last one is block 5.']);
  assert.deepEqual((await run({ watch: { since: now - 10 } }, { seen: now - 60 })).notes, ['The node was restarted since the last check.']);
});

test('check.js compares two nodes and notices a split', async () => {
  const same = { 'node/blocks/490': 'a', 'other/blocks/490': 'a' };
  assert.deepEqual((await run({ other: {}, blocks: same }, { compare: 'other' })).problems, []);
  assert.deepEqual((await run({ other: {}, blocks: { ...same, 'other/blocks/490': 'b' } }, { compare: 'other' })).problems, ['This node and other have different blocks at height 490. The network has split, or one of them is on a wrong branch.']);
  assert.deepEqual((await run({ other: { height: 300 }, blocks: { 'node/blocks/290': 'a', 'other/blocks/290': 'a' } }, { compare: 'other' })).problems, ['This node is at block 500 and other is at block 300.']);
  assert.deepEqual((await run({ other: { genesis: 'x' } }, { compare: 'other' })).problems, ['The other node at other is on another network.']);
  assert.deepEqual((await run({}, { compare: 'other' })).problems, ["The other node doesn't answer at other."]);
});

test('a running node shows its chain changes in the API and in its log, and check.js reads them', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const lines = [];
  const node = await startNode({ network, folder, port: 4386, api: 4387, log: line => lines.push(line) });
  // A second node, because a node with nobody to talk to never counts as caught up, and then has no limit to refuse by.
  const other = await startNode({ network, folder: join(folder, 'other'), port: 4388, peers: [4386], retry: 100 });
  t.after(async () => {
    await other.close();
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const { chain } = node;
  mineMany(chain, REWARD_WAIT);
  const fork = chain.tip;
  mineMany(chain, 3);
  await until(() => chain.synced() && other.chain.tip.id === chain.tip.id);
  const url = 'http://127.0.0.1:4387/api';
  assert.deepEqual(await check({ url }).then(({ problems, summary }) => ({ problems, summary })), { problems: [], summary: `nostra-instant, block ${REWARD_WAIT + 3}, 1 other node` });
  const rival = branch(chain, fork, 4);
  const watch = await (await fetch(`${url}/reorgs`)).json();
  assert.equal(watch.limit, 6);
  assert.deepEqual(watch.tip, { height: rival.height, id: rival.id, time: rival.time, work: String(rival.work) });
  assert.deepEqual(watch.reorgs.map(({ depth, from }) => ({ depth, from })), [{ depth: 3, from: fork.height + 1 }]);
  assert.deepEqual(watch.refused, []);
  assert.ok(lines.includes(`The chain changed: 3 blocks from block ${fork.height + 1} on gave way to a branch with more work.`), lines.join('\n'));
  const { problems } = await check({ url });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^The chain changed: 3 blocks/);
  // A branch that would replace more than 6 blocks is refused, logged once, and reported.
  const settled = chain.tip;
  mineMany(chain, 7);
  branch(chain, settled, 9);
  assert.equal(lines.filter(line => line.startsWith("Another node showed a branch with more work that would replace 7 of this node's blocks")).length, 1, lines.join('\n'));
  const after = await check({ url, seen: Math.floor(Date.now() / 1000) - 1, depth: 99 });
  assert.equal(after.problems.length, 1);
  assert.match(after.problems[0], /would replace 7 blocks/);
  // One block's page shows the chain's work up to it, for checkpoint.js.
  const block = await (await fetch(`${url}/blocks/${fork.height}`)).json();
  assert.equal(block.work, String(fork.work));
});

test('checkpoint.js proposes a block only when two nodes agree on it and it is deep enough', async () => {
  const ID = { x: 'a1'.repeat(32), y: 'b2'.repeat(32), z: 'c3'.repeat(32), other: 'd4'.repeat(32) };
  const node = (height, blocks) => ({ status: { genesis: 'g', network: 'nostra-test', height, synced: true }, blocks });
  const get = nodes => async address => {
    const [name, what, key] = address.split('/');
    if (what === 'status') return nodes[name].status;
    return nodes[name].blocks[key] ?? Promise.reject(new Error('404'));
  };
  const a = node(1234, { 1130: { id: ID.x, work: '777000' }, 1210: { id: ID.y, work: '9' } });
  const b = node(1236, { 1130: { id: ID.x, work: '777000' }, 1210: { id: ID.z, work: '9' } });
  assert.deepEqual(await propose({ url: 'a', second: 'b', get: get({ a, b }) }), { network: 'nostra-test', height: 1130, id: ID.x, work: '777000', tips: [1234, 1236] });
  await assert.rejects(propose({ url: 'a', second: 'b', height: 1210, get: get({ a, b }) }), /not at least 30 blocks under both tips/);
  await assert.rejects(propose({ url: 'a', second: 'b', back: 10, get: get({ a, b }) }), /30 or more/);
  await assert.rejects(propose({ url: 'a', second: 'a', get: get({ a, b }) }), /two different nodes/);
  const c = node(1236, { 1130: { id: ID.other, work: '777000' } });
  await assert.rejects(propose({ url: 'a', second: 'c', get: get({ a, c }) }), /different blocks at height 1130\. Do not make a checkpoint/);
  const behind = { ...b, status: { ...b.status, synced: false } };
  await assert.rejects(propose({ url: 'a', second: 'behind', get: get({ a, behind }) }), /hasn't caught up/);
  const elsewhere = { ...b, status: { ...b.status, genesis: 'h' } };
  await assert.rejects(propose({ url: 'a', second: 'elsewhere', get: get({ a, elsewhere }) }), /different networks/);
});

test('checkpoint.js --check refuses a release whose checkpoints are old, missing or not the chain\'s', async () => {
  const rules = { name: 'nostra-test', genesis: 'g', blockSeconds: 60, checkpoints: { 1000: 'a', 30000: 'b' }, minWork: 5000n };
  const node = (height, blocks, more = {}) => async address => {
    const [, what, key] = address.split('/');
    return what === 'status' ? { genesis: 'g', height, synced: true, ...more } : blocks[key] ?? Promise.reject(new Error('404'));
  };
  const blocks = { 1000: { id: 'a', work: '100' }, 30000: { id: 'b', work: '5000' } };
  // Two weeks of one-minute blocks is 20,160: a checkpoint that far back is still fine, one block more is not.
  assert.deepEqual(await checkRelease({ url: 'n', network: rules, get: node(50160, blocks) }), { network: 'nostra-test', height: 50160, newest: 30000, behind: 20160, limit: 20160, problems: [], notes: [] });
  const old = await checkRelease({ url: 'n', network: rules, get: node(50161, blocks) });
  assert.match(old.problems.join(), /^The newest checkpoint is block 30000, and the chain is at block 50161: 20,161 blocks later\. The most for a release is 20,160\./);
  // No checkpoints at all: fine for a chain that just started, a problem once it is two weeks long.
  const none = { ...rules, checkpoints: {}, minWork: 0n };
  assert.deepEqual((await checkRelease({ url: 'n', network: none, get: node(20160, {}) })).problems, []);
  assert.match((await checkRelease({ url: 'n', network: none, get: node(20161, {}) })).problems.join(), /^The newest checkpoint is missing/);
  // The node's own chain must have the checkpoint blocks, and the lowest work must be the work at the newest one.
  const other = await checkRelease({ url: 'n', network: rules, get: node(40000, { ...blocks, 1000: { id: 'z', work: '100' } }) });
  assert.match(other.problems.join(), /^The node has another block at checkpoint 1000\. Do not release/);
  const work = await checkRelease({ url: 'n', network: { ...rules, minWork: 100n }, get: node(40000, blocks) });
  assert.match(work.problems.join(), /^minWork is 100, but the chain's work at the newest checkpoint \(block 30000\) is 5000/);
  const older = await checkRelease({ url: 'n', network: rules, get: node(40000, { ...blocks, 30000: { id: 'b' } }) }); // a node of an older version
  assert.deepEqual([older.problems, older.notes.length], [[], 1]);
  assert.match((await checkRelease({ url: 'n', network: rules, get: node(20000, blocks) })).problems.join(), /above the node's tip \(20000\)/);
  await assert.rejects(checkRelease({ url: 'n', network: rules, get: node(40000, blocks, { synced: false }) }), /hasn't caught up/);
  await assert.rejects(checkRelease({ url: 'n', network: rules, get: node(40000, blocks, { genesis: 'h' }) }), /is not on nostra-test/);
  await assert.rejects(checkRelease({ url: 'n', get: node(1, {}) }), /no such network/);
});

test('check.js notices a node on another network, a node without a count, and reads time by the node\'s clock', async () => {
  const now = 1_800_000_000;
  // The wrong port answers: another network's node. That is a problem, not "all fine".
  const wrong = await run({}, { network: 'nostra-mainnet-1' });
  assert.deepEqual(wrong.problems, ['The node at node is on nostra-test, not on nostra-mainnet-1. Is this the right port?']);
  assert.equal(wrong.summary, null);
  assert.deepEqual((await run({}, { network: 'nostra-test' })).problems, []);
  // A node that gives no count of other nodes doesn't pass as having enough.
  assert.deepEqual((await run({ status: { peers: undefined } })).problems, ['The node has no count of other nodes. It should have 1 or more.']);
  // The node's clock runs 10 minutes behind ours. Its list is read by its clock: nothing is missed, nothing said twice.
  const theirs = now - 600;
  const reorgs = [{ time: theirs - 5, depth: 3, from: 496 }];
  const first = await run({ watch: { now: theirs, reorgs, tip: { height: 500, time: theirs - 60 } } });
  assert.equal(first.problems.length, 1);
  assert.equal(first.seen, theirs);
  assert.deepEqual((await run({ watch: { now: theirs + 300, reorgs, tip: { height: 500, time: theirs } } }, { seen: first.seen })).problems, []);
  const next = [...reorgs, { time: theirs + 200, depth: 2, from: 499 }]; // after the last check by the node's clock, before it by ours
  assert.equal((await run({ watch: { now: theirs + 300, reorgs: next, tip: { height: 500, time: theirs } } }, { seen: first.seen })).problems.length, 1);
  // "No block for" counts from when the node got the block, not from the date a miner wrote on it.
  const ahead = { height: 500, time: now + 600 }; // dated 10 minutes ahead, received 40 minutes ago
  assert.deepEqual((await run({ watch: { now, tipSince: now - 40 * 60, tip: ahead } })).problems, ['No block for 40 minutes. The last one is block 500.']);
  const behind = { height: 500, time: now - 50 * 60 }; // dated 50 minutes back, received a minute ago
  assert.deepEqual((await run({ watch: { now, tipSince: now - 60, tip: behind } })).problems, []);
  // Each problem carries its kind, and whether it happened once or lasts.
  assert.deepEqual(first.details.map(({ kind, event }) => ({ kind, event })), [{ kind: 'reorg', event: true }]);
  assert.deepEqual((await run({ status: { synced: false, peers: 0 } })).details.map(({ kind, event }) => ({ kind, event })), [{ kind: 'behind', event: false }, { kind: 'peers', event: false }]);
});

test('the phone gets a push when a problem starts, when it stays, and when it is over', () => {
  const now = 1_800_000_000;
  const late = { kind: 'late', text: 'No block for 45 minutes. The last one is block 500.', event: false };
  const few = { kind: 'peers', text: 'The node has 0 other nodes. It should have 1 or more.', event: false };
  const reorg = { kind: 'reorg', text: 'The chain changed: 3 blocks from block 496 on gave way to a branch with more work.', event: true };
  const fine = { details: [], short: 'block 501, 3 other nodes' };
  // All fine, and it was fine before: nothing.
  assert.deepEqual(pushesFor(fine, null, { now }), { pushes: [], alarm: null });
  // A problem starts.
  const start = pushesFor({ details: [late] }, null, { now, name: 'seed1' });
  assert.deepEqual(start.pushes, [{ title: 'seed1: 1 problem', text: late.text, priority: 'high', tags: 'warning' }]);
  assert.deepEqual(start.alarm, { since: now, last: now, kinds: ['late'] });
  // Five minutes later it is still there: the phone stays quiet.
  const quiet = pushesFor({ details: [{ ...late, text: 'No block for 50 minutes. The last one is block 500.' }] }, start.alarm, { now: now + 300 });
  assert.deepEqual(quiet.pushes, []);
  assert.deepEqual(quiet.alarm, start.alarm);
  // Another kind of problem joins: said at once.
  const more = pushesFor({ details: [late, few] }, quiet.alarm, { now: now + 600, name: 'seed1' });
  assert.equal(more.pushes[0].title, 'seed1: 2 problems');
  assert.equal(more.pushes[0].text, `${late.text}\n${few.text}`);
  assert.deepEqual(more.alarm, { since: now, last: now + 600, kinds: ['late', 'peers'] });
  // One of the two ends, the other stays: quiet. An hour after the last push: said again, with how long it has been.
  assert.deepEqual(pushesFor({ details: [late] }, more.alarm, { now: now + 900 }).pushes, []);
  const again = pushesFor({ details: [late] }, more.alarm, { now: now + 600 + 3600, name: 'seed1' });
  assert.equal(again.pushes[0].title, 'seed1: still 1 problem, for 70 minutes');
  assert.equal(pushesFor({ details: [late] }, more.alarm, { now: now + 600 + 1800, again: 30 }).pushes.length, 1);
  // Over: one push says so, and the next run is quiet.
  const over = pushesFor(fine, again.alarm, { now: now + 7200, name: 'seed1' });
  assert.deepEqual(over.pushes, [{ title: 'seed1: all fine again', text: 'All fine again: block 501, 3 other nodes. It lasted 2 hours.', priority: 'default', tags: 'white_check_mark' }]);
  assert.equal(over.alarm, null);
  // A chain change is pushed once, loudly, and opens no alarm that would have to end.
  const once = pushesFor({ details: [reorg], short: fine.short }, null, { now });
  assert.deepEqual(once.pushes, [{ title: 'Node check: 1 problem', text: reorg.text, priority: 'urgent', tags: 'rotating_light' }]);
  assert.equal(once.alarm, null);
  // With a standing problem beside it: two pushes, and a split is loud too.
  const both = pushesFor({ details: [reorg, { kind: 'split', text: 'split', event: false }] }, null, { now });
  assert.deepEqual(both.pushes.map(one => one.priority), ['urgent', 'urgent']);
  // No push names the network.
  for (const one of [...start.pushes, ...over.pushes, ...once.pushes]) assert.doesNotMatch(`${one.title} ${one.text}`, /nostra/i);
});

// A push service on this computer, for the tests: it keeps what it is sent.
async function pushService(t, port, answer = 200) {
  const got = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; }).on('end', () => {
      got.push({ method: request.method, path: request.url, title: request.headers.title, priority: request.headers.priority, tags: request.headers.tags, body });
      response.writeHead(answer).end('{}');
    });
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return got;
}

test('a push is one POST with the text as its body, and its address never shows in an error', async t => {
  const got = await pushService(t, 4389);
  await push('http://127.0.0.1:4389/a-secret-topic', { title: 'seed1: 1 problem – now', text: 'No block for 45 minutes.\nSecond line.', priority: 'high', tags: 'warning' });
  assert.deepEqual(got, [{ method: 'POST', path: '/a-secret-topic', title: 'seed1: 1 problem ? now', priority: 'high', tags: 'warning', body: 'No block for 45 minutes.\nSecond line.' }]);
  const failing = async (address, post) => push(address, { title: 't', text: 'x' }, post).then(() => assert.fail('it should fail'), error => error.message);
  // Only over https, unless it is this computer.
  assert.match(await failing('http://push.example.org/a-secret-topic'), /must start with https:\/\//);
  assert.match(await failing('not an address'), /not an address/);
  for (const message of [
    await failing('http://127.0.0.1:4390/a-secret-topic'), // nobody there
    await failing('https://push.example.org/a-secret-topic', async () => ({ ok: false, status: 429 })),
    await failing('https://push.example.org/a-secret-topic', async () => { throw new TypeError('fetch failed: https://push.example.org/a-secret-topic'); }),
  ]) {
    assert.doesNotMatch(message, /a-secret-topic|example\.org/);
    assert.match(message, /^The push service (doesn't answer|answered 429)/);
  }
});

test('check.js run as a command pushes once for a node that is down, and once when it is back', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const got = await pushService(t, 4389);
  const running = [];
  t.after(async () => {
    for (const node of running) await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const state = join(folder, 'check.json');
  const command = (...options) => new Promise(resolve => {
    execFile(process.execPath, [join(import.meta.dirname, '..', 'check.js'), '--state', state, '--name', 'seed1', ...options], { env: { ...process.env, NOSTRA_ALARM_URL: 'http://127.0.0.1:4389/a-secret-topic' } }, (error, stdout) => resolve({ code: error?.code ?? 0, out: stdout }));
  });
  // Nothing answers on the port.
  const down = await command('--network', 'instant', '--api', '4387');
  assert.equal(down.code, 1);
  assert.match(down.out, /^PROBLEM: The node doesn't answer at http:\/\/127\.0\.0\.1:4387\/api\.\n$/);
  assert.doesNotMatch(down.out, /a-secret-topic/);
  assert.equal(got.length, 1);
  assert.equal(got[0].title, 'seed1: 1 problem');
  assert.equal((await command('--network', 'instant', '--api', '4387')).code, 1);
  assert.equal(got.length, 1, 'the second run stays quiet');
  // The node comes up, with another node to talk to, and has caught up.
  const node = await startNode({ network, folder: join(folder, 'node'), port: 4386, api: 4387 });
  running.push(node);
  const other = await startNode({ network, folder: join(folder, 'other'), port: 4388, peers: [4386], retry: 100 });
  running.push(other);
  mineMany(node.chain, 3);
  await until(() => node.chain.synced() && other.chain.tip.id === node.chain.tip.id);
  // Asked for the wrong network: the port is another network's. A new kind of problem, so it is pushed.
  const wrong = await command('--network', 'rehearsal', '--api', '4387');
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /is on nostra-instant, not on nostra-rehearsal-1/);
  assert.equal(got.length, 2);
  assert.equal(got[1].priority, 'urgent');
  // Asked for the right one: all fine, and the phone is told that it is over.
  const fine = await command('--network', 'instant', '--api', '4387');
  assert.equal(fine.code, 0);
  assert.match(fine.out, /^All fine: nostra-instant, block 3, 1 other node\.\n$/);
  assert.equal(got.length, 3);
  assert.equal(got[2].title, 'seed1: all fine again');
  assert.match(got[2].body, /^All fine again: block 3, 1 other node\. It lasted \d+ minutes?\.$/);
  assert.equal((await command('--network', 'instant', '--api', '4387')).code, 0);
  assert.equal(got.length, 3);
  // Each network's own port is the default: the rehearsal's is 4260, where nothing runs here.
  assert.match((await command('--network', 'rehearsal')).out, /doesn't answer at http:\/\/127\.0\.0\.1:4260\/api/);
  assert.match((await command('--network', 'nowhere')).out, /^--network can be testnet, local, instant, rehearsal/);
  // The test push.
  const test = await command('--push-test');
  assert.match(test.out, /^The test push was sent\./);
  assert.equal(got.at(-1).title, 'seed1: test');
});
