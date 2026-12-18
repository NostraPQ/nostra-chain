// One mining thread: tries numbers until a block has enough work or there's a newer job.
import { parentPort, workerData } from 'node:worker_threads';
import { MINER_TAG, powHash } from './block.js';
import { fromNumber, toNumber } from './bytes.js';
import { NEAR, tryWorth } from './odds.js';
import { randomx } from './randomx.js';

parentPort.on('message', ({ job, header, target, key = null, fast = false, threads = 1 }) => {
  // Past the RandomX switch (`key` set: randomx.js): fast mode on the shared dataset if this computer has the memory (the first
  // thread builds it, the others wait for it), else light mode. Below it, scrypt.
  let work = powHash;
  if (key) {
    const rx = randomx();
    let mode = 'RandomX, light';
    if (fast) {
      try {
        rx.mineSetup(key, threads);
        mode = 'RandomX, fast';
      } catch {} // not enough memory: light mode
    }
    work = mode === 'RandomX, fast' ? bytes => toNumber(rx.mineHash(key, bytes)) : bytes => toNumber(rx.hash(key, bytes));
    parentPort.postMessage({ mode });
  } else parentPort.postMessage({ mode: 'scrypt' });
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
  for (let nonce = (BigInt(workerData.index) << 56n) | (BigInt(MINER_TAG) << 40n) | (random[0] & 0xff_ffff_ffffn); Atomics.load(workerData.job, 0) === job; nonce++) {
    header.set(fromNumber(nonce, 8), header.length - 8);
    if (workerData.tries) Atomics.add(workerData.tries, 0, 1n);
    const hash = work(header);
    if (hash <= target) {
      parentPort.postMessage({ job, header, worth: tryWorth(target, hash) });
      return;
    }
    if (hash < lowest || hash <= near) {
      if (hash < lowest) lowest = hash;
      parentPort.postMessage({ worth: tryWorth(target, hash), near: hash <= near });
    }
  }
});
