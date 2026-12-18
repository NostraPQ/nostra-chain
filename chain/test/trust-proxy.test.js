// --trust-proxy (outside report, 15 Dec 2026): X-Forwarded-For names a visitor only when the operator says a web server
// on this computer writes it. Without that, anything that reaches the API could write any address there and get a fresh
// limit every time, so every request counts as this computer's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { visitor } from '../limits.js';
import { startNode } from '../node.js';
import { freePort, network } from './helpers.js';

test('X-Forwarded-For counts only with trustProxy, and then only its last entry', () => {
  const request = { headers: { 'x-forwarded-for': '9.9.9.9, 1.2.3.4' } };
  assert.equal(visitor(request), 'visitor on this computer', 'off by default');
  assert.equal(visitor(request, true), 'visitor 1.2.3.4', 'what the visitor wrote in front is not trusted');
  assert.equal(visitor({ headers: {} }, true), 'visitor on this computer');
  assert.equal(visitor({ headers: { 'x-forwarded-for': 'not an address' } }, true), 'visitor on this computer');
});

async function api(t, options) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network, folder, port: await freePort(), api: port, ...options });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  // `GET /api/miners` allows 60 a minute for one visitor.
  return ip => fetch(`http://127.0.0.1:${port}/api/miners?from=0&to=1`, { headers: { 'x-forwarded-for': ip } }).then(response => response.status);
}

test('without --trust-proxy, two made-up addresses share one limit', async t => {
  const ask = await api(t);
  const codes = [];
  for (let i = 0; i < 61; i++) codes.push(await ask(i % 2 ? '1.1.1.1' : '2.2.2.2'));
  assert.ok(codes.slice(0, 60).every(code => code === 200), codes.join(' '));
  assert.equal(codes[60], 429, 'the 61st in a minute, whatever address it wrote');
});

test('with --trust-proxy, each address the web server writes has a limit of its own', async t => {
  const ask = await api(t, { trustProxy: true });
  for (let i = 0; i < 60; i++) assert.equal(await ask('1.1.1.1'), 200);
  assert.equal(await ask('1.1.1.1'), 429);
  assert.equal(await ask('2.2.2.2'), 200, 'another visitor still gets in');
});
