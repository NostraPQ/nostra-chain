import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { concat } from '../bytes.js';
import { startNode } from '../node.js';
import { encodeMessage, TYPES } from '../peers.js';
import { freePort, network, until } from './helpers.js';

// Report I5 (Indrajuni): a greeting's last 8 bytes say who a node is, but nothing proves them. Whoever answers a dial can
// send this node's own bytes back. Before 1.0.2 that deleted the address from the ones the node dials, a seed too, until a
// restart. Now it only closes that connection, and the address waits a while before the next dial: long enough that a
// node listed among its own seeds doesn't keep dialling itself, short enough that an echo can't cut it off for good.
test('a dial answered with this node\'s own greeting closes, and the address is dialled again after the wait', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let answered = 0;
  const echo = createServer(socket => {
    answered++;
    socket.on('error', () => {});
    let data = Buffer.alloc(0);
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      if (data.length < 5 + 72) return;
      const theirs = data.subarray(5, 5 + 72); // its greeting: genesis 32 | work 32 | mark, level, random 8
      socket.write(encodeMessage(TYPES.hello, concat(theirs.subarray(0, 32), new Uint8Array(32), theirs.subarray(64))));
      data = Buffer.alloc(0);
    });
  });
  await new Promise(done => echo.listen(0, '127.0.0.1', done));
  t.after(() => echo.close());
  const target = `127.0.0.1:${echo.address().port}`;
  const node = await startNode({ network, folder: join(root, 'a'), port: await freePort(), peers: [target], retry: 50, selfWait: 1500 });
  t.after(() => node.close());

  await until(() => answered >= 1);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(answered, 1, 'not dialled again at once: it waits');
  assert.ok(node.peers.dials.has(target), 'the address stays one this node dials');
  await until(() => answered >= 2, 5); // dialled again after the wait
  assert.equal(node.peers.count, 0);
});

test('a book address that answered with this node\'s own greeting stays out of the book only for a while', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const node = await startNode({ network, folder: join(root, 'a'), port: await freePort(), selfWait: 300 });
  t.after(() => node.close());
  const { peers } = node;
  peers.forget('203.0.113.9:4200', true); // what hello() does for a book address that echoed this node's greeting
  peers.know('203.0.113.9:4200', Date.now());
  assert.equal(peers.book.has('203.0.113.9:4200'), false);
  await new Promise(resolve => setTimeout(resolve, 400));
  peers.know('203.0.113.9:4200', Date.now());
  assert.equal(peers.book.has('203.0.113.9:4200'), true);
});
