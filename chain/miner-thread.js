// One mining thread: tries numbers until a block has enough work or there's a newer job.
import { parentPort, workerData } from 'node:worker_threads';
import { MINER_TAG, powHash } from './block.js';
import { fromNumber, toNumber } from './bytes.js';
import { NEAR, tryWorth } from './odds.js';
import { randomx, sized } from './randomx.js';

// One job, until a block is found or a newer job comes. Exported, with the addon, the shared numbers and the messages passed in,
// so a test can give it an addon that fails the way a real one does at a key change (1.2.4); the worker passes its own.
export function mineJob({ job, header, target, key = null, fast = false, threads = 1 }, { data = workerData, post = message => parentPort.postMessage(message), rx: addon = randomx } = {}) {
  // Past the RandomX switch (`key` set: randomx.js): fast mode on the shared dataset if this computer has the memory (the first
  // thread builds it, the others wait for it), else light mode. Below it, scrypt.
  let work = powHash, light = null;
  const stale = () => Atomics.load(data.job, 0) !== job;
  if (key) {
    const rx = addon();
    let mode = 'RandomX, light';
    light = bytes => toNumber(sized(rx.hash(key, bytes)));
    // A job that is already old must not build the shared dataset for its key: a newer job may need another (1.2.4).
    if (stale()) return;
    if (fast) {
      try {
        rx.mineSetup(key, threads);
        mode = 'RandomX, fast';
      } catch {} // not enough memory: light mode
      if (stale()) return; // a newer job came while this one waited for the dataset (1.2.4)
    }
    work = mode === 'RandomX, fast' ? bytes => toNumber(sized(rx.mineHash(key, bytes))) : light;
    post({ mode });
  } else post({ mode: 'scrypt' });
  // For "best try" (odds.js): this job's closest try, reported whenever a try comes closer (about ln(tries) times a job),
  // and every near-miss, a try worth at least 0.1% of a block.
  const near = target * NEAR;
  let lowest = 2n ** 256n;
  // Each thread starts far away from the others, and at a random place: nodes that mine to the same address build the
  // same block, and without this they would try the same numbers in the same order and find the same blocks.
  const random = new BigUint64Array(1);
  crypto.getRandomValues(random);
  // From 1.2.0 bits 40-55 carry MINER_TAG (block.js), and the random start is 40 bits: 2^40 tries a job before it could reach
  // the tag, far more than any computer makes in a block's time.
  for (let nonce = (BigInt(data.index) << 56n) | (BigInt(MINER_TAG) << 40n) | (random[0] & 0xff_ffff_ffffn); Atomics.load(data.job, 0) === job; nonce++) {
    header.set(fromNumber(nonce, 8), header.length - 8);
    if (data.tries) Atomics.add(data.tries, 0, 1n);
    let hash;
    try {
      hash = work(header);
    } catch (error) {
      // From 1.2.4: at a key change another thread can build the shared dataset for the newer job's key
      // while this one still hashes, and the addon then says the dataset is for another key. Before, that error ended the
      // node. Now an old job just stops; a current one goes on in light mode.
      if (stale()) return;
      if (!light || work === light) throw error;
      work = light;
      post({ mode: 'RandomX, light' });
      continue;
    }
    if (hash <= target) {
      post({ job, header, worth: tryWorth(target, hash) });
      return;
    }
    if (hash < lowest || hash <= near) {
      if (hash < lowest) lowest = hash;
      post({ worth: tryWorth(target, hash), near: hash <= near });
    }
  }
}

parentPort?.on('message', message => mineJob(message));
