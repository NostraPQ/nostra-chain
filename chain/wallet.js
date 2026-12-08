// The terminal wallet. Your keys are locked with your password in the wallet file and never leave this computer.
// The only secret it ever shows is the 24 backup words, and only when you ask for them. See README.md for examples.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { exportBackup, suggestPassword } from './backup.js';
import { decodeAddress } from './address.js';
import { toHex } from './bytes.js';
import { createKeys, FORMS, signKeyChange, signPayment } from './payment.js';
import { addressFor, entropyToPhrase, keysFor, newEntropy, phraseToEntropy } from './phrase.js';
import { qrMatrix } from './qr.js';
import { COIN, expiryFrom, minFee, NETWORKS } from './rules.js';
import { amber, bold, colours, dim, green, light, lilac, pad, panel } from './style.js';
import { isVault, lockVault, openVault, passwordProblem } from './vault.js';
import { askHidden, askPassword, openWallet, readWallet, saveWallet } from './wallet-file.js';

const RUN = process.env.NOSTRA_LAUNCHER ? 'nostra wallet' : 'node wallet.js'; // how the user started it
const UNIT = 'N';
const COMMANDS = [
  ['new', 'make a wallet, with 24 backup words'],
  ['address', 'show your address'],
  ['receive [amount]', 'your address, with a QR code to scan'],
  ['balance', 'what you have and can spend now'],
  ['send <address> <amount>', 'pay someone, after a check'],
  ['history', 'payments in and out (--all: every one)'],
  ['restore', 'bring a wallet back from its 24 words'],
  ['export-backup [file]', 'a locked copy of the wallet file'],
  ['export-backup --words', 'show the 24 backup words'],
  ['change-keys', 'new keys for the same address'],
];
const HELP = () => [
  panel('NOSTRA WALLET', COMMANDS.map(([name, what]) => [`${RUN} ${name}`, what]), 80),
  '',
  panel('OPTIONS', [
    ['--file <file>', 'the wallet file, now:'],
    ['', options.file],
    ['--api 4310', 'the API port of your node'],
    ['--fee <amount>', 'normally the lowest for the payment’s size'],
    ['--yes', 'send without asking, for scripts'],
    ['--network', 'testnet, or local for practice on one computer'],
  ], 80),
].join('\n');

let parsed;
try {
  parsed = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h', default: false }, // the same as the help command
    file: { type: 'string', default: process.env.NOSTRA_WALLET ?? 'wallet.json' },
    api: { type: 'string', default: '4310' }, // the port of your node's API
    network: { type: 'string', default: 'testnet' }, // or local, for trying things on one computer
    fee: { type: 'string' }, // normally the lowest fee for the payment's size
    yes: { type: 'boolean', default: false }, // send without asking first, for scripts
    words: { type: 'boolean', default: false }, // export-backup: show the 24 words
    all: { type: 'boolean', default: false }, // history: every payment the node lists
  },
  });
} catch (error) {
  // A wrong option: one line with the fix, never a stack trace.
  const text = String(error.message ?? error);
  const unknown = text.match(/Unknown option '([^']+)'/), missing = text.match(/Option '([^' ]+)[^']*' argument missing/);
  console.error(unknown ? `${RUN} doesn't know the option ${unknown[1]}.\nRun ${RUN} help to see the options.`
    : missing ? `The option ${missing[1]} needs a value after it. Run ${RUN} help for examples.` : text);
  process.exit(1);
}
let { values: options, positionals: [command, ...words] } = parsed;
const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
// Every panel ends with the network's tag, such as TESTNET, so the amounts don't need to say it.
const walletPanel = (title, rows) => panel(title, rows, undefined, options.network);

// --- Amounts and addresses ------------------------------------------------------------------------------------------
function toUnits(amount) {
  const match = /^(\d{1,11})(?:\.(\d{1,8}))?$/.exec(amount ?? '');
  if (!match) throw new Error('Write the amount like 5 or 0.25, with at most 8 digits after the point.');
  const units = BigInt(match[1]) * COIN + BigInt((match[2] ?? '').padEnd(8, '0'));
  if (!units) throw new Error('The amount must be more than 0.');
  return units;
}
const toCoins = units => {
  const v = BigInt(units), whole = (v / COIN).toLocaleString('en-GB'), part = String(v % COIN).padStart(8, '0').replace(/0+$/, '');
  return part ? `${whole}.${part}` : whole;
};
const money = units => `${toCoins(units)} ${UNIT}`;
const short = address => `${address.slice(0, 8)}…${address.slice(-4)}`;
const when = time => (time ? new Date(time * 1000).toISOString().slice(0, 16).replace('T', ' ') : 'waiting');

// An address, or a payment link from a QR code (nostra:0x…?amount=1.5).
function readRecipient(input) {
  const link = /^(?:web\+)?nostra:(?:\/\/)?(0x[0-9a-f]{64})(?:\?(.*))?$/.exec(input ?? '');
  const address = link ? link[1] : input;
  try {
    decodeAddress(address);
  } catch {
    throw new Error("That isn't a Nostra address. It starts with 0x and has 64 more characters (0–9 and a–f).");
  }
  return { address, amount: link ? new URLSearchParams(link[2] ?? '').get('amount') : null };
}

// --- The node -------------------------------------------------------------------------------------------------------
async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:${options.api}/api/${path}`, body && { method: 'POST', body: JSON.stringify(body) })
    .catch(() => { throw new Error(`No node answers on port ${options.api}.\nStart one first (nostra node, or nostra mine), or choose another with --api.`); });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
}

// The fee from --fee, or the lowest a node takes for this many bytes.
function chooseFee(size) {
  const lowest = minFee(size);
  if (options.fee === undefined) return lowest;
  const fee = toUnits(options.fee);
  if (fee < lowest) throw new Error(`The fee must be at least ${money(lowest)} for ${size.toLocaleString('en-GB')} bytes.`);
  return fee;
}

// Checks the node is on our network, and reads the account.
async function prepare() {
  const network = Object.hasOwn(NETWORKS, options.network) && NETWORKS[options.network];
  if (!network) throw new Error(`--network must be one of: ${Object.keys(NETWORKS).join(', ')}.`);
  const wallet = readWallet(options.file);
  const status = await api('status');
  if (status.network !== network.name) throw new Error(`Your node is on ${status.network}. Choose the same one with --network.`);
  // Signed payments are valid for about a day of blocks, so one that never got in can't be used much later.
  return { wallet, network, account: await api(`accounts/${wallet.address}`), expires: expiryFrom(network, status.height) };
}

// --- Asking ---------------------------------------------------------------------------------------------------------
// A yes or no question. Return alone gives `otherwise`.
async function confirm(question, otherwise = false) {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const answer = (await reader.question(question)).trim();
  reader.close();
  return answer ? /^(y|yes)$/i.test(answer) : otherwise;
}

async function newPassword() {
  if (!process.env.NOSTRA_PASSWORD) console.error(`Choose a password of at least 16 characters, for example: ${suggestPassword()}`);
  const password = await askPassword('Password: ');
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  if (await askPassword('Type it again: ') !== password) throw new Error("The passwords aren't the same.");
  return password;
}

async function writeNew(entropy, password) {
  if (existsSync(options.file)) throw new Error(`${options.file} already has a wallet. Choose another file with --file.`);
  const address = addressFor(entropy);
  const vault = await lockVault({ address, secret: { kind: 'phrase', entropy, generation: 0 }, password });
  try {
    writeFileSync(options.file, JSON.stringify(vault, null, 2), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    throw error.code === 'EEXIST' ? new Error(`${options.file} already has a wallet. Choose another file with --file.`) : error;
  }
  return address;
}

// The 24 words, numbered, four to a row. In a terminal they're shown on a screen of their own, which is gone again
// once you press Return, so they don't stay in the terminal's scrollback.
async function showWords(phrase) {
  const list = phrase.split(' ').map((word, i) => `${dim(String(i + 1).padStart(2))} ${bold(word.padEnd(9))}`);
  const rows = Array.from({ length: 6 }, (_, r) => `  ${[0, 6, 12, 18].map(c => list[r + c]).join('   ')}`);
  const text = [
    walletPanel('YOUR 24 BACKUP WORDS', []),
    '',
    ...rows,
    '',
    `  ${amber('Write them on paper, in this order, and keep it somewhere safe.')}`,
    `  ${dim('Anyone with these words can spend your ' + UNIT + '. Without them, a lost wallet file')}`,
    `  ${dim('stays lost. They also work in the Nostra wallet app. Never type them into a website.')}`,
  ].join('\n');
  if (!tty) return console.log(text);
  process.stdout.write('\x1b[?1049h\x1b[H\x1b[2J');
  console.log(`\n${text}\n`);
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  await reader.question(`  ${light('Press Return once they’re written down.')} `);
  reader.close();
  process.stdout.write('\x1b[?1049l');
}

// A QR code drawn with half blocks, two rows of modules a line, with its quiet border. Dark modules are drawn dark
// on a light square, so it scans in a dark or a light terminal.
function qrText(message) {
  const dark = qrMatrix(message), size = dark.length + 8;
  const at = (x, y) => x >= 4 && y >= 4 && x < size - 4 && y < size - 4 && dark[y - 4][x - 4];
  const lines = [];
  for (let y = 0; y < size; y += 2) {
    let line = '';
    for (let x = 0; x < size; x++) {
      const top = at(x, y), bottom = y + 1 < size && at(x, y + 1);
      line += colours ? (top ? (bottom ? ' ' : '▄') : bottom ? '▀' : '█') : (top ? (bottom ? '█' : '▀') : bottom ? '▄' : ' ');
    }
    // In colour: light blocks on a dark background. Without colour: assume a light terminal and draw the dark modules.
    lines.push(colours ? `  \x1b[38;5;231m\x1b[48;5;16m${line}\x1b[0m` : `  ${line}`);
  }
  return lines.join('\n');
}

// --- The commands ---------------------------------------------------------------------------------------------------
const commands = {
  async new() {
    if (existsSync(options.file)) throw new Error(`${options.file} already has a wallet. Choose another file with --file.`);
    const password = await newPassword();
    const entropy = newEntropy();
    const address = await writeNew(entropy, password);
    console.log(walletPanel('NEW WALLET', [
      ['Address', bold(address)],
      ['Saved in', resolve(options.file)],
      ['Locked by', 'your password (scrypt and AES-256-GCM)'],
    ]));
    if (tty && await confirm(`\n  Show your 24 backup words now, to write them down? ${dim('[Y/n]')} `, true)) await showWords(entropyToPhrase(entropy));
    else console.log(`\n  ${amber('Write down your 24 backup words:')} ${RUN} export-backup --words`);
    entropy.fill(0);
    console.log(`  ${dim('Without the wallet file and its password, or the 24 words, the ' + UNIT + ' are lost.')}`);
  },

  async address() {
    console.log(readWallet(options.file).address);
  },

  async receive() {
    const { address } = readWallet(options.file);
    const amount = words[0] ? toUnits(words[0]) : null;
    const link = amount ? `nostra:${address}?amount=${toCoins(amount).replaceAll(',', '')}` : address;
    console.log(walletPanel('RECEIVE', [['Address', bold(address)], ...(amount ? [['Asking for', money(amount)]] : [])]));
    console.log('');
    console.log(qrText(link));
    console.log(`\n  ${dim(amount ? 'The code holds a payment link with the amount. Any Nostra wallet can read it.' : 'Send this address to whoever pays you, or let them scan the code.')}`);
  },

  async balance() {
    const { address } = readWallet(options.file);
    const account = await api(`accounts/${address}`);
    const waiting = (account.payments ?? []).filter(p => !p.height && p.from === address);
    const out = waiting.reduce((sum, p) => sum + BigInt(p.amount) + BigInt(p.fee), 0n);
    const locked = BigInt(account.balance) - BigInt(account.spendable);
    console.log(walletPanel('BALANCE', [
      ['Balance', bold(lilac(money(account.balance)))],
      ['Spendable', `${money(account.spendable)}${locked > 0n ? dim(`   ${money(locked)} of mining rewards still unlocking`) : ''}`],
      ...(waiting.length ? [['Waiting', amber(`${waiting.length} payment${waiting.length === 1 ? '' : 's'} out, ${money(out)} with fees`)]] : []),
      ['Mined', `${(account.mined?.count ?? 0).toLocaleString('en-GB')} block${account.mined?.count === 1 ? '' : 's'}`],
      ['Payments', (account.count ?? 0).toLocaleString('en-GB')],
      ...(account.generation ? [['Keys', `changed ${account.generation} time${account.generation === 1 ? '' : 's'}${account.keyChangeWaiting ? amber('  (a change is waiting)') : ''}`]] : []),
      ['Address', dim(address)],
    ]));
  },

  async send() {
    const [input, amountWord] = words;
    if (!input) throw new Error(`Write who to pay and how much: ${RUN} send <address> <amount>`);
    const { address: to, amount: linked } = readRecipient(input);
    const amount = toUnits(amountWord ?? linked ?? '');
    const { wallet, network, account, expires } = await prepare();
    if (to === wallet.address) throw new Error("That's this wallet's own address.");
    const fee = chooseFee(FORMS[account.keysStored ? 2 : 1].size);
    const left = BigInt(account.spendable) - amount - fee;
    if (left < 0n) throw new Error(`This account doesn't have enough it can spend: ${money(account.spendable)}, and this needs ${money(amount + fee)} with the fee.`);
    if (!options.yes) {
      if (!tty) throw new Error('send shows the payment and asks before it sends. In a script, add --yes.');
      console.log(walletPanel('SEND', [
        ['To', bold(to)],
        ['Amount', bold(money(amount))],
        ['Fee', `${money(fee)} ${dim('(the lowest for its size)')}`],
        ['Total', money(amount + fee)],
        ['Left after', money(left)],
      ]));
      if (!await confirm(`\n  Send it? ${dim('[y/N]')} `)) return console.log('  Not sent.');
    }
    const keys = await openWallet(options.file, account.generation);
    // Once the chain keeps this account's keys, the payment leaves them out and is about 2 KB smaller.
    const from = account.keysStored ? wallet.address : undefined;
    const payment = signPayment(keys, { to, amount, fee, nonce: BigInt(account.nextNonce), from, expires }, network);
    const { id } = await api('payments', { payment: toHex(payment) });
    console.log(`  ${green('✓')} Sent ${bold(money(amount))} to ${short(to)}, with a fee of ${money(fee)}.`);
    console.log(`  ${dim('Payment')} ${id}`);
    console.log(`  ${dim('It counts once it is in a block, usually within a minute or two:')} ${RUN} history`);
  },

  async history() {
    const { address } = readWallet(options.file);
    const account = await api(`accounts/${address}`);
    const list = account.payments ?? [];
    const shown = options.all ? list : list.slice(0, 20);
    const rows = shown.map(p => {
      const kind = p.kind === 'keyChange' ? 'key' : p.from === address && p.to === address ? 'self' : p.from === address ? 'out' : 'in';
      const sign = { out: amber('▲ sent    '), in: green('▼ received'), key: light('◆ new keys'), self: dim('● to self ') }[kind];
      const value = kind === 'key' ? '-'.padStart(16) : `${kind === 'out' ? '−' : '+'}${toCoins(p.amount)}`.padStart(16);
      const other = kind === 'out' ? `to ${short(p.to)}` : kind === 'in' ? `from ${short(p.from)}` : '';
      const fee = p.from === address ? dim(`fee ${toCoins(p.fee)}`) : '';
      const status = p.height ? dim(`#${p.height.toLocaleString('en-GB')}`) : amber('waiting');
      return `  ${dim(when(p.time))}  ${sign}  ${bold(value)} ${UNIT}  ${pad(other, 19)}  ${pad(fee, 14)}  ${status}`;
    });
    console.log(walletPanel('HISTORY', []));
    if (!rows.length) console.log(`  ${dim('No payments yet.')}`);
    else console.log(rows.join('\n'));
    const more = account.count > shown.length ? `  ${dim(`${shown.length} of ${account.count.toLocaleString('en-GB')} payments.${list.length > shown.length ? ' --all shows every one the node lists.' : ''}`)}` : '';
    if (more) console.log(more);
    if (account.mined?.count) console.log(`  ${dim('Mined')} ${account.mined.count.toLocaleString('en-GB')} block${account.mined.count === 1 ? '' : 's'}${dim(', not listed here.')}`);
  },

  async restore() {
    if (existsSync(options.file)) throw new Error(`${options.file} already has a wallet. Choose another file with --file, or move that one first.`);
    const typed = await askHidden(`Type your 24 words, with spaces between them ${tty ? '(nothing shows while you type)' : ''}: `, process.env.NOSTRA_WORDS);
    const entropy = phraseToEntropy(typed);
    console.error(`${green('✓')} The words check out. Address: ${addressFor(entropy)}`);
    const password = await newPassword();
    const address = await writeNew(entropy, password);
    entropy.fill(0);
    console.log(walletPanel('RESTORED', [
      ['Address', bold(address)],
      ['Saved in', resolve(options.file)],
      ['Keys', 'every key generation comes from the same words'],
    ]));
  },

  async 'export-backup'() {
    const wallet = readWallet(options.file);
    if (options.words) {
      if (!isVault(wallet)) throw new Error('This wallet file is from before 24-word backups, so it has no words. Make a new wallet and send your N to it.');
      const secret = await openVault(wallet, await askPassword('Password: '));
      if (secret.kind !== 'phrase') throw new Error('This wallet file only holds its keys, not 24 words.');
      try { await showWords(entropyToPhrase(secret.entropy)); } finally { secret.entropy.fill(0); }
      return;
    }
    // Checks the password first, so you know the copy opens.
    await openWallet(options.file, 0, await askPassword('Password: '));
    const target = words[0] ?? `nostra-wallet-backup-${new Date().toISOString().slice(0, 10)}.json`;
    try {
      writeFileSync(target, readFileSync(options.file), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      throw error.code === 'EEXIST' ? new Error(`${target} already exists. Choose another name: ${RUN} export-backup <file>`) : error;
    }
    console.log(walletPanel('BACKUP', [
      ['Saved in', bold(resolve(target))],
      ['Locked by', 'the same password'],
      ['Opens in', isVault(wallet) ? 'this wallet, or the Nostra wallet app (Restore, then Wallet file)' : 'this wallet'],
    ]));
    console.log(`  ${dim('Keep it on a USB stick or another computer. It is no use to anyone without the password.')}`);
  },

  // New keys for the same address. Both current keys sign the change, and the old keys stop working once it's in a block.
  async 'change-keys'() {
    const { wallet, network, account, expires } = await prepare();
    const fee = chooseFee(FORMS[account.keysStored ? 3 : 4].size);
    if (account.keyChangeWaiting) throw new Error('A key change is already waiting. Wait for the next block.');
    const { generation } = account;
    const password = await askPassword('Password: ');
    let keys, next;
    if (isVault(wallet)) {
      const secret = await openVault(wallet, password);
      if (secret.kind !== 'phrase') throw new Error('This wallet file only has its first keys. Open it in the wallet app to change keys.');
      // The next keys come from the same 24 words, so nothing new needs saving.
      [keys, next] = [keysFor(secret.entropy, generation), keysFor(secret.entropy, generation + 1)];
      secret.entropy.fill(0);
    } else {
      keys = await openWallet(options.file, generation, password);
      next = createKeys();
      // Saved before sending, so the new keys can't be lost. Keys from a change that never got in are replaced.
      saveWallet(options.file, { ...wallet, later: [...(wallet.later ?? []).slice(0, generation), JSON.parse(await exportBackup(next, password))] });
    }
    const from = account.keysStored ? wallet.address : undefined;
    const change = signKeyChange(keys, { next, generation, fee, nonce: BigInt(account.nextNonce), from, expires }, network);
    const { id } = await api('keys', { change: toHex(change) });
    console.log(`  ${green('✓')} Sent a key change: generation ${generation} to ${generation + 1}. Your address stays ${wallet.address}.`);
    console.log(`  ${dim('Once it’s in a block, the old keys stop working.')}\n  ${dim('Key change')} ${id}`);
  },
};
commands.pay = async () => { options.yes = true; return commands.send(); }; // the old name, for scripts: no question
commands.help = async () => console.log(HELP());

try {
  if (options.help && !command) { console.log(HELP()); process.exit(0); }
  if (options.help) command = 'help';
  if (!Object.hasOwn(commands, command ?? '')) throw new Error(command ? `${RUN} doesn't know "${command}".\n\n${HELP()}` : HELP());
  await commands[command]();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
