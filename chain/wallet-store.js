// Several wallets, each with a name. A wallet is one locked file: <folder>/<name>.json.
// The wallet from before names existed (wallet.json, or the file in NOSTRA_WALLET) stays where it is and is called
// "main", so nothing moves and older installs keep working. Nothing secret is read here: only names and addresses.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const MAIN = 'main';
const RUN = process.env.NOSTRA_LAUNCHER ? 'nostra wallet' : 'node wallet.js';
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// Empty when the name is fine, else what's wrong with it, in words for a person.
export function nameProblem(name) {
  if (typeof name !== 'string' || !NAME.test(name)) return 'A wallet name is 1 to 32 small letters, digits, - or _, starting with a letter or digit. For example: savings';
  return '';
}

// `mainFile` is the first wallet's file. The others live in `folder`, which is "wallets" next to it unless told otherwise.
export function walletStore({ mainFile, folder = join(dirname(resolve(mainFile)), 'wallets') }) {
  const marker = join(folder, 'default'); // a one-line file holding the default wallet's name
  const fileOf = name => (name === MAIN ? resolve(mainFile) : join(folder, `${name}.json`));
  const has = name => !nameProblem(name) && existsSync(fileOf(name));
  const names = () => {
    let found = [];
    try {
      found = readdirSync(folder).filter(file => file.endsWith('.json')).map(file => file.slice(0, -5)).filter(name => name !== MAIN && !nameProblem(name));
    } catch { /* no folder yet: only the main wallet, if there is one */ }
    return [...(existsSync(fileOf(MAIN)) ? [MAIN] : []), ...found.sort()];
  };
  return {
    folder, fileOf, has, names,
    // The wallet used when none is named: the one chosen with `use`, else main, else the only one there is. One that was chosen and
    // isn't there now is an error, never another wallet in its place: a script would pay from that one without a word (1.2.7).
    default() {
      const all = names();
      let chosen = null;
      try { chosen = readFileSync(marker, 'utf8').trim(); } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw new Error(`The file that names your default wallet can't be read (${error.code}): ${marker}. Choose the wallet with --wallet <name>.`);
      }
      if (has(chosen)) return chosen;
      if (chosen !== null && nameProblem(chosen)) throw new Error(`The file that names your default wallet is damaged: ${marker}. Choose the wallet again: ${RUN} use <name>`);
      if (chosen !== null && (chosen !== MAIN || all.length)) throw new Error(`Your default wallet is “${chosen}”, but its file isn't there: ${fileOf(chosen)}. Put it back, or choose another wallet: ${RUN} use <name>, or --wallet <name> for one command.`);
      return all.includes(MAIN) || !all.length ? MAIN : all[0];
    },
    setDefault(name) {
      mkdirSync(folder, { recursive: true, mode: 0o700 }); // as in prepare()
      rmSync(`${marker}.new`, { force: true }); // a name planted there (a link to a file elsewhere) is removed first and never written through (1.2.8)
      writeFileSync(`${marker}.new`, `${name}\n`, { flag: 'wx', mode: 0o600 });
      renameSync(`${marker}.new`, marker);
    },
    // Makes sure the folder is there before a new wallet file is written. Only the owner may look inside.
    prepare(name) {
      if (name !== MAIN) mkdirSync(folder, { recursive: true, mode: 0o700 });
      return fileOf(name);
    },
    // Every wallet with what its file says without the password: the address, and what kind of file it is.
    list() {
      let chosen = null; // a chosen one that isn't there: no wallet is marked
      try { chosen = this.default(); } catch { /* its own message comes where a wallet is needed */ }
      return names().map(name => {
        const file = fileOf(name);
        try {
          const wallet = JSON.parse(readFileSync(file, 'utf8'));
          if (!/^0x[0-9a-f]{64}$/.test(wallet.address)) throw new Error('no address');
          return { name, file, address: wallet.address, kind: wallet.type === 'nostra-wallet' ? '24 words' : 'older file', default: name === chosen };
        } catch {
          return { name, file, address: null, kind: 'not a wallet file', default: name === chosen };
        }
      });
    },
  };
}
