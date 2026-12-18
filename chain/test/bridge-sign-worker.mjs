// Signs one message with one signer's two keys, in a worker thread: SLH-DSA-128s signing takes about 2 seconds.
import { parentPort } from 'node:worker_threads';
import { ml_dsa65, slh_dsa_sha2_128s } from '../bridge-deps.js';

parentPort.on('message', ({ id, message, lattice, hash }) => {
  try {
    parentPort.postMessage({ id, lattice: ml_dsa65.sign(message, lattice), hash: slh_dsa_sha2_128s.sign(message, hash) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
