// 1.2.3: Season 1 bug reports on the API. B3 (19 Dec): a website made to point at 127.0.0.1 (DNS rebinding) could read the
// local API, because the node didn't look at the Host header. Galadriel (19 Dec): /api/charts?span=week answered the day.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { hostAllowed } from '../api.js';
import { startNode } from '../node.js';
import { Stats } from '../stats.js';
import { freePort, mineMany, network } from './helpers.js';

async function api(t, options) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network, folder, port: await freePort(), api: port, ...options });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  // node:http, since fetch doesn't let a program choose the Host header.
  const get = (path, host) => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: `/api${path}`, headers: host === undefined ? {} : { host } }, response => {
      let body = '';
      response.on('data', part => { body += part; }).on('end', () => resolve({ code: response.statusCode, body: JSON.parse(body) }));
    }).on('error', reject).end();
  });
  return { node, get, port };
}

test('(1.2.3, B3) only this computer\'s names reach the API, and the --site\'s; behind a web server (--trust-proxy) any', async t => {
  assert.equal(hostAllowed('localhost:4201'), true);
  assert.equal(hostAllowed('127.0.0.1:4201'), true);
  assert.equal(hostAllowed('[::1]:4201'), true);
  assert.equal(hostAllowed('wallet.localhost'), true);
  assert.equal(hostAllowed(undefined), true, 'old programs send none');
  assert.equal(hostAllowed('evil.example:4201'), false);
  assert.equal(hostAllowed('localhost.evil.example'), false);
  assert.equal(hostAllowed('127.0.0.1.evil.example'), false);
  assert.equal(hostAllowed('wallet.nostra.sh', 'https://wallet.nostra.sh'), true);
  assert.equal(hostAllowed('nostra.sh', 'https://wallet.nostra.sh'), false);

  const { get, port } = await api(t);
  assert.equal((await get('/status', `127.0.0.1:${port}`)).code, 200);
  assert.equal((await get('/status', `localhost:${port}`)).code, 200);
  const rebound = await get('/status', `evil.example:${port}`);
  assert.equal(rebound.code, 421);
  assert.match(rebound.body.error, /answers only to localhost/);
  assert.equal(rebound.body.key, undefined, 'nothing about the node');
  assert.equal((await get(`/accounts/0x${'00'.repeat(20)}`, 'evil.example')).code, 421);

  const proxied = await api(t, { trustProxy: true });
  assert.equal((await proxied.get('/status', 'explorer.example')).code, 200, 'a web server in front passes the visitor\'s Host');
});

test('(1.2.3) /api/charts takes the span after the path or as ?span=', async t => {
  // Which span the charts are made for (on a fresh test chain day and week can look the same).
  const asked = [];
  const real = Stats.prototype.charts;
  Stats.prototype.charts = function (span) { asked.push(span); return real.call(this, span); };
  t.after(() => { Stats.prototype.charts = real; });
  const { node, get } = await api(t);
  mineMany(node.chain, 3);
  const local = `127.0.0.1`;
  const day = await get('/charts', local), week = await get('/charts?span=week', local), all = await get('/charts?span=all', local);
  assert.equal(day.code, 200);
  assert.deepEqual(week.body, (await get('/charts/week', local)).body, '?span=week is /charts/week');
  assert.deepEqual(all.body, (await get('/charts/all', local)).body);
  assert.deepEqual(asked, ['day', 'week', 'all', 'week', 'all'], 'and not the day');
  assert.equal((await get('/charts?span=year', local)).code, 404);
});
