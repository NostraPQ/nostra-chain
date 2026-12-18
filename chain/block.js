// A block: its one valid byte form, its id and its mining check. The payments come right after the header,
// one after another. Each starts with its version, which sets its size.
//
//   version 1 | height 4 | previous 32 | payments 32 | miner 32 | time 8 | nonce 8
import { createHash, scryptSync } from 'node:crypto';
import { decodeAddress, encodeAddress } from './address.js';
import { concat, fromHex, fromNumber, text, toHex, toNumber } from './bytes.js';
import { decodePayments, sizeAt } from './payment.js';
import { Refused } from './refused.js';
import { genesisOf, maxBlockSizeOf, SCRYPT } from './rules.js';

const VERSION = 1;
export const HEADER_SIZE = 117;
// From 1.2.0 (not a rule): this release's miner sets bits 40-55 of the nonce to this tag, so the share of blocks mined with
// 1.2.0 can be counted before the bridge opens. Any block is valid with any nonce; an older miner matches by chance once in
// 65,536 blocks. The nonce is the header's last 8 bytes, big-endian: the tag is bytes 110 and 111.
export const MINER_TAG = 0x4e12;
export const minerTagged = header => header?.length === HEADER_SIZE && ((header[110] << 8) | header[111]) === MINER_TAG;

const hash = (label, bytes) => createHash('sha256').update(label).update(bytes).digest('hex');
export const blockId = header => hash('Nostra block v1\n', header);
export const genesisId = network => genesisOf(network); // see genesisFor in rules.js
// Covers every byte of the payments, signatures too.
export const paymentsHash = body => hash('Nostra block payments v1\n', body);
export const powHash = header => toNumber(scryptSync(header, header, 32, SCRYPT));

export const encodeHeader = ({ height, previous, payments, miner, time, nonce }) => concat(
  fromNumber(VERSION, 1), fromNumber(height, 4), fromHex(previous, 32), fromHex(payments, 32),
  decodeAddress(miner), fromNumber(time, 8), fromNumber(nonce, 8),
);

export function decodeHeader(bytes) {
  if (bytes.length !== HEADER_SIZE) throw new Refused('This block header has the wrong size.', { cheat: true });
  if (bytes[0] !== VERSION) throw new Refused('This block has an unknown version.', { cheat: true });
  const time = toNumber(bytes.subarray(101, 109));
  if (time > BigInt(Number.MAX_SAFE_INTEGER)) throw new Refused("This block's time is impossible.", { cheat: true });
  return {
    id: blockId(bytes),
    header: Uint8Array.from(bytes), // a copy, so keeping the header doesn't keep the whole block in memory
    height: Number(toNumber(bytes.subarray(1, 5))),
    previous: toHex(bytes.subarray(5, 37)),
    payments: toHex(bytes.subarray(37, 69)),
    miner: encodeAddress(bytes.subarray(69, 101)),
    time: Number(time),
  };
}

// True if the payments, each sized by its version byte, fill the body exactly.
function fits(body, network) {
  let at = 0;
  while (at < body.length) at += sizeAt(body, at, network) ?? Infinity;
  return at === body.length;
}

// Checks the size and that the payments belong to this header, before reading each payment.
export function decodeBlock(bytes, network) {
  const body = bytes.subarray(HEADER_SIZE);
  if (bytes.length < HEADER_SIZE || bytes.length > maxBlockSizeOf(network) || !fits(body, network)) {
    throw new Refused('This block has the wrong size.', { cheat: true });
  }
  const header = decodeHeader(bytes.subarray(0, HEADER_SIZE));
  if (paymentsHash(body) !== header.payments) throw new Refused("This block's payments don't match its header.", { cheat: true });
  return { ...header, payments: decodePayments(body, network) };
}
