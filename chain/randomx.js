// RandomX, the proof of work from a network's switch height on (rules.js `randomx`). Below it, blocks stay scrypt (block.js).
// The hashing is tevador's RandomX v1.2.1 (BSD-3-Clause), in a small native addon of this release, one file for each system:
// native/nostra-randomx-<platform>-<arch>.node, built from native/nostra_randomx.cpp. Not part of any rule: the rule is the hash.
//
// The key (RandomX's seed) for block h is the id of the block at keyHeight(h): it changes every 2,048 blocks, and is fixed
// 64 blocks before it is used, so no miner chooses it.
import { createRequire } from 'node:module';
import { toNumber } from './bytes.js';

export const KEY_EVERY = 2048;
export const KEY_LAG = 64;
export const keyHeight = height => (height <= KEY_EVERY + KEY_LAG ? 0 : Math.floor((height - KEY_LAG - 1) / KEY_EVERY) * KEY_EVERY);

const require = createRequire(import.meta.url);
let addon;
export function randomx() {
  if (addon) return addon;
  const file = `./native/nostra-randomx-${process.platform}-${process.arch}.node`;
  try {
    addon = require(file);
  } catch (error) {
    throw new Error(`RandomX isn't available for this system (${process.platform}-${process.arch}) in this release: ${error.message}`);
  }
  return addon;
}

// A block's work from the switch on: RandomX of its 117-byte header with the key, read as a 256-bit number (big-endian, as
// the scrypt hash is), in light mode: 256 MiB a key, about 25 ms a hash with the JIT.
export const randomxHash = (key, header) => toNumber(randomx().hash(key, header));
