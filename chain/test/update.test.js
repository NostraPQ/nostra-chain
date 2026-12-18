// nostra update (from 1.2.1): a local server stands in for nostra.sh/releases, and a temporary folder for an installed home.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { compareVersions, sumOf, servicesOf, update } from '../update.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const roots = [];
const temp = () => { const dir = mkdtempSync(join(import.meta.dirname, '.tmp-update-')); roots.push(dir); return dir; };
after(() => roots.forEach(dir => rmSync(dir, { recursive: true, force: true })));

// A release archive like the real one: nostra-<v>/{nostra, chain/start.js, chain/package.json}.
function archive(version, { chainVersion = version } = {}) {
  const dir = temp();
  const top = join(dir, `nostra-${version}`);
  mkdirSync(join(top, 'chain'), { recursive: true });
  writeFileSync(join(top, 'nostra'), `#!/bin/sh\n# launcher ${version}\n`);
  writeFileSync(join(top, 'chain', 'start.js'), `// node ${version}\n`);
  writeFileSync(join(top, 'chain', 'package.json'), JSON.stringify({ version: chainVersion }));
  const file = join(dir, `nostra-${version}.tar.gz`);
  assert.equal(spawnSync('tar', ['-czf', file, '-C', dir, `nostra-${version}`]).status, 0);
  return readFileSync(file);
}

// An installed home at version 1.2.1, with a chain and a wallet that must never change.
function home() {
  const dir = temp();
  mkdirSync(join(dir, 'app', 'chain'), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'data', 'mainnet'), { recursive: true });
  writeFileSync(join(dir, 'app', 'nostra'), '#!/bin/sh\n# launcher 1.2.1\n');
  writeFileSync(join(dir, 'app', 'chain', 'start.js'), '// node 1.2.1\n');
  writeFileSync(join(dir, 'app', 'chain', 'package.json'), JSON.stringify({ version: '1.2.1' }));
  writeFileSync(join(dir, 'bin', 'nostra'), '#!/bin/sh\n# launcher 1.2.1\n');
  writeFileSync(join(dir, 'data', 'mainnet', 'blocks.dat'), 'the chain');
  writeFileSync(join(dir, 'wallet.json'), '{"the":"wallet"}');
  return dir;
}
// Every file under a folder, with its bytes, to show what changed and what didn't.
function snapshot(dir) {
  const out = {};
  const walk = d => { for (const name of readdirSync(d)) { const p = join(d, name); if (statSync(p).isDirectory()) walk(p); else out[relative(dir, p)] = readFileSync(p, 'utf8'); } };
  walk(dir);
  return out;
}

// The stand-in for nostra.sh/releases: files by name; `cut` sends half of a file and drops the connection.
async function server(files, { cut = null } = {}) {
  const asked = [];
  const http = createServer((request, response) => {
    const name = request.url.slice(1);
    asked.push(name);
    if (!(name in files)) { response.writeHead(404).end(); return; }
    const body = Buffer.from(files[name]);
    if (name === cut) {
      response.writeHead(200, { 'content-length': body.length });
      response.write(body.subarray(0, body.length >> 1), () => response.destroy());
      return;
    }
    response.writeHead(200, { 'content-length': body.length }).end(body);
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  after(() => http.close());
  return { base: `http://127.0.0.1:${http.address().port}`, asked };
}
const release = (version, bytes = archive(version)) => ({
  'LATEST-mainnet': `${version}\n`,
  'SHA256SUMS-mainnet': `${sha(bytes)}  nostra-${version}.tar.gz\n${'1'.repeat(64)}  nostra-1.2.1.tar.gz\n`,
  [`nostra-${version}.tar.gz`]: bytes,
});
const run = async (options) => {
  const lines = [];
  const code = await update({ version: '1.2.1', platform: 'linux', systemd: join(temp(), 'none'), log: line => lines.push(line), ...options });
  return { code, text: lines.join('\n') };
};

test('versions and sums: compared by number, one sum per archive', () => {
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1);
  assert.equal(compareVersions('1.2.1', '1.2.1'), 0);
  assert.equal(compareVersions('1.10.0', '2.0.0'), -1);
  assert.throws(() => compareVersions('1.2', '1.2.1'), /not a version/);
  const a = 'a'.repeat(64);
  assert.equal(sumOf(`${a}  nostra-1.2.2.tar.gz\n${'b'.repeat(64)}  nostra-1.2.2.zip\n`, 'nostra-1.2.2.tar.gz'), a);
  assert.equal(sumOf(`${a}  nostra-1.2.2.tar.gz\n${'c'.repeat(64)}  nostra-1.2.2.tar.gz\n`, 'nostra-1.2.2.tar.gz'), null, 'twice: refused');
  assert.equal(sumOf(`${a}  xnostra-1.2.2.tar.gz\n`, 'nostra-1.2.2.tar.gz'), null);
});

test('up to date: it says so and changes nothing', async () => {
  const where = home(); const before = snapshot(where);
  const { base, asked } = await server(release('1.2.1'));
  const { code, text } = await run({ base, home: where });
  assert.equal(code, 0);
  assert.match(text, /You run the newest: nostra 1\.2\.1\./);
  assert.deepEqual(asked, ['LATEST-mainnet']);
  assert.deepEqual(snapshot(where), before);
});

test('--check: says a newer version is out, downloads nothing else, changes nothing', async () => {
  const where = home(); const before = snapshot(where);
  const { base, asked } = await server(release('1.2.2'));
  const { code, text } = await run({ base, home: where, args: ['--check'] });
  assert.equal(code, 0);
  assert.match(text, /Nostra 1\.2\.2 is out\. You run 1\.2\.1\. Update with: nostra update/);
  assert.deepEqual(asked, ['LATEST-mainnet']);
  assert.deepEqual(snapshot(where), before);
});

test('newer available: it checks the sum, swaps the app and the launcher, keeps the chain and the wallet, and says how to restart', async () => {
  const where = home();
  const { base } = await server(release('1.2.2'));
  const systemd = temp();
  writeFileSync(join(systemd, 'nostra-mainnet.service'), `[Service]\nExecStart=${join(where, 'bin', 'nostra')} node --public\n`);
  writeFileSync(join(systemd, 'other.service'), '[Service]\nExecStart=/usr/bin/true\n');
  const { code, text } = await run({ base, home: where, systemd, root: false });
  assert.equal(code, 0, text);
  const after = snapshot(where);
  assert.equal(after['app/chain/start.js'], '// node 1.2.2\n');
  assert.equal(JSON.parse(after['app/chain/package.json']).version, '1.2.2');
  assert.equal(after['bin/nostra'], '#!/bin/sh\n# launcher 1.2.2\n');
  assert.equal(statSync(join(where, 'bin', 'nostra')).mode & 0o777, 0o755);
  assert.equal(after['data/mainnet/blocks.dat'], 'the chain');
  assert.equal(after['wallet.json'], '{"the":"wallet"}');
  assert.deepEqual(readdirSync(where).sort(), ['app', 'bin', 'data', 'wallet.json'], 'no app.old, no work folder left');
  assert.match(text, /It matches the release\./);
  assert.match(text, /Updated to nostra 1\.2\.2 \(from 1\.2\.1\)\. Your chain and your wallet are kept\./);
  assert.match(text, /sudo systemctl restart nostra-mainnet\.service/);
  assert.doesNotMatch(text, /other\.service/);
  // As root, the restart line has no sudo; with no service, there is none.
  assert.deepEqual(servicesOf(where, systemd), ['nostra-mainnet.service']);
});

test('a bad sum is refused, and nothing changes', async () => {
  const where = home(); const before = snapshot(where);
  const files = release('1.2.2');
  files['nostra-1.2.2.tar.gz'] = archive('1.2.2', { chainVersion: '1.2.2' }).subarray(0, 50); // other bytes than the sum says
  const { base } = await server(files);
  const { code, text } = await run({ base, home: where });
  assert.equal(code, 1);
  assert.match(text, /That isn't the release's SHA-256 \([0-9a-f]{64}\), so nothing was changed\./);
  assert.deepEqual(snapshot(where), before);
  assert.deepEqual(readdirSync(where).sort(), ['app', 'bin', 'data', 'wallet.json']);
});

test('a download cut off halfway is refused, and nothing changes', async () => {
  const where = home(); const before = snapshot(where);
  const { base } = await server(release('1.2.2'), { cut: 'nostra-1.2.2.tar.gz' });
  const { code, text } = await run({ base, home: where });
  assert.equal(code, 1);
  assert.match(text, /The download of .*nostra-1\.2\.2\.tar\.gz was cut off\. Nothing was changed\./);
  assert.match(text, /Nothing was changed|nothing was changed/);
  assert.deepEqual(snapshot(where), before);
});

test('refused, changing nothing: no sum listed, an archive of another version, a LATEST that names no version, an unknown option, a copy not from the installer', async () => {
  const where = home(); const before = snapshot(where);
  const noSum = release('1.2.2'); noSum['SHA256SUMS-mainnet'] = `${'1'.repeat(64)}  nostra-1.2.1.tar.gz\n`;
  assert.match((await run({ base: (await server(noSum)).base, home: where })).text, /has no sum for nostra-1\.2\.2\.tar\.gz/);
  const wrong = archive('1.2.2', { chainVersion: '1.2.0' }); // an older release's files under the new name
  assert.match((await run({ base: (await server(release('1.2.2', wrong))).base, home: where })).text, /doesn't hold nostra 1\.2\.2/);
  const junk = release('1.2.2'); junk['LATEST-mainnet'] = '<html>';
  assert.match((await run({ base: (await server(junk)).base, home: where })).text, /doesn't name a version/);
  const { base } = await server(release('1.2.2'));
  assert.match((await run({ base, home: where, args: ['--force'] })).text, /doesn't know --force/);
  assert.equal((await run({ base, home: null })).code, 1);
  const loose = temp();
  assert.match((await run({ base, home: loose })).text, /wasn't put there by the installer/);
  assert.match((await run({ base: 'http://127.0.0.1:1', home: where })).text, /Couldn't reach/);
  assert.deepEqual(snapshot(where), before);
  assert.deepEqual(readdirSync(where).sort(), ['app', 'bin', 'data', 'wallet.json']);
});

test('on Windows it changes nothing and gives the installer line', async () => {
  const where = home(); const before = snapshot(where);
  const { base, asked } = await server(release('1.2.2'));
  const { code, text } = await run({ base, home: where, platform: 'win32' });
  assert.equal(code, 0);
  assert.match(text, /stop your node or miner first, then update in PowerShell with:\n  irm https:\/\/nostra\.sh\/install\.ps1 \| iex/);
  assert.deepEqual(asked, ['LATEST-mainnet']);
  assert.deepEqual(snapshot(where), before);
});

test('more refusals that change nothing: a server that sends without end, a bin/ that can\'t be written', async () => {
  const where = home(); const before = snapshot(where);
  // No content-length, and more than the limit: stopped while reading.
  const endless = createServer((request, response) => {
    if (request.url === '/LATEST-mainnet') { response.end('1.2.2\n'); return; }
    if (request.url === '/SHA256SUMS-mainnet') { response.end(`${'a'.repeat(64)}  nostra-1.2.2.tar.gz\n`); return; }
    response.writeHead(200);
    const chunk = Buffer.alloc(64 * 1024);
    const push = () => { while (response.write(chunk)) if (response.destroyed) return; response.once('drain', push); };
    push();
  });
  await new Promise(resolve => endless.listen(0, '127.0.0.1', resolve));
  after(() => endless.close());
  const big = await run({ base: `http://127.0.0.1:${endless.address().port}`, home: where, limit: 1024 * 1024 });
  assert.equal(big.code, 1);
  assert.match(big.text, /nostra-1\.2\.2\.tar\.gz is too big\. Nothing was changed\./);
  // bin/ read-only: the new launcher can't be written, so the app isn't swapped either.
  const { base } = await server(release('1.2.2'));
  chmodSync(join(where, 'bin'), 0o555);
  try {
    const locked = await run({ base: `${base}/`, home: where }); // a trailing / in the base is fine
    assert.equal(locked.code, 1, locked.text);
    assert.match(locked.text, /Couldn't write .*nostra\.new .*Nothing was changed\./);
  } finally { chmodSync(join(where, 'bin'), 0o755); }
  assert.deepEqual(snapshot(where), before);
  assert.deepEqual(readdirSync(where).sort(), ['app', 'bin', 'data', 'wallet.json']);
});

test('run as the launcher runs it (node <home>/app/chain/update.js), also when the home is reached through a link', async () => {
  const real = home();
  copyFileSync(join(import.meta.dirname, '..', 'update.js'), join(real, 'app', 'chain', 'update.js'));
  const linked = join(temp(), 'nostra');
  symlinkSync(real, linked);
  const { base } = await server(release('1.2.2'));
  for (const at of [real, linked]) {
    // Not spawnSync: this process serves the release, so it must keep running while the child asks it.
    const said = await new Promise(resolve => execFile(process.execPath, [join(at, 'app', 'chain', 'update.js'), '--check'], { env: { ...process.env, NOSTRA_BASE: base }, timeout: 30_000 }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
    assert.equal(said.error, null, said.stderr);
    assert.match(said.stdout, /Nostra 1\.2\.2 is out\. You run 1\.2\.1\./, at);
  }
});
