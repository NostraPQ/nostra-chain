// Reads a wallet file and asks for its password. Two kinds of file:
//   the wallet file (vault.js), made from 24 words, the same as the wallet app's. New wallets are this kind.
//   the first terminal wallet file (before 0.3.1): `backup` holds the first keys, and after each key change the new
//   keys are added to `later`, so generation 1 is later[0]. It still works, but has no 24 words.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { importBackup } from './backup.js';
import { keysFor } from './phrase.js';
import { isVault, openVault } from './vault.js';

const RUN = process.env.NOSTRA_LAUNCHER ? 'nostra wallet' : 'node wallet.js';

// Reads a line without showing it (a password, or the 24 words). NOSTRA_PASSWORD stands in for scripts and tests.
export async function askHidden(question, fromEnv = process.env.NOSTRA_PASSWORD) {
  if (fromEnv) return fromEnv;
  process.stderr.write(question);
  const hidden = new Writable({ write: (chunk, encoding, done) => done() });
  const reader = createInterface({ input: process.stdin, output: hidden, terminal: true });
  const answer = await reader.question('');
  reader.close();
  process.stderr.write('\n');
  return answer;
}
export const askPassword = question => askHidden(question);

export function readWallet(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`There is no wallet in ${file}. Make one with: ${RUN} new`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} isn't a Nostra wallet file.`);
  }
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

// The keys for a key generation (0 until the first key change). With the 24-word kind, every generation comes from
// the same words.
export async function openWallet(file, generation = 0, password) {
  const wallet = readWallet(file);
  if (isVault(wallet)) {
    const secret = await openVault(wallet, password ?? await askPassword('Password: '));
    if (secret.kind === 'phrase') {
      try { return keysFor(secret.entropy, generation); } finally { secret.entropy.fill(0); }
    }
    if (generation !== 0) throw new Error('This wallet file only has its first keys. Open it in the wallet app to change keys.');
    return secret.keys;
  }
  const backup = backupFor(wallet, generation);
  if (!backup) throw new Error(`This wallet file doesn't have the keys for key generation ${generation}. Use the file from the latest key change.`);
  return importBackup(JSON.stringify(backup), password ?? await askPassword('Password: '));
}

// Writes the whole file again, so a crash leaves either the old file or the new one.
export function saveWallet(file, wallet) {
  writeFileSync(`${file}.new`, JSON.stringify(wallet, null, 2), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}
