// The highest block a node may say the chain is at, for the terminal wallet (wallet.js): a payment's last block comes
// from that height, so a node that made one up could get a payment signed that stays valid much longer than a day.
import { highestBelievable } from './rules.js';

// From 1.2.4 the bound starts at the newest checkpoint, a block whose height and time are known,
// instead of the network's start: 1.25 times the planned speed since then, plus a day of blocks. Counted from the start, the
// slack grew without end (3 to 4 days on mainnet in December, half a year after a year). Each release with a newer
// checkpoint moves the anchor. Both chains ran at 0.96 to 0.99 times the planned speed since theirs (20 Dec 2026).
// 1.2.8: mainnet's anchor moves from block 5,820 to the new checkpoint 25,640 (mined 1 Jan 2027, 08:47:31 UTC; read from
// explorer.nostra.sh/api/blocks/25640 and from a saved copy of the chain). Between the two, mainnet ran at 0.996 times the
// planned speed (19,820 blocks in 19,908 minutes).
export const ANCHORS = {
  'nostra-mainnet-1': { height: 25640, id: 'ac93b78c772fbbe475b884c06cbd1fa9a273b474f8da7d3f7d4d5455bacad28f', time: 1798793251 },
  'nostra-testnet-1': { height: 3350, id: '53320e4a8e2cab8d00beb46efc2071d8414e2b49c1edd3b339013b9051720723', time: 1796743916 },
};
export const ANCHOR_SPEED = 1.25;
// Where the chain should be by the clock at its planned speed since the newest checkpoint, plus a quarter of a day of
// blocks for a chain that runs ahead; null without an anchor. A payment's last block counts from no higher than this (1.2.4).
export function plannedHeight(network, now = Date.now() / 1000) {
  const anchor = ANCHORS[network.name];
  if (!anchor || network.checkpoints?.[anchor.height] !== anchor.id) return null;
  return anchor.height + Math.ceil(Math.max(0, now - anchor.time) / network.blockSeconds) + Math.ceil((6 * 60 * 60) / network.blockSeconds);
}
export function believableHeight(network, now = Date.now() / 1000) {
  const generous = highestBelievable(network, now), anchor = ANCHORS[network.name];
  if (!anchor || network.checkpoints?.[anchor.height] !== anchor.id) return generous;
  return Math.min(generous, anchor.height + Math.ceil((Math.max(0, now - anchor.time) / network.blockSeconds) * ANCHOR_SPEED) + Math.ceil((24 * 60 * 60) / network.blockSeconds));
}
