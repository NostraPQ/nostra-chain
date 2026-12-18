// POST routes and the content type (outside report, 14 Dec 2026). A page in someone's browser can send a POST to a node on
// that computer without asking first, as plain text or a form. Such a request is refused before it reaches the route
// and before it counts against the owner's own limit. Programs that aren't browsers send no Origin and work as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startNode } from '../node.js';
import { MAX_WORK_SENT } from '../work.js';
import { freePort, network, person } from './helpers.js';

const MAX_SENT = 60; // api.js: payments and key changes one visitor may send in a minute

async function api(t, options = {}) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const port = await freePort();
  const node = await startNode({ network, folder, port: await freePort(), api: port, ...options });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return (route, { type, origin, site, body = '{"payment":"00"}' } = {}) => fetch(`http://127.0.0.1:${port}/api/${route}`, {
    method: 'POST', body,
    headers: { ...(type && { 'content-type': type }), ...(origin && { origin }), ...(site && { 'sec-fetch-site': site }) },
  }).then(async response => ({ code: response.status, error: (await response.json()).error }));
}

for (const [route, most] of [['payments', MAX_SENT], ['keys', MAX_SENT], ['bridge', MAX_SENT], ['work', MAX_WORK_SENT]]) {
  test(`POST /api/${route}: a page's plain text or form is refused before the route and the limit; JSON and programs get through`, async t => {
    const post = await api(t);
    for (const type of ['text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', undefined]) {
      const answer = await post(route, { type, origin: 'https://another.example' });
      assert.equal(answer.code, 415, `${type}: ${answer.error}`);
      assert.match(answer.error, /Content-Type: application\/json/);
    }
    assert.equal((await post(route, { type: 'text/plain', site: 'cross-site' })).code, 415, 'Sec-Fetch-Site alone marks a browser too');
    // Far more refused requests than the limit allows: none of them counted.
    for (let i = 0; i < most + 5; i++) assert.equal((await post(route, { type: 'text/plain', origin: 'https://another.example' })).code, 415);
    const json = await post(route, { type: 'application/json', origin: 'https://another.example' });
    assert.notEqual(json.code, 415);
    assert.notEqual(json.code, 429, 'the owner still has every turn');
    // A program (no Origin, no Sec-Fetch-Site) reaches the route with or without a type, as before 1.0.2.
    for (const type of [undefined, 'text/plain']) {
      const answer = await post(route, { type });
      assert.ok(answer.code !== 415 && answer.code !== 429, `${type}: ${answer.code} ${answer.error}`);
    }
  });
}

test('POST /api/faucet wants JSON from everyone, and checks it before counting the turn', async t => {
  const post = await api(t, { faucet: person('tap').keys });
  for (let i = 0; i < 25; i++) {
    const answer = await post('faucet', { type: 'text/plain', body: '{"address":"0x00"}' });
    assert.equal(answer.code, 400);
    assert.match(answer.error, /Send JSON/);
  }
  const json = await post('faucet', { type: 'application/json', body: '{"address":"0x00"}' });
  assert.notEqual(json.code, 429, `${json.code} ${json.error}: the 20 turns of a minute are all still there`);
});
