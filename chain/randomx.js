// RandomX, the proof of work from a network's switch height on (rules.js `randomx`). Below it, blocks stay scrypt (block.js).
// The hashing is tevador's RandomX v1.2.1 (BSD-3-Clause), in a small native addon of this release, one file for each system:
// native/nostra-randomx-<platform>-<arch>.node, built from native/nostra_randomx.cpp. Not part of any rule: the rule is the hash.
//
// The key (RandomX's seed) for block h is the id of the block at keyHeight(h): it changes every 2,048 blocks, and is fixed
// 64 blocks before it is used, so no miner chooses it.
import { spawnSync } from 'node:child_process';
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

// Why this system can't hash RandomX with this release, or null (1.2.4: checked at start-up, not first at
// the switch). Only loads the addon: hashing would build a 256 MiB cache.
// `hash`: also hash RandomX's own test vector (a 256 MiB cache, about half a second, kept in one of the addon's two places): a
// host where the addon loads but can't run (no JIT, for one) is found at start too (1.2.4). A miner asks for it.
export const TEST_VECTOR = { key: 'test key 000', input: 'This is a test', hash: '639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f' };
export function randomxProblem({ hash = false } = {}) {
  try {
    const rx = randomx();
    if (!hash) return null;
    const text = value => new TextEncoder().encode(value);
    const got = Buffer.from(sized(rx.hash(text(TEST_VECTOR.key), text(TEST_VECTOR.input)))).toString('hex');
    return got === TEST_VECTOR.hash ? null : `RandomX on this system gives a wrong result for its own test vector (${got.slice(0, 16)}…).`;
  } catch (error) {
    return error.message;
  }
}

// The same check with the hash, in a short process of its own (1.2.7): for a node that doesn't mine, so the test's 256 MiB
// cache is gone again before the node starts, and a system where the hash crashes is found too.
export function randomxProblemApart(module = import.meta.url) {
  const code = `import(${JSON.stringify(module)}).then(m => process.stdout.write(JSON.stringify([m.randomxProblem({ hash: true })])))`;
  let run;
  try {
    run = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    return JSON.parse(run.stdout)[0];
  } catch (error) {
    return `RandomX could not run its test on this system (${run ? run.error?.code ?? run.signal ?? `exit ${run.status}` : error.code ?? error.message}). Too little free memory is one cause: it needs about 300 MB.`;
  }
}

// A RandomX result is 32 bytes. Anything else is refused: an empty or short one would read as a tiny number, and a tiny
// number passes any target (1.2.4).
export function sized(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error(`RandomX gave ${bytes?.length ?? 'no'} bytes instead of 32.`);
  return bytes;
}

// A block's work from the switch on: RandomX of its 117-byte header with the key, read as a 256-bit number (big-endian, as
// the scrypt hash is), in light mode: 256 MiB a key, about 25 ms a hash with the JIT.
export const randomxHash = (key, header) => toNumber(sized(randomx().hash(key, header)));
