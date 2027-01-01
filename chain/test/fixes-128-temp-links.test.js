// 1.2.8: files are written under a fixed second name (.new, .part)
// and then renamed. A link planted under that name made the write go to the file it points to, outside the folder. Only someone
// who can already write in that folder can plant one, so this is hardening. Fix: the second name is removed first and opened
// with 'wx' (never through a link).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { saveWallet } from '../wallet-file.js';
import { walletStore } from '../wallet-store.js';
import { Tries } from '../tries.js';

const TMP = mkdtempSync(path.join(import.meta.dirname, '.tmp-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

// A file elsewhere, and a link to it planted under the second name.
function plant(second) {
  const victim = path.join(TMP, `victim-${Math.random().toString(36).slice(2, 8)}.txt`);
  writeFileSync(victim, 'keep me');
  symlinkSync(victim, second);
  return victim;
}

test('saveWallet never writes through a planted wallet.json.new', () => {
  const file = path.join(TMP, 'wallet.json');
  const victim = plant(`${file}.new`);
  saveWallet(file, { address: `0x${'ab'.repeat(32)}` });
  assert.equal(readFileSync(victim, 'utf8'), 'keep me');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).address, `0x${'ab'.repeat(32)}`);
  assert.equal(lstatSync(file).isSymbolicLink(), false);
});

test('choosing the default wallet never writes through a planted default.new', () => {
  const folder = mkdtempSync(path.join(TMP, 'wallets-'));
  const store = walletStore({ mainFile: path.join(TMP, 'main.json'), folder });
  const victim = plant(path.join(folder, 'default.new'));
  store.setDefault('savings');
  assert.equal(readFileSync(victim, 'utf8'), 'keep me');
  assert.equal(readFileSync(path.join(folder, 'default'), 'utf8'), 'savings\n');
});

test('the node\'s list of failed tries never writes through a planted .new', () => {
  const file = path.join(TMP, 'tries.json');
  const victim = plant(`${file}.new`);
  const tries = new Tries({ file, saveAfter: 0 });
  tries.add(`0x${'cd'.repeat(32)}`, 'ef'.repeat(32));
  tries.save();
  assert.equal(readFileSync(victim, 'utf8'), 'keep me');
  assert.ok(readFileSync(file, 'utf8').includes('cd'.repeat(32)));
});
