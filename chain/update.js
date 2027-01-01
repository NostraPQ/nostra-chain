// nostra update [--check] (from 1.2.1): brings an installed copy to the newest mainnet release, the way install.sh does.
// Not consensus code: it only reads nostra.sh and replaces <home>/app and <home>/bin/nostra. The chain (<home>/data) and the
// wallet (<home>/wallet.json) are never touched.
//
// 1. <base>/LATEST-mainnet names the newest version (one line, like 1.2.1). Not newer than this one: nothing to do.
// 2. <base>/SHA256SUMS-mainnet gives the archive's SHA-256, the same list the installers and the release page use.
// 3. The archive is downloaded, and its SHA-256 must be that one. Then it is unpacked next to the app, checked (its
//    version must be the one LATEST named), and swapped in; the old app is kept until the swap is done.
// Anything that doesn't match stops it with a message, and nothing changes. On Windows it changes nothing and prints the
// installer's line instead: a running node there keeps its files locked, and that path isn't tested yet.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BASE = 'https://nostra.sh/releases';
export const MAX_ARCHIVE = 64 * 1024 * 1024; // far above a release (about 1 MB): a server can't fill the disk
const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;
const SYSTEMD = '/etc/systemd/system';

class Stop extends Error {}
const stop = message => { throw new Stop(message); };

// -1, 0 or 1: how version a compares with version b (both like 1.2.1).
export function compareVersions(a, b) {
  const [x, y] = [a, b].map(v => VERSION.exec(v)?.slice(1).map(Number) ?? stop(`"${v}" is not a version.`));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// The SHA-256 of one archive in a SHA256SUMS file, or null unless it is there exactly once.
export function sumOf(sums, file) {
  const lines = sums.split('\n').map(line => line.trim()).filter(line => line.endsWith(`  ${file}`));
  const found = lines.length === 1 && /^([0-9a-f]{64})  /.exec(lines[0]);
  return found ? found[1] : null;
}

async function download(url, fetchUrl, limit) {
  let response;
  const abort = new AbortController();
  try {
    // Redirects are followed, as `curl -L` does in the installer; the sum check is what matters.
    response = await fetchUrl(url, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]) });
  } catch {
    stop(`Couldn't reach ${url}. Is this computer online? Nothing was changed.`);
  }
  if (!response.ok) stop(`${url} answered ${response.status}. Nothing was changed.`);
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > limit) stop(`${url} is too big. Nothing was changed.`);
  // Read as it comes, counting, so a server that sends without end is stopped at the limit, not held in memory.
  const parts = [];
  let size = 0;
  try {
    for await (const part of response.body ?? []) {
      size += part.length;
      if (size > limit) { abort.abort(); stop(`${url} is too big. Nothing was changed.`); }
      parts.push(part);
    }
  } catch (error) {
    if (error instanceof Stop) throw error;
    stop(`The download of ${url} was cut off. Nothing was changed.`);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return bytes;
}

// The services that start this copy (their ExecStart names <home>/bin/nostra), for the restart line.
export function servicesOf(home, dir = SYSTEMD) {
  if (!existsSync(dir)) return [];
  const units = new Set();
  const mentions = path => { try { return readFileSync(path, 'utf8').includes(join(home, 'bin', 'nostra')); } catch { return false; } };
  let names = [];
  try { names = readdirSync(dir); } catch { return []; } // a folder this user may not read (1.2.7: the update ended with an error after it was done)
  for (const name of names) {
    if (name.endsWith('.service') && mentions(join(dir, name))) units.add(name);
    if (name.endsWith('.service.d')) {
      try { for (const conf of readdirSync(join(dir, name))) if (conf.endsWith('.conf') && mentions(join(dir, name, conf))) units.add(name.slice(0, -2)); } catch {}
    }
  }
  return [...units].sort();
}

const quietly = path => { try { rmSync(path, { recursive: true, force: true }); } catch {} };

// Returns the exit code. Everything it needs can be given, for the tests.
export async function update({
  args = [], base: given = process.env.NOSTRA_BASE || BASE, version, home, platform = process.platform, fetchUrl = fetch,
  log = console.log, systemd = SYSTEMD, root = process.getuid?.() === 0, limit = MAX_ARCHIVE,
}) {
  const base = given.replace(/\/+$/, ''); // a trailing / would give // in every address
  try {
    if (args.includes('--help') || args.includes('-h')) {
      log(`nostra update: brings Nostra to the newest release. Your chain and your wallet are kept.

  nostra update              download it, check its SHA-256, and put it in place
  nostra update --check      only say if there is a newer release

On Windows it changes nothing and gives you the line to run.`);
      return 0;
    }
    const check = args.includes('--check');
    const unknown = args.filter(arg => arg !== '--check');
    if (unknown.length) stop(`nostra update doesn't know ${unknown.join(' ')}. It takes --check, or nothing.`);
    const latest = new TextDecoder().decode(await download(`${base}/LATEST-mainnet`, fetchUrl, 100)).trim();
    if (!VERSION.test(latest)) stop(`${base}/LATEST-mainnet doesn't name a version. Nothing was changed.`);
    const order = compareVersions(latest, version);
    if (order <= 0) {
      log(order === 0 ? `You run the newest: nostra ${version}.` : `You run nostra ${version}, newer than the published ${latest}.`);
      return 0;
    }
    if (check) {
      log(`Nostra ${latest} is out. You run ${version}. Update with: nostra update`);
      return 0;
    }
    if (platform === 'win32') {
      log(`Nostra ${latest} is out. You run ${version}. On Windows, stop your node or miner first, then update in PowerShell with:
  irm https://nostra.sh/install.ps1 | iex
Your chain and your wallet are kept.`);
      return 0;
    }
    // Only a copy the installer put there: <home>/app with <home>/bin/nostra next to it.
    if (!home || !existsSync(join(home, 'app', 'chain', 'start.js')) || !existsSync(join(home, 'bin', 'nostra'))) {
      stop(`This copy of Nostra wasn't put there by the installer, so update it the way you got it, or install with:
  curl -fsSL https://nostra.sh/install.sh | sh`);
    }
    const file = `nostra-${latest}.tar.gz`;
    const sums = new TextDecoder().decode(await download(`${base}/SHA256SUMS-mainnet`, fetchUrl, 64 * 1024));
    const want = sumOf(sums, file);
    if (!want) stop(`${base}/SHA256SUMS-mainnet has no sum for ${file}. Nothing was changed.`);
    log(`Downloading ${file}`);
    const archive = await download(`${base}/${file}`, fetchUrl, limit);
    const got = createHash('sha256').update(archive).digest('hex');
    log(`SHA-256  ${got}`);
    if (got !== want) stop(`That isn't the release's SHA-256 (${want}), so nothing was changed.`);
    log('It matches the release.');
    // Unpack next to the app (the same disk, so the swap is a rename), and look at what came out before using it. Every
    // step up to the swap changes only the work folder (and bin/nostra.new), which is removed on the way out.
    const failed = (what, error) => stop(`${what} (${error.code ?? error.message}). Nothing was changed.`);
    let work;
    try { work = mkdtempSync(join(home, '.update-')); } catch (error) { failed(`Couldn't make a folder in ${home}`, error); }
    const launcher = join(home, 'bin', 'nostra.new');
    try {
      try { writeFileSync(join(work, file), archive); mkdirSync(join(work, 'app')); } catch (error) { failed(`Couldn't write the download in ${home}`, error); }
      const tar = spawnSync('tar', ['-xzf', join(work, file), '-C', join(work, 'app'), '--strip-components', '1', '--no-same-owner'], { encoding: 'utf8' });
      if (tar.error || tar.status !== 0) stop(`The archive didn't unpack${tar.error ? ' (is tar installed?)' : `: ${(tar.stderr || '').trim()}`}. Nothing was changed.`);
      let unpacked;
      try { unpacked = JSON.parse(readFileSync(join(work, 'app', 'chain', 'package.json'), 'utf8')).version; } catch {}
      if (unpacked !== latest || !existsSync(join(work, 'app', 'chain', 'start.js')) || !existsSync(join(work, 'app', 'nostra'))) {
        stop(`The archive doesn't hold nostra ${latest}. Nothing was changed.`);
      }
      // The new launcher first, next to the old one, so a full disk or a locked bin/ stops it before anything is swapped.
      // A name planted at bin/nostra.new is removed first, and the copy never goes through it (1.2.8).
      try { rmSync(launcher, { force: true }); copyFileSync(join(work, 'app', 'nostra'), launcher, fsConstants.COPYFILE_EXCL); chmodSync(launcher, 0o755); } catch (error) { failed(`Couldn't write ${launcher}`, error); }
      // The swap, three renames: the old app aside, the new one in, the new launcher in. If one fails, all goes back.
      try { rmSync(join(home, 'app.old'), { recursive: true, force: true }); renameSync(join(home, 'app'), join(home, 'app.old')); } catch (error) { failed(`Couldn't move the old version aside`, error); }
      try {
        renameSync(join(work, 'app'), join(home, 'app'));
      } catch (error) {
        renameSync(join(home, 'app.old'), join(home, 'app'));
        failed(`The new version couldn't be put in place`, error);
      }
      try {
        renameSync(launcher, join(home, 'bin', 'nostra'));
      } catch (error) {
        renameSync(join(home, 'app'), join(work, 'app'));
        renameSync(join(home, 'app.old'), join(home, 'app'));
        failed(`The new launcher couldn't be put in place`, error);
      }
      quietly(join(home, 'app.old')); // the new version is in place: what can't be removed now doesn't make the update a failed one
    } finally {
      quietly(work);
      quietly(launcher);
    }
    const services = servicesOf(home, systemd);
    log(`Updated to nostra ${latest} (from ${version}). Your chain and your wallet are kept.
A node or miner that is running from here still runs ${version}, and would mix in files of ${latest}: stop it now
(Ctrl+C) and start it again with the same command.`);
    for (const unit of services) log(`It runs as a service here. Restart it with:\n  ${root ? '' : 'sudo '}systemctl restart ${unit}`);
    return 0;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    log(error.message);
    return 1;
  }
}

// `nostra update`: the launcher runs node <home>/app/chain/update.js. The home is the folder above app.
// Node gives import.meta.url with links resolved, so argv[1] is resolved too: a home reached through a link (/tmp on a Mac,
// a linked ~/nostra) must still run it.
const main = () => { try { return pathToFileURL(realpathSync(process.argv[1] ?? '')).href; } catch { return null; } };
if (import.meta.url === main()) {
  const chain = import.meta.dirname;
  const version = JSON.parse(readFileSync(join(chain, 'package.json'), 'utf8')).version;
  const app = dirname(chain);
  const home = basename(app) === 'app' ? dirname(app) : null;
  process.exitCode = await update({ args: process.argv.slice(2), version, home });
}
