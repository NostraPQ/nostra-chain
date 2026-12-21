import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { Chain } from '../chain.js';
import { Miner, linuxLeft, roomForTable } from '../miner.js';
import { randomxFrom } from '../rules.js';
import { Queue } from '../queue.js';
import { memoryStore, mineMany, network, newChain, person, until } from './helpers.js';
import { HEADER_SIZE, MINER_TAG, minerTagged } from '../block.js';
import { fromNumber } from '../bytes.js';

test('the miner finds blocks in its own thread and stops when asked', async () => {
  const chain = newChain();
  const miner = new Miner({ chain, queue: new Queue(chain), address: person('ana').address });
  chain.onChange = () => miner.update();
  await until(() => chain.tip.height >= 3);
  await miner.close();
  const { height } = chain.tip;
  assert.equal(chain.tip.miner, person('ana').address);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(chain.tip.height, height);
  // From 1.2.0 every block this miner finds carries its tag in the nonce (not a rule: any nonce is valid).
  for (let h = 1; h <= height; h++) assert.ok(minerTagged(chain.best[h].header), `block ${h}`);
});

test('1.2.0: the tag is bits 40-55 of the nonce; other nonces are not tagged, and the chain takes blocks either way', () => {
  const chain = newChain();
  const header = nonce => { const h = new Uint8Array(HEADER_SIZE); h.set(fromNumber(nonce, 8), HEADER_SIZE - 8); return h; };
  assert.equal(MINER_TAG, 0x4e12);
  assert.ok(minerTagged(header((3n << 56n) | (0x4e12n << 40n) | 0xff_ffff_ffffn)));
  assert.ok(!minerTagged(header(0x4e12n)));
  assert.ok(!minerTagged(header((0x4e13n << 40n))));
  assert.ok(!minerTagged(new Uint8Array(10)));
  mineMany(chain, 2); // the helpers' nonces start at 0: untagged, and taken as before
  assert.equal(chain.tip.height, 2);
  assert.ok(!minerTagged(chain.tip.header));
});

// "Best try": each thread reports its closest try whenever it gets closer, from the first try on, and every near-miss (a
// try within 1,000 times the target, worth at least 0.1% of a block). The miner keeps the closest try and the count of
// near-misses since 00:00 UTC. Nothing is sent anywhere.
async function thread(target, done) {
  const job = new Int32Array(new SharedArrayBuffer(4));
  const tries = new BigInt64Array(new SharedArrayBuffer(8));
  const worker = new Worker(new URL('../miner-thread.js', import.meta.url), { workerData: { job, tries, index: 0 } });
  const messages = [];
  const enough = new Promise(resolve => worker.on('message', message => {
    if (message.mode) return; // which way it mines (scrypt here), sent first
    messages.push(message);
    if (done(messages)) resolve();
  }));
  worker.postMessage({ job: 0, header: new Uint8Array(117), target });
  await enough;
  Atomics.add(job, 0, 1);
  await worker.terminate();
  return messages;
}

test('a mining thread reports its closest try from the first try on, and every near-miss', { timeout: 60_000 }, async () => {
  // A block in 10^12 tries: no near-miss here, but the closest try is reported at once and each report is closer.
  const closer = await thread(2n ** 256n / 10n ** 12n, messages => messages.length >= 3);
  assert.ok(closer.every(message => message.near === false && message.worth > 0 && message.worth < 0.1), JSON.stringify(closer));
  assert.ok(closer[1].worth > closer[0].worth && closer[2].worth > closer[1].worth, JSON.stringify(closer));
  // A block in 100,000 tries: a near-miss in about 100.
  const near = (await thread(2n ** 256n / 100_000n, messages => messages.some(message => message.near))).find(message => message.near);
  assert.ok(near.worth >= 0.1 && near.worth < 100, JSON.stringify(near));
});

test('the miner keeps the closest try and the near-misses of the day, in UTC', async () => {
  let now = Date.parse('2026-12-15T23:59:00Z');
  const chain = newChain();
  const miner = new Miner({ chain, queue: new Queue(chain), address: person('ana').address, threads: 0, now: () => now });
  assert.deepEqual(miner.best(), { day: '2026-12-15', closest: null, nearMisses: 0 });
  miner.tried(0.00012); // closer than anything before, but no near-miss
  assert.deepEqual(miner.best(), { day: '2026-12-15', closest: 0.00012, nearMisses: 0 });
  miner.tried(0.5, { near: true });
  miner.tried(14.6, { near: true });
  miner.tried(2, { near: true });
  miner.tried(0.03); // not closer: nothing changes
  assert.deepEqual(miner.best(), { day: '2026-12-15', closest: 14.6, nearMisses: 3 });
  miner.tried(130, { block: true }); // a block is the closest try, but no near-miss
  assert.deepEqual(miner.best(), { day: '2026-12-15', closest: 130, nearMisses: 3 });
  now = Date.parse('2026-12-16T00:00:01Z'); // a new day, in UTC
  assert.deepEqual(miner.best(), { day: '2026-12-16', closest: null, nearMisses: 0 });
  miner.tried(0.2, { near: true });
  assert.deepEqual(miner.best(), { day: '2026-12-16', closest: 0.2, nearMisses: 1 });
  await miner.close();
});

// From a network's RandomX switch on (rules.js `randomxFrom`), the miner's threads hash with RandomX and the key of the block
// they build on; the chain checks each block with RandomX. Light mode here: fast mode's 2 GB dataset is tested in the addon's tests.
test('past the RandomX switch the miner mines RandomX blocks the chain takes, and says which way it mines', { timeout: 120_000 }, async () => {
  const chain = new Chain({ network: { ...network, randomx: randomxFrom(3, 1n) }, store: memoryStore() });
  const miner = new Miner({ chain, queue: new Queue(chain), address: person('ana').address, fast: false });
  const said = []; // [the block it mines next, what it says right after taking the job]
  chain.onChange = () => { miner.update(); said.push([chain.tip.height + 1, miner.mode]); };
  await until(() => chain.tip.height >= 5);
  await miner.close();
  assert.equal(miner.mode, 'RandomX, light');
  // It says the job's work at once, before its threads have started on it (the screen shows it: screen.js).
  for (const [next, mode] of said) assert.equal(mode.split(',')[0], next >= 3 ? 'RandomX' : 'scrypt', `block ${next}: ${mode}`);
  assert.ok(said.some(([next]) => next < 3) && said.some(([next]) => next >= 3));
  assert.equal(chain.tip.miner, person('ana').address);
  for (let height = 3; height <= 5; height++) {
    const header = chain.blockBytes(chain.best[height]).subarray(0, 117);
    assert.ok(chain.workHash(header, height, chain.best[height - 1]) <= chain.network.randomx.start);
  }
});

test('(1.2.5) the big RandomX table is made only where there is room for it, also under a limit, and the miner says why not', { timeout: 120_000 }, async () => {
  const GB = 2 ** 30, MB = 2 ** 20;
  for (const [total, left, room] of [[16 * GB, 9 * GB, true], [8 * GB, 2800 * MB, true], [8 * GB, 2799 * MB, false], [3910 * MB, 3800 * MB, false], [2 * GB, 1.5 * GB, false], [64 * GB, 1.6 * GB, false]]) { // the last: a service limited to 2 GB
    assert.equal(roomForTable({ total, left }).room, room, `${total / GB} GB, ${left / GB} GB left`);
  }
  const chain = new Chain({ network: { ...network, randomx: randomxFrom(3, 1n) }, store: memoryStore() });
  const logs = []; let asked = 0;
  const miner = new Miner({ chain, queue: new Queue(chain), address: person('ana').address, log: line => logs.push(line), roomFor: () => { asked++; return roomForTable({ total: 64 * GB, left: 1.6 * GB }); } });
  chain.onChange = () => miner.update();
  assert.equal(asked, 0, 'below the switch nobody needs a table');
  await until(() => chain.tip.height >= 5);
  await miner.close();
  assert.equal(miner.mode, 'RandomX, light');
  assert.equal(asked, 1);
  assert.deepEqual(logs.filter(line => /small table/.test(line)), ['Mining RandomX with the small table (256 MB): only 1,638 MB of memory are left here. The big one makes a thread about six times as fast, and needs a computer with 4 GB and about 2.8 GB free. It looks again at the next start.']);
});

test('(1.2.5) what is left on Linux: what is really free, and every limit from the program\'s own group up', () => {
  const MB = 2 ** 20, G = '/sys/fs/cgroup', free = mb => `MemTotal:  8126464 kB\nMemFree:  102400 kB\nMemAvailable:  ${mb * 1024} kB\n`;
  const left = files => Math.round(linuxLeft(path => { if (path in files) return String(files[path]); throw new Error('ENOENT'); }) / MB);
  const size = mb => (mb === 'max' ? mb : mb * MB);
  // group: [memory.max, memory.current, file cache it can give back, memory.high], in MB
  const v2 = (at, groups, own = '0::/system.slice/nostra.service\n') => ({ '/proc/meminfo': free(at), '/proc/self/cgroup': own, ...Object.fromEntries(Object.entries(groups).flatMap(([group, [max, used, cache = 0, high = 'max']]) => [
    [`${G}${group}/memory.max`, size(max)], [`${G}${group}/memory.high`, size(high)], [`${G}${group}/memory.current`, size(used)], [`${G}${group}/memory.stat`, `anon 1\ninactive_file ${cache * MB}\nactive_file 5\n`]])) });
  const service = '/system.slice/nostra.service', slice = '/system.slice', docker = '/system.slice/docker-1.scope';
  for (const [what, files, mb] of [
    ['no limit: what the system can hand out, its file cache included, not only what is empty', v2(6000, {}), 6000],
    ['a service without a limit of its own', v2(6000, { [service]: ['max', 400], [slice]: ['max', 900] }), 6000],
    ['a limit with room, on a computer that is nearly full', v2(1000, { [service]: [3500, 430] }), 1000],
    ['a limit of 2 GB', v2(7000, { [service]: [2048, 430] }), 1618],
    ['the file cache inside a limit can be given back', v2(7000, { [service]: [3500, 760, 330] }), 3070],
    ['MemoryHigh', v2(7000, { [service]: ['max', 430, 0, 2048] }), 1618],
    ['a limit on the slice above', v2(6000, { [service]: ['max', 430], [slice]: [2048, 500] }), 1548],
    ['a container that sees its own group as the top', v2(9000, { '': [2048, 430] }, '0::/\n'), 1618],
    ['a container with the computer\'s name for its group, which it sees as the top', v2(9000, { '': [2048, 430] }, `0::${docker}\n`), 1618],
    ['a container that sees the computer\'s whole tree', v2(9000, { [docker]: [2048, 430] }, `0::${docker}\n`), 1618],
    ['over the limit already', v2(9000, { [service]: [400, 430] }), 0],
    ['the older kind of groups', { '/proc/meminfo': free(9000), '/proc/self/cgroup': '5:cpu,cpuacct:/x\n4:memory:/docker/1\n0::/x\n', [`${G}/memory/docker/1/memory.limit_in_bytes`]: 2048 * MB, [`${G}/memory/docker/1/memory.usage_in_bytes`]: 500 * MB,
      [`${G}/memory/docker/1/memory.stat`]: `inactive_file 1\ntotal_inactive_file ${70 * MB}\n`, [`${G}/memory/memory.limit_in_bytes`]: '9223372036854771712', [`${G}/memory/memory.usage_in_bytes`]: 900 * MB }, 1618],
    ['no groups to read', { '/proc/meminfo': free(3000) }, 3000],
  ]) assert.equal(left(files), mb, what);
  assert.ok(linuxLeft(() => { throw new Error('nothing can be read'); }) > 0, 'then what Node.js says');
});
