// Two nodes that dial each other at the same moment (found by GitHub's first Linux run, 14 Dec 2026). Each found the other's
// link and closed its own, so both links closed, and they tried again only ten minutes later. Now only the node with the
// higher greeting number closes its link: exactly one link stays, whichever greeting arrives first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { startNode } from '../node.js';
import { freePort, network, until } from './helpers.js';

const ROUNDS = 50;

test(`two nodes that dial each other at once, from their books, keep exactly one link (${ROUNDS} times, with and without a delay)`, async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const [pa, pb] = [await freePort(), await freePort()];
  const a = await startNode({ network, folder: join(root, 'a'), port: pa, peers: [], retry: 100 });
  const b = await startNode({ network, folder: join(root, 'b'), port: pb, peers: [], retry: 100 });
  t.after(async () => {
    await a.close();
    await b.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ready = node => [...node.peers.connections].filter(peer => peer.ready).length;
  const delays = [0, 0, 0, 1, 3, 10, 30];
  for (let round = 0; round < ROUNDS; round++) {
    const delay = delays[round % delays.length], [first, second] = round % 2 ? [[b, pa], [a, pb]] : [[a, pb], [b, pa]];
    first[0].peers.dial(`127.0.0.1:${first[1]}`, { once: true });
    if (delay) await wait(delay);
    second[0].peers.dial(`127.0.0.1:${second[1]}`, { once: true });
    await until(() => ready(a) >= 1 && ready(b) >= 1, 10);
    await wait(300); // a link that is to close has closed by now
    assert.equal(ready(a), 1, `round ${round} (delay ${delay} ms): ${ready(a)} links on one side`);
    assert.equal(ready(b), 1, `round ${round} (delay ${delay} ms): ${ready(b)} links on the other side`);
    for (const node of [a, b]) for (const peer of node.peers.connections) peer.socket.destroy();
    await until(() => a.peers.connections.size === 0 && b.peers.connections.size === 0);
  }
});
