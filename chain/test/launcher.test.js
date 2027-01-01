// The `nostra` command itself (nostra, and nostra.cmd on Windows), which hands every word on to the programs here. It stands in the top
// folder of the repository; without it there, there is nothing to test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freePort } from './helpers.js';

const windows = process.platform === 'win32', cmd = join(import.meta.dirname, '..', '..', 'nostra.cmd'), top = join(import.meta.dirname, '..', '..'), launcher = join(top, windows ? 'nostra.cmd' : 'nostra');

test('nostra help <command> is that command\'s own help, and a word nobody knows is refused', { skip: !existsSync(launcher) && 'no launcher here' }, t => {
  const home = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, NOSTRA_HOME: home, NOSTRA_DATA: join(home, 'data'), NOSTRA_WALLET: join(home, 'wallet.json'), NO_COLOR: '1' };
  const nostra = typed => {
    const words = typed ? typed.split(' ').map(word => (word === '""' ? '' : word)) : [];
    const r = windows ? spawnSync(`"${launcher}" ${typed}`, { shell: true, encoding: 'utf8', env, timeout: 60_000 }) : spawnSync('sh', [launcher, ...words], { encoding: 'utf8', env, timeout: 60_000 });
    return { code: r.status, out: r.stdout.replaceAll('\r\n', '\n').trim(), err: r.stderr.replaceAll('\r\n', '\n').trim() };
  };
  const same = (typed, as) => { const [a, b] = [nostra(typed), nostra(as)]; assert.equal(a.code, 0, `${typed}: ${a.err}`); assert.ok(a.out.length > 100, typed); assert.equal(a.out, b.out, `nostra ${typed} = nostra ${as}`); return a.out; };
  const all = same('help', 'node --help');
  for (const typed of ['', '--help', '-h', 'help mine', 'help node']) assert.equal(nostra(typed).out, all, typed);
  assert.match(same('help --network testnet', 'node --network testnet --help'), /open port 4300/);
  same('help wallet', 'wallet help'); same('help wallet send', 'wallet send --help'); same('help tx', 'tx --help'); same('help watch', 'watch --help'); same('help update', 'update --help');
  const version = `nostra ${JSON.parse(readFileSync(join(top, 'chain', 'package.json'), 'utf8')).version}`;
  for (const typed of ['version', '--version', '-v']) assert.deepEqual(nostra(typed), { code: 0, out: version, err: '' });
  // The words after an empty one count too: it isn't the end of the line.
  for (const [typed, said] of [['wallet list "" more', /has a word too many: ""\./], ['version now', /takes nothing after it/], ['help nothing', /doesn't know "nothing"/], ['help wallet nothing', /doesn't know "nothing"/], ['nothing', /doesn't know "nothing"/]]) {
    const r = nostra(typed);
    assert.equal(r.code, 1, typed); assert.match(r.err, said); assert.equal(r.out, '', typed);
  }
});

test('(1.2.5) nostra.cmd works from a folder with a ")" in its name', { skip: !existsSync(cmd) && 'no launcher here' }, t => {
  // cmd.exe fills in %NAMES% before it looks for the ")" that ends a block, so a path inside a block can end it too early.
  let inside = false;
  for (const line of readFileSync(cmd, 'utf8').split('\r\n')) {
    if (inside) assert.doesNotMatch(line, /%/, `in a block: ${line}`);
    if (/\($/.test(line)) inside = true; else if (/^\)/.test(line)) inside = false;
  }
  if (!windows) return;
  const home = mkdtempSync(join(import.meta.dirname, '.tmp- (x86) a'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const r = spawnSync(`"${cmd}" version`, { shell: true, encoding: 'utf8', env: { ...process.env, NOSTRA_HOME: home, NOSTRA_DATA: join(home, 'data') }, timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /^nostra \d/);
});

test('(1.2.7) a stop signal that reaches only the nostra script stops its node too', { skip: (windows || !existsSync(launcher)) && 'no launcher here' }, async t => {
  const home = mkdtempSync(join(import.meta.dirname, '.tmp-')), node = [await freePort(), await freePort()].map(String);
  const child = spawn('sh', [launcher, 'node', '--network', 'instant', '--plain', '--port', node[0], '--api', node[1], '--peer', '1'], { env: { ...process.env, NOSTRA_HOME: home, NOSTRA_DATA: '', NOSTRA_WALLET: '' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} rmSync(home, { recursive: true, force: true }); });
  let said = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { said += chunk; });
  const wait = async (check, seconds) => { for (const end = Date.now() + seconds * 1000; !check() && Date.now() < end;) await new Promise(done => setTimeout(done, 50)); return check(); };
  assert.ok(await wait(() => /Press Ctrl\+C to stop/.test(said), 20), said);
  child.kill('SIGTERM');
  assert.ok(await wait(() => child.exitCode !== null, 10), 'it went on');
  assert.equal(child.exitCode, 0); assert.match(said, /Stopped\. The chain is saved/);
  await assert.rejects(fetch(`http://127.0.0.1:${node[1]}/api/status`), 'the node is gone too');
});

test('(1.2.7) nostra version works from a folder with a quote in its name', { skip: (windows || !existsSync(launcher)) && 'no launcher here' }, t => {
  const home = mkdtempSync(join(import.meta.dirname, ".tmp-it's "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'chain'));
  copyFileSync(launcher, join(home, 'nostra')); writeFileSync(join(home, 'chain', 'start.js'), ''); writeFileSync(join(home, 'chain', 'package.json'), '{"version":"9.8.7"}');
  const r = spawnSync('sh', [join(home, 'nostra'), 'version'], { encoding: 'utf8', env: { ...process.env, NOSTRA_HOME: home, NOSTRA_DATA: join(home, 'data') }, timeout: 20_000 });
  assert.equal(r.stdout.trim(), 'nostra 9.8.7', r.stderr);
});

test('(1.2.7) nostra.cmd never runs a node.exe from the folder it is started in', { skip: !existsSync(cmd) && 'no launcher here' }, () => {
  const lines = readFileSync(cmd, 'utf8').split('\r\n'), off = lines.indexOf('set "NoDefaultCurrentDirectoryInExePath=1"');
  assert.ok(off > lines.indexOf('setlocal') && off < lines.findIndex(line => /^\s*(node|where) /.test(line)));
  assert.ok(lines.includes('where $PATH:node >nul 2>nul'));
});
