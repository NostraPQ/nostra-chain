// Node one's stall (15 Dec 2026): a new node on a slow processor, with many other nodes and a miner on, checked the
// same headers again for every node, read nothing more from a node while it checked that node's headers, dropped
// each one as silent, and never got past one batch. Here: ten stand-in nodes with the same chain, a header check made
// slow on purpose, a short silence limit, and a miner. The node must get the whole chain, check each header about once,
// and mine nothing before it has the chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber, toHex, toNumber } from '../bytes.js';
import { Chain } from '../chain.js';
import { startNode } from '../node.js';
import { encodeMessage, TYPES } from '../peers.js';
import { freePort, mine, network, newChain, person, until } from './helpers.js';

const BLOCKS = 120, NODES = 10, SLOW = 8; // blocks to catch up with, stand-in nodes, milliseconds for one header check

// A stand-in for an honest node with `source`'s chain: it answers headers and blocks, and says its tip often, as a
// real node does, so it is never really silent.
async function standIn(source, port) {
  const blocks = new Map(source.best.slice(1).map(entry => [entry.id, source.blockBytes(entry)]));
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket.on('error', () => {}));
    const tip = encodeMessage(TYPES.tip, fromNumber(source.tip.work, 32));
    const timer = setInterval(() => socket.writable && socket.write(tip), 200);
    socket.on('close', () => clearInterval(timer));
    socket.write(encodeMessage(TYPES.hello, concat(fromHex(network.genesis), fromNumber(source.tip.work, 32), new Uint8Array(8))));
    let buffer = Buffer.alloc(0);
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 5 && buffer.length >= 5 + Number(toNumber(buffer.subarray(1, 5)))) {
        const type = buffer[0], size = Number(toNumber(buffer.subarray(1, 5))), body = buffer.subarray(5, 5 + size);
        buffer = buffer.subarray(5 + size);
        if (type === TYPES.getHeaders) {
          let from = 0;
          for (let at = 0; at < body.length; at += 32) {
            const entry = source.entries.get(toHex(body.subarray(at, at + 32)));
            if (entry) { from = entry.height; break; }
          }
          socket.write(encodeMessage(TYPES.headers, concat(...source.best.slice(from + 1, from + 501).map(entry => entry.header))));
        }
        if (type === TYPES.getBlock) socket.write(encodeMessage(TYPES.block, blocks.get(toHex(body)) ?? new Uint8Array(0)));
      }
    });
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  };
}

test("a slow node with many peers and a miner gets the whole chain, checks each header about once, and mines nothing before it has it", async t => {
  // Blocks a minute apart, ending now: the difficulty stays where it starts, as on a network with its usual block time.
  const source = newChain();
  const start = Math.floor(Date.now() / 1000) - BLOCKS * 60;
  for (let i = 1; i <= BLOCKS; i++) mine(source, { time: start + i * 60 });
  const ports = await Promise.all(Array.from({ length: NODES }, () => freePort()));
  const closers = await Promise.all(ports.map(port => standIn(source, port)));

  // A slow processor: every header check (one scrypt in real life) takes SLOW milliseconds of the main thread.
  const check = Chain.prototype.checkHeader;
  let checks = 0;
  Chain.prototype.checkHeader = function (...args) {
    checks++;
    for (const end = Date.now() + SLOW; Date.now() < end;);
    return check.apply(this, args);
  };
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const lines = [];
  const me = person('stalled miner').address;
  // A public network's rule: mining waits while the node has no other node (and in 1.1.0, while it loads the chain).
  // A silence limit of 0.9 s (keepalive 300 ms) stands for the 90 s of a real node with a hundred times slower checks.
  const node = await startNode({
    network: { ...network, pauseAlone: true }, folder, port: await freePort(), peers: ports, retry: 100,
    keepalive: 300, patience: 3000, mine: me, threads: 1, log: line => lines.push(line),
  });
  t.after(async () => {
    Chain.prototype.checkHeader = check;
    await node.close();
    await Promise.all(closers.map(close => close()));
    rmSync(folder, { recursive: true, force: true });
  });

  const has = () => node.chain.isBest(node.chain.entries.get(source.tip.id) ?? { height: -1 });
  await until(has, 40);
  const mineBefore = node.chain.best.slice(1, BLOCKS + 1).filter(entry => entry.miner === me).length;
  assert.equal(mineBefore, 0, 'no block of its own among the blocks it caught up with');
  assert.ok(!lines.some(line => /on an old tip while syncing/.test(line)), lines.join('\n'));
  // Each header is checked once as a header and once with its block. Without the kept checks, ten nodes cost ten times that.
  assert.ok(checks <= 2.5 * BLOCKS, `${checks} header checks for ${BLOCKS} blocks`);
  // It mines once it has the chain.
  await until(() => node.chain.tip.height > BLOCKS && node.chain.tip.miner === me, 20);
});
