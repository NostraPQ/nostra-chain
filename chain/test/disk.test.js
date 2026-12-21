// The disk alarm in check.js: a full disk stops a node, and full 4 MB blocks would add 5.8 GB a day.
import './home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { diskProblem, pushesFor } from '../check.js';

const disk = gb => () => ({ bavail: BigInt(Math.round(gb * 1e9 / 4096)), bsize: 4096 });

test('less free space than the limit is a problem, more is not', () => {
  assert.equal(diskProblem('/blocks', 5, disk(46)), null);
  assert.match(diskProblem('/blocks', 5, disk(3.2)), /^Only 3\.2 GB free on the disk of \/blocks \(the alarm is at 5 GB\)/);
  assert.match(diskProblem('/blocks', 10, disk(8)), /alarm is at 10 GB/);
  assert.match(diskProblem('/nowhere', 5, () => { throw new Error('ENOENT'); }), /can't be read/);
});

test('a disk problem is a loud push that is sent again while it lasts', () => {
  const details = [{ kind: 'disk', text: 'Only 3.2 GB free', event: false }];
  const { pushes } = pushesFor({ details, short: 'block 9' }, null, { now: 1_800_000_000, name: 'seed2' });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].priority, 'urgent'); // loud, like a chain change: a full disk stops the node
  assert.match(pushes[0].text, /3\.2 GB free/);
});

test('check.js --folder reports the real disk of this computer and never fails on it here', () => {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'check.js'), '--url', 'http://127.0.0.1:9/api', '--folder', import.meta.dirname, '--disk', '1'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1); // nothing answers on port 9: one problem, the silent node
  assert.doesNotMatch(r.stdout, /GB free/); // this computer has more than 1 GB free
  const full = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'check.js'), '--url', 'http://127.0.0.1:9/api', '--folder', import.meta.dirname, '--disk', '999999'], { encoding: 'utf8', timeout: 20000 });
  assert.match(full.stdout, /PROBLEM: Only [\d.]+ GB free on the disk of/);
});
