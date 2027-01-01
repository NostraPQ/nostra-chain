// 1.2.8: `nostra update` writes the new launcher as bin/nostra.new and then renames it. A link planted under that name made
// the copy go to the file it points to, outside the home. Fix: the name is removed first and the copy never goes through a
// link (COPYFILE_EXCL). No server and no port: a stand-in for fetch answers with the release's files.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { update } from '../update.js';

const TMP = mkdtempSync(join(import.meta.dirname, '.tmp-'));
after(() => rmSync(TMP, { recursive: true, force: true }));
let made = 0;
const folder = name => { const dir = join(TMP, `${name}-${++made}`); mkdirSync(dir, { recursive: true }); return dir; };

// A release archive like the real one: nostra-<v>/{nostra, chain/start.js, chain/package.json}.
function archive(version) {
  const dir = folder('archive');
  const top = join(dir, `nostra-${version}`);
  mkdirSync(join(top, 'chain'), { recursive: true });
  writeFileSync(join(top, 'nostra'), `#!/bin/sh\n# launcher ${version}\n`);
  writeFileSync(join(top, 'chain', 'start.js'), `// node ${version}\n`);
  writeFileSync(join(top, 'chain', 'package.json'), JSON.stringify({ version }));
  const file = join(dir, `nostra-${version}.tar.gz`);
  assert.equal(spawnSync('tar', ['-czf', file, '-C', dir, `nostra-${version}`]).status, 0);
  return readFileSync(file);
}

// An installed home at 1.2.6.
function home() {
  const dir = folder('home');
  mkdirSync(join(dir, 'app', 'chain'), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'app', 'nostra'), '#!/bin/sh\n# launcher 1.2.6\n');
  writeFileSync(join(dir, 'app', 'chain', 'start.js'), '// node 1.2.6\n');
  writeFileSync(join(dir, 'app', 'chain', 'package.json'), JSON.stringify({ version: '1.2.6' }));
  writeFileSync(join(dir, 'bin', 'nostra'), '#!/bin/sh\n# launcher 1.2.6\n');
  return dir;
}

// fetch, answered from memory: LATEST-mainnet, SHA256SUMS-mainnet and the archive.
function releaseOf(version) {
  const bytes = archive(version);
  const files = {
    'LATEST-mainnet': `${version}\n`,
    'SHA256SUMS-mainnet': `${createHash('sha256').update(bytes).digest('hex')}  nostra-${version}.tar.gz\n`,
    [`nostra-${version}.tar.gz`]: bytes,
  };
  return async url => {
    const name = new URL(url).pathname.split('/').pop();
    return name in files ? new Response(files[name], { status: 200 }) : new Response('', { status: 404 });
  };
}

const run = async (where, fetchUrl) => {
  const lines = [];
  const code = await update({ version: '1.2.6', home: where, base: 'https://releases.invalid/releases', platform: 'linux', fetchUrl,
    systemd: join(folder('systemd'), 'none'), log: line => lines.push(line) });
  return { code, text: lines.join('\n') };
};

test('update never writes the new launcher through a link planted at bin/nostra.new', async () => {
  const where = home();
  const victim = join(folder('elsewhere'), 'victim.txt');
  writeFileSync(victim, 'keep me');
  symlinkSync(victim, join(where, 'bin', 'nostra.new'));
  const { code, text } = await run(where, releaseOf('1.2.8'));
  assert.equal(code, 0, text);
  assert.equal(readFileSync(victim, 'utf8'), 'keep me', 'the file the link pointed to is untouched');
  assert.equal(lstatSync(join(where, 'bin', 'nostra')).isSymbolicLink(), false);
  assert.equal(readFileSync(join(where, 'bin', 'nostra'), 'utf8'), '#!/bin/sh\n# launcher 1.2.8\n');
  assert.equal(existsSync(join(where, 'bin', 'nostra.new')), false);
});

test('update never creates a file through a dangling link planted at bin/nostra.new', async () => {
  const where = home();
  const target = join(folder('elsewhere'), 'made-by-update.txt');
  symlinkSync(target, join(where, 'bin', 'nostra.new'));
  const { code, text } = await run(where, releaseOf('1.2.8'));
  assert.equal(code, 0, text);
  assert.equal(existsSync(target), false, 'nothing was written where the link pointed');
  assert.equal(lstatSync(join(where, 'bin', 'nostra')).isSymbolicLink(), false);
  assert.equal(readFileSync(join(where, 'bin', 'nostra'), 'utf8'), '#!/bin/sh\n# launcher 1.2.8\n');
});
