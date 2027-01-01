// Reads a wallet file and asks for its password. Two kinds of file:
//   the wallet file (vault.js), made from 24 words, the same as the wallet app's. New wallets are this kind.
//   the first terminal wallet file (before 0.3.1): `backup` holds the first keys, and after each key change the new
//   keys are added to `later`, so generation 1 is later[0]. It still works, but has no 24 words.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as nodePath from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { ml_dsa65 } from '../vendor/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '../vendor/post-quantum/slh-dsa.js';
import { importBackup } from './backup.js';
import { keysAddress } from './payment.js';
import { addressFor, keysFor, wipeKeys } from './phrase.js';
import { isVault, openVault } from './vault.js';

const RUN = process.env.NOSTRA_LAUNCHER ? 'nostra wallet' : 'node wallet.js';

// Reads a line without showing it (a password, or the 24 words). NOSTRA_PASSWORD stands in for scripts and tests.
export async function askHidden(question, fromEnv = process.env.NOSTRA_PASSWORD, variable = 'NOSTRA_PASSWORD') {
  if (fromEnv) return fromEnv;
  process.stderr.write(question);
  if (!process.stdin.isTTY) {
    const line = await pipedLine();
    process.stderr.write('\n');
    if (line === null) throw new Error(`There is nobody to ask here, and ${variable} isn't set. In a script, set it before the command.`);
    return line;
  }
  const hidden = new Writable({ write: (chunk, encoding, done) => done() });
  const reader = createInterface({ input: process.stdin, output: hidden, terminal: true });
  const answer = await askLine(reader, '');
  process.stderr.write('\n');
  return answer;
}

// The next line of what is piped in, or null after the last one (1.2.5). Each question had a reader of its own, and the first one took every
// line that was there, so `printf 'password\npassword\n' | nostra wallet new` stopped at the second question.
let piped = '', pipeEnded = false, pipeRead = false;
async function pipedLine() {
  const { stdin } = process;
  if (!pipeRead) stdin.setEncoding('utf8'); // once: it keeps a letter that comes in two pieces
  pipeRead = true;
  while (!piped.includes('\n') && !pipeEnded) {
    if (stdin.readableEnded || stdin.destroyed) { pipeEnded = true; break; }
    const more = await new Promise(done => {
      const on = { data: chunk => end(chunk), end: () => end(null), error: () => end(null), close: () => end(null) };
      const end = chunk => { for (const name in on) stdin.off(name, on[name]); stdin.pause(); stdin.unref?.(); done(chunk); }; // a pipe that stays open doesn't keep the program running
      for (const name in on) stdin.on(name, on[name]);
      stdin.ref?.();
      stdin.resume();
    });
    if (more === null) pipeEnded = true; else piped += more;
    if (piped.length > 1_000_000) throw new Error('What is piped in is far too long for an answer.');
  }
  if (!piped) return null;
  const at = piped.indexOf('\n'), line = at < 0 ? piped : piped.slice(0, at);
  piped = at < 0 ? '' : piped.slice(at + 1);
  return line.replace(/\r$/, '');
}

// One answer from `reader`, which is closed then. Ctrl+C and Ctrl+D stop the command with a line in plain words, and so does a script
// with nothing to type, instead of waiting for an answer that never comes (1.2.5: Node ended with its own warning).
export async function askLine(reader, question, nobody = 'There is nobody to ask here.', stopped = 'Stopped. Nothing was sent or changed.') {
  if (reader.input === process.stdin && !process.stdin.isTTY) {
    reader.close();
    process.stderr.write(question);
    const line = await pipedLine();
    process.stderr.write('\n');
    if (line === null) throw new Error(nobody);
    return line;
  }
  let why = process.stdin.isTTY ? stopped : nobody;
  reader.once('SIGINT', () => { why = stopped; reader.close(); });
  const answer = await Promise.race([reader.question(question).catch(() => null), new Promise(done => reader.once('close', () => done(null)))]);
  reader.close();
  if (answer !== null) return answer;
  process.stderr.write('\n');
  throw new Error(why);
}
export const askPassword = question => askHidden(question);

const bytesRead = new WeakMap(); // a wallet read here -> the bytes of its file, so what was checked is what is marked and copied (1.2.7)
export const bytesOf = wallet => bytesRead.get(wallet);
export function readWallet(file) {
  let bytes, wallet = null;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw new Error(`The wallet file ${file} can't be opened (${error.code}).`);
    throw new Error(`There is no wallet in ${file}. Make one with: ${RUN} new`);
  }
  try { wallet = JSON.parse(bytes.toString('utf8')); } catch { /* said below */ }
  // Its address is shown, and asked about, before the password: only a real one (1.2.7).
  if (!/^0x[0-9a-f]{64}$/.test(typeof wallet?.address === 'string' ? wallet.address : '')) throw new Error(`${file} isn't a Nostra wallet file.`);
  bytesRead.set(wallet, bytes);
  return wallet;
}

export const backupFor = (wallet, generation = 0) => (generation === 0 ? wallet.backup : wallet.later?.[generation - 1]);

// One wallet file serves every network, and the same keys make the same address on each. A key change happens on one
// network only, so each network's own node says which key generation its account is at. The 24-word kind is safe:
// every generation comes from the same words. The kind from before 0.3.1 keeps the new keys of its key changes in one
// list (`later`), which can only follow one network: the testnet, where those files were made. On a network with
// the mainnet's rules (the mainnet, the rehearsal) it signs only with its first keys and doesn't change keys, so a key
// change on one network never decides, or overwrites, the keys of another. Returns what is wrong, or null.
export function keyListProblem(wallet, network, generation, changing = false) {
  const mainnetRules = network?.test === false || /rehearsal/i.test(network?.name ?? '');
  if (isVault(wallet) || !mainnetRules || (!changing && generation === 0)) return null;
  return `This wallet file is from before 0.3.1. Its key changes are kept for the testnet only, so on ${network.name} it ${changing ? "can't change keys" : "can't sign for an account whose keys were changed"}. Make a 24-word wallet for it: ${RUN} new`;
}

// The address in a wallet file stands outside the lock: the lock only says the address is the one the file's MAKER
// wrote. It must be the one the keys inside make, or the wallet would show one account (someone else's) and its words or
// keys would be another's. Always the FIRST keys' address (generation 0), also after a key change. Public keys are worked
// out again from the secret ones, never taken from the file.
const equal = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
export const NOT_ITS_OWN = "This wallet file's keys don't make the address it names. Don't use it, and don't send anything to that address: the file was changed, or it was made to look like a wallet that isn't yours.";
export function checkOwn(wallet, secret) {
  const own = secret.kind === 'phrase' ? addressFor(secret.entropy)
    : equal(ml_dsa65.getPublicKey(secret.keys.lattice.secretKey), secret.keys.lattice.publicKey)
      && equal(slh_dsa_sha2_128s.getPublicKey(secret.keys.hash.secretKey), secret.keys.hash.publicKey) && keysAddress(secret.keys);
  if (own !== wallet.address) { secret.entropy?.fill(0); throw new Error(NOT_ITS_OWN); }
  return secret;
}

// Wallet files this program has seen open with their password, by the SHA-256 of their bytes. A file made here, or checked once,
// isn't asked about again; a file that changes is checked again. The list is this user's own, in the home folder and never beside
// the wallet: whoever hands over a folder with a wallet file could put a list next to it (up to 1.2.4 that one, .checked-wallets,
// counted). Without a place for it, every file is unchecked.
export function checkedList(home = homedir(), path = nodePath) {
  if (!path.isAbsolute(home)) throw new Error('This user has no home folder.'); // else it would be the folder this is started in
  return path.join(home, '.nostra', 'checked-wallets');
}
// Both take the bytes that were read once, never the file's name: the file could be another one by the time the password work is done,
// and that one would be marked without a check (1.2.7).
const sumOf = bytes => createHash('sha256').update(bytes).digest('hex');
export function isChecked(bytes) {
  try { return readFileSync(checkedList(), 'utf8').split('\n').includes(sumOf(bytes)); } catch { return false; }
}
export function markChecked(bytes) {
  if (isChecked(bytes)) return;
  try {
    const list = checkedList();
    mkdirSync(nodePath.dirname(list), { recursive: true, mode: 0o700 });
    appendFileSync(list, `${sumOf(bytes)}\n`, { mode: 0o600 });
  } catch { /* checked again next time */ }
}

// The keys for a key generation (0 until the first key change). With the 24-word kind, every generation comes from
// the same words. The file's address is checked against the keys inside first (checkOwn). `wallet`: the file as it was read before, when
// something from it was shown already.
export async function openWallet(file, generation = 0, password, wallet = readWallet(file)) {
  if (isVault(wallet)) {
    const secret = checkOwn(wallet, await openVault(wallet, password ?? await askPassword('Password: ')));
    markChecked(bytesOf(wallet));
    if (secret.kind === 'phrase') {
      try { return keysFor(secret.entropy, generation); } finally { secret.entropy.fill(0); }
    }
    if (generation !== 0) throw new Error('This wallet file only has its first keys. Open it in the wallet app to change keys.');
    return secret.keys;
  }
  const backup = backupFor(wallet, generation);
  if (!backup) throw new Error(`This wallet file doesn't have the keys for key generation ${generation}. Use the file from the latest key change.`);
  const word = password ?? await askPassword('Password: ');
  // The address is the first keys' own, also after a key change.
  const { keys: first } = checkOwn(wallet, { kind: 'keys', keys: await importBackup(JSON.stringify(backupFor(wallet, 0)), word) });
  markChecked(bytesOf(wallet));
  return generation === 0 ? first : importBackup(JSON.stringify(backup), word);
}

// The public keys of this wallet's key generations 1 to `upTo` (1.2.3): from its 24 words, or from the backups its key changes
// saved. A node on another computer can't show keys of its own as this account's: only these prove a counter after a key change.
export async function ownPublicKeys(file, upTo, password, wallet = readWallet(file)) {
  const out = [];
  const keep = keys => { out.push({ lattice: Uint8Array.from(keys.lattice.publicKey), hash: Uint8Array.from(keys.hash.publicKey) }); wipeKeys(keys); };
  if (isVault(wallet)) {
    const secret = checkOwn(wallet, await openVault(wallet, password));
    if (secret.kind !== 'phrase') return out;
    try { for (let generation = 1; generation <= Math.min(upTo, 64); generation++) keep(keysFor(secret.entropy, generation)); } finally { secret.entropy.fill(0); }
    return out;
  }
  for (let generation = 1; generation <= Math.min(upTo, (wallet.later ?? []).length); generation++) keep(await importBackup(JSON.stringify(backupFor(wallet, generation)), password));
  return out;
}

// Writes the whole file again, so a crash leaves either the old file or the new one. Answers what was written.
// The new one is on the disk before it takes the old one's place, and the folder after it: without that, a power cut could leave an
// empty file, or the old one without the keys of a key change that was sent (1.2.7). Windows can't do that for a folder.
export function saveWallet(file, wallet) {
  const text = JSON.stringify(wallet, null, 2);
  rmSync(`${file}.new`, { force: true }); // a name planted there (a link to a file elsewhere) is removed first and never written through (1.2.8)
  onDisk(openSync(`${file}.new`, 'wx', 0o600), text);
  renameSync(`${file}.new`, file);
  try { onDisk(openSync(nodePath.dirname(nodePath.resolve(file)), 'r')); } catch { /* the file itself is saved */ }
  return text;
}
function onDisk(open, text) {
  try { if (text !== undefined) writeFileSync(open, text); fsyncSync(open); } finally { closeSync(open); }
}
