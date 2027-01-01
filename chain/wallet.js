// The terminal wallet. Your keys are locked with your password in the wallet file and never leave this computer.
// The only secret it ever shows is the 24 backup words, and only when you ask for them. See README.md for examples.
// Every payment is signed here with two post-quantum signatures, ML-DSA-65 and SLH-DSA-SHA2-128s, and only the
// signed payment goes to the node.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { exportBackup, suggestPassword } from './backup.js';
import { decodeAddress } from './address.js';
import { fromHex, toHex } from './bytes.js';
import { addressOf, carried, checkHash, checkLattice, createKeys, decodePayment, FORMS, signKeyChange, signPayment } from './payment.js';
import { addressFor, entropyToPhrase, keysFor, newEntropy, phraseToEntropy, wipeKeys } from './phrase.js';
import { qrMatrix } from './qr.js';
import { believableHeight, plannedHeight } from './believable.js';
import { keyOf, networkOf, optionLines, printed, readOptions, settle, startNode, WALLET_COMMANDS, WALLET_OPTIONS } from './options.js';
import { COIN, DEFAULT_NETWORK, expiryFrom, minFee, NETWORKS } from './rules.js';
import { amber, bold, colours, CONTROL, dim, green, light, lilac, pad, panel, parseClean, red, table } from './style.js';
import { isVault, lockVault, openVault, passwordProblem } from './vault.js';
import { askHidden, askLine, askPassword, bytesOf, checkOwn, isChecked, keyListProblem, markChecked, openWallet, ownPublicKeys, readWallet, saveWallet } from './wallet-file.js';
import { MAIN, nameProblem, walletStore } from './wallet-store.js';

const LAUNCHED = Boolean(process.env.NOSTRA_LAUNCHER); // started as `nostra wallet …`
const RUN = LAUNCHED ? 'nostra wallet' : 'node wallet.js'; // how the user started it
const RUN_TX = LAUNCHED ? 'nostra tx' : 'node wallet.js tx';
const UNIT = 'N';
const SIGNATURES = 'ML-DSA-65 and SLH-DSA-SHA2-128s';
const EXPLORER = { mainnet: 'https://explorer.nostra.sh', testnet: 'https://testnet.nostra.sh' }; // where a payment can be looked up, for networks that have one
const MAIN_FILE = process.env.NOSTRA_WALLET ?? 'wallet.json';
const store = walletStore({ mainFile: MAIN_FILE, folder: process.env.NOSTRA_WALLETS || undefined });

// Everything below about commands and options comes from one table (options.js).
const NAMES = Object.keys(WALLET_COMMANDS);
const HELP = () => [
  ...[...new Set(Object.values(WALLET_COMMANDS).map(c => c.group).filter(Boolean))].map(title => `${panel(title, Object.entries(WALLET_COMMANDS).filter(([, c]) => c.group === title)
    .flatMap(([name, c]) => [[`${RUN} ${name}${c.args ? ` ${c.args}` : ''}`, c.what], ...(name === 'export-backup' ? [[`${RUN} export-backup --words`, 'show the 24 backup words']] : [])]), 80)}\n`),
  panel('OPTIONS', optionLines(WALLET_OPTIONS, { on: NETWORKS[options.network] ?? NETWORKS[DEFAULT_NETWORK] })
    .map(([name, what]) => [name, name.startsWith('--wallet') ? `which wallet (now ${safely(() => store.default(), MAIN)}). Short: -w` : what]), 80),
  '',
  `  ${dim(`Help for one command: ${RUN} send --help`)}`,
  `  ${dim('Payments are signed on this computer with two post-quantum signatures:')}`,
  `  ${dim(`${SIGNATURES}.`)}`,
].join('\n');
// One command's own help: how it is written, and the options it takes.
const helpOf = name => {
  const c = WALLET_COMMANDS[name], lines = optionLines(WALLET_OPTIONS, { on: NETWORKS[options.network] ?? NETWORKS[DEFAULT_NETWORK], only: (key, o) => c.options?.includes(key) || o.all });
  const own = lines.filter(([line]) => c.options?.includes(/^--([a-z-]+)/.exec(line)[1])), all = lines.filter(line => !own.includes(line));
  const row = ([line, what]) => `  ${line.padEnd(22)}${what}`;
  return [`${started(name)}: ${c.what}`, '', `  ${started(name)}${c.args ? ` ${c.args}` : ''}`, ...(own.length ? ['', ...own.map(row)] : []), '', 'For every wallet command', ...all.map(row), ...(c.more ? ['', ...c.more] : [])].join('\n');
};
const whyNoDefault = () => { try { store.default(); return ''; } catch (error) { return error.message; } };
function safely(work, otherwise) { try { return work(); } catch { return otherwise; } }

// --- What was typed -------------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const started = name => (name === 'tx' ? RUN_TX : name ? `${RUN} ${name}` : RUN);
const wantsJson = argv.includes('--json');
const refuse = message => { console.error(wantsJson ? JSON.stringify({ error: message }) : message); process.exit(1); };
let read;
try {
  read = readOptions(WALLET_OPTIONS, argv, started(Object.hasOwn(WALLET_COMMANDS, argv[0] ?? '') ? argv[0] : null));
  // A command takes only the options it uses, and only the words it needs (1.2.5: `send --name savings` paid from the main wallet,
  // and `send <address> 1 500` sent 1).
  const [name, ...rest] = read.positionals, c = Object.hasOwn(WALLET_COMMANDS, name ?? '') ? WALLET_COMMANDS[name] : null;
  if (c && !read.values.help) {
    for (const key of read.given) {
      if (key === 'help' || WALLET_OPTIONS[key].all || c.options?.includes(key)) continue;
      if (key === 'name') throw new Error(`--name is only for a new wallet. To use a wallet you have, write --wallet ${read.values.name}.`);
      throw new Error(`${started(name)} doesn't use --${key}. See ${started(name)} --help.`);
    }
    // Only a number after an amount is shown again: another word can be a password or the 24 words, which don't belong in a log.
    if (rest.length > (c.max ?? 0)) throw new Error(`${started(name)} has a word too many${!rest[c.max ?? 0] || (c.args?.includes('amount') && /^[\d.,]{1,20}$/.test(rest[c.max ?? 0])) ? `: "${rest[c.max ?? 0]}"` : ''}. ${c.extra ? `${c.extra} ` : ''}See ${started(name)} --help.`);
  }
  read.values = settle(WALLET_OPTIONS, read.values);
  // The file's name stands on the panel that asks before a payment: with line breaks or colour codes in it, it could draw other rows over
  // the real ones (1.2.7).
  if (read.values.file?.search(CONTROL) >= 0) throw new Error('The file name after --file has characters in it that can\'t be shown (a line break or a control code). Rename the file first.');
  // `use` takes a name, and one place for a new wallet is enough: what would be left out without a word is refused (1.2.7).
  if (c && !read.values.help) {
    if (name === 'use') for (const key of ['file', 'wallet']) if (read.given.has(key)) throw new Error(`${started(name)} takes the name of a wallet from the list, without --${key}: ${RUN} use <name>. ${RUN} list shows them.`);
    if (c.options?.includes('name')) {
      const { name: called, wallet, file } = read.values;
      if (file !== undefined && (called !== undefined || wallet !== undefined)) throw new Error('Give the new wallet a name with --name, or a file with --file, not both.');
      if (called !== undefined && wallet !== undefined && called !== wallet) throw new Error('--name and --wallet give the new wallet two different names. Use --name.');
    }
  }
} catch (error) {
  refuse(error.message);
}
const { values: options, positionals: [typed, ...words] } = read;
const typedApi = options.api; // what was typed, for the commands this one prints
options.api ??= process.env.NOSTRA_API || undefined;
const command = options.help ? 'help' : typed;
const about = options.help ? typed : words[0]; // help: which command
// Commands for people to run next, on the same network, node and wallet as this one.
// The default wallet is named too when there are others: `use` may choose another one before the command is run (1.2.7).
let byDefault; // set where the wallet is chosen
const nextTx = id => printed(`${RUN_TX} ${String(id).slice(0, 10)}`, { network: options.network, api: typedApi, file: options.file, wallet: options.wallet ?? byDefault }); // the wallet too: a payment that waits is found in its own list
const nextOf = (what, wallet = options.wallet ?? byDefault) => printed(`${RUN} ${what}`, { network: options.network, api: typedApi, file: options.file, wallet });
const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
// Every panel ends with the network's tag, such as TESTNET, so the amounts don't need to say it.
const walletPanel = (title, rows) => panel(title, rows, undefined, options.network);
// One answer, as JSON for scripts or as a panel for people.
const answer = (data, show) => (options.json ? console.log(JSON.stringify(data, null, 2)) : show());

// --- Which wallet ---------------------------------------------------------------------------------------------------
// --file <path> takes any wallet file. Otherwise wallets go by name: --wallet <name>, or the default wallet.
function noWallet(name) {
  const yours = store.names();
  if (!yours.length) return new Error(`There is no wallet on this computer yet. Make one with: ${RUN} new`);
  return new Error(`There is no wallet called “${name}”. Your wallet${yours.length === 1 ? ' is' : 's are'}: ${yours.join(', ')}. To make it: ${RUN} create --name ${nameProblem(name) ? 'savings' : name}`);
}
function chosen() {
  if (options.file !== undefined) {
    if (options.wallet !== undefined) throw new Error('Choose the wallet by name with --wallet, or by its file with --file, not both.');
    return { name: basename(options.file).replace(/\.json$/i, ''), file: options.file };
  }
  const name = options.wallet ?? store.default();
  if (!store.has(name)) throw noWallet(name);
  if (options.wallet === undefined && (name !== MAIN || store.names().length > 1)) byDefault = name;
  return { name, file: store.fileOf(name) };
}
// The wallet a command works on, read from its file (nothing secret: that needs the password).
function current() {
  const { name, file } = chosen();
  return { name, file, wallet: readWallet(file) };
}
// Where a new wallet goes: --file, or the name after --name (or --wallet). With no name, it's the main wallet.
function making() {
  const taken = (what, hint) => new Error(`${what} already has a wallet. ${hint}`);
  if (options.file !== undefined) {
    if (existsSync(options.file)) throw taken(options.file, 'Choose another file with --file.');
    return { name: basename(options.file).replace(/\.json$/i, ''), file: options.file };
  }
  const name = options.name ?? options.wallet ?? MAIN;
  if (name !== MAIN && nameProblem(name)) throw new Error(nameProblem(name));
  if (store.has(name) || existsSync(store.fileOf(name))) throw taken(name === MAIN ? store.fileOf(MAIN) : `The name “${name}”`, `Give the new one its own name: ${RUN} create --name savings`);
  return { name, file: store.fileOf(name) };
}

// --- Amounts and addresses ------------------------------------------------------------------------------------------
function toUnits(amount, isFee = false) {
  const match = /^(\d{1,11})(?:\.(\d{1,8}))?$/.exec(amount ?? '');
  if (!match) throw new Error(`Write the ${isFee ? 'fee like 0.002' : 'amount like 5 or 0.25'}, with at most 8 digits after the point.`);
  const units = BigInt(match[1]) * COIN + BigInt((match[2] ?? '').padEnd(8, '0'));
  if (!units && !isFee) throw new Error('The amount must be more than 0.'); // a fee of 0 is answered with the lowest one (chooseFee)
  return units;
}
const toCoins = units => {
  const v = BigInt(units), whole = (v / COIN).toLocaleString('en-GB'), part = String(v % COIN).padStart(8, '0').replace(/0+$/, '');
  return part ? `${whole}.${part}` : whole;
};
const plain = units => toCoins(units).replaceAll(',', ''); // for JSON and payment links: digits and a point only
const money = units => `${toCoins(units)} ${UNIT}`;
const short = address => `${address.slice(0, 8)}…${address.slice(-4)}`;
const when = time => (time ? new Date(time * 1000).toISOString().slice(0, 16).replace('T', ' ') : 'waiting');
const many = (count, word) => `${count.toLocaleString('en-GB')} ${word}${count === 1 ? '' : 's'}`;

// An address, or a payment link from a QR code (nostra:0x…?network=testnet&amount=1.5). The same address is good on every network, so a
// link that names one is paid only there (1.2.5: before, a link for testnet N was paid with real ones). An older link names none. The
// network comes first: a terminal cuts a link without quotes at the "&", and then only the amount is missing.
function readRecipient(input) {
  const link = /^(?:web\+)?nostra:(?:\/\/)?(0x[0-9a-f]{64})(?:\?(.*))?$/.exec(input ?? '');
  const address = link ? link[1] : input;
  try {
    decodeAddress(address);
  } catch {
    if (/^0x[0-9a-fA-F]{40}$/.test(address ?? '')) throw new Error("That's an Ethereum address (40 characters). A Nostra address is longer: 0x and 64 more characters. Nothing was sent.");
    if (/^0x[0-9a-fA-F]{64}$/.test(address ?? '')) throw new Error("That isn't a Nostra address: write it in small letters (0–9 and a–f), exactly as the wallet shows it.");
    throw new Error("That isn't a Nostra address. It starts with 0x and has 64 more characters (0–9 and a–f).");
  }
  const asks = new URLSearchParams(link?.[2] ?? ''), on = asks.get('network'), keys = [...asks.keys()];
  // Some terminals cut a link at the "&" or the "=", Windows even in quotes. What is left must not be read as a link that names no network.
  if (link && (link[2] === '' || on === '' || asks.get('amount') === '')) throw new Error('This link was cut off on its way here. Write the address and the amount as two words instead, and --network for its network. Nothing was sent.');
  const plainly = key => key.toLowerCase().replace(/^amp;/, '');
  // Cut in the middle of a word ("?amount=1.5&net"), it would be read as a link that names no network. `note` is the wallet app's (1.2.7).
  if (keys.some(key => !['network', 'amount', 'note'].includes(plainly(key)))) throw new Error('This link has a part this wallet doesn’t know, or it was cut off on its way here. Write the address and the amount as two words instead, and --network for its network. Nothing was sent.');
  if (keys.some((key, i) => ['network', 'amount'].includes(plainly(key)) && (key !== plainly(key) || keys.indexOf(key) !== i))) throw new Error('This link isn’t written the way a payment link is. Ask for a new one, or write the address and the amount as two words. Nothing was sent.');
  if (on !== null && on !== options.network) {
    const known = Object.hasOwn(NETWORKS, on);
    throw new Error(`This link asks for a payment on ${known ? `the ${on}` : 'a network this wallet doesn’t know'}, and this command is for the ${options.network}. Nothing was sent.${known ? ` To pay it there, add --network ${on}.` : ''}`);
  }
  return { address, amount: asks.get('amount') };
}

// --- The node -------------------------------------------------------------------------------------------------------
// Where the wallet asks: a node on this computer when one answers, else the public testnet API. Either way the
// keys stay here: payments are signed on this computer and only the signed payment is sent.
//   --api 4310                          the API port of a node on this computer
//   --api https://wallet.nostra.sh/api  any Nostra API, over https (http only for this computer)
//   --api public                        the public testnet API, even when a node runs here
const PUBLIC_API = 'https://wallet.nostra.sh/api';
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
let base = null;
async function findApi() {
  if (base) return base;
  const asked = options.api;
  if (asked) {
    if (/^\d+$/.test(asked) && !(Number(asked) >= 1 && Number(asked) <= 65535)) throw new Error('--api: a port is a number from 1 to 65535.');
    if (/^\d{1,5}$/.test(asked)) return (base = `http://127.0.0.1:${asked}/api`);
    if (asked === 'public') {
      if (options.network !== 'testnet') throw new Error('--api public is the testnet\'s public API. For this network, give your own node\'s port or an https address.');
      return (base = PUBLIC_API);
    }
    let url;
    try { url = new URL(asked); } catch { throw new Error(`--api takes a port (${theNetwork().api}) or an https address${options.network === 'testnet' ? ' (https://wallet.nostra.sh/api), or the word public' : ''}.`); }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.includes(url.hostname))) throw new Error('--api: use an https address. Plain http is only for a node on this computer.');
    return (base = asked.replace(/\/+$/, ''));
  }
  // Nothing chosen: the node on this computer when it answers and has caught up, else the public testnet API.
  const port = (Object.hasOwn(NETWORKS, options.network) && NETWORKS[options.network].api) || 4310; // each network's node has its own API port
  const here = `http://127.0.0.1:${port}/api`;
  const local = await fetch(`${here}/status`, { signal: AbortSignal.timeout(1500) }).then(r => (r.ok ? r.json() : null), () => null);
  if (local && (local.synced !== false || options.network !== 'testnet')) return (base = here);
  if (options.network !== 'testnet') throw new Error(`No node answers on port ${port}. Start one first (${startNode(options.network)}), or choose another with --api.`);
  console.error(`${local ? `The node on this computer is still catching up (block ${local.height})` : 'No node on this computer'}, so this asks the public testnet API (wallet.nostra.sh). Your keys stay here.`);
  return (base = PUBLIC_API);
}
// An answer's text, at most MAX_ANSWER bytes: a real one is well under 100 KB, and one without an end would fill this
// computer's memory (1.2.4).
const MAX_ANSWER = 2_000_000;
async function capped(response, host) {
  const parts = [];
  let size = 0;
  try {
    for await (const part of response.body ?? []) {
      size += part.length;
      if (size > MAX_ANSWER) break; // leaving the loop closes the connection
      parts.push(part);
    }
  } catch {
    throw new Error(`${host} stopped in the middle of its answer. Try again in a moment.`);
  }
  if (size > MAX_ANSWER) throw new Error(`The answer from ${host} is far too long. Choose another node with --api.`);
  return Buffer.concat(parts).toString('utf8');
}

// What a node says about an account, checked once, before anything shows it, counts with it or signs by it (1.2.4:
// a counter written "0x2" was shown as one thing and signed as another, and the text "false" for
// `keysStored` chose the wrong form). Amounts and counters are plain decimal text, `keysStored` is true or false, and the
// key generation is a whole number, as every node of ours writes them. Anything else is refused whole.
const DECIMAL = /^(0|[1-9]\d{0,19})$/, HEX64 = /^[0-9a-f]{64}$/, ADDRESS = /^0x[0-9a-f]{64}$/;
async function readAccount(address) {
  const account = await api(`accounts/${address}`);
  const wrong = what => new Error(`The node’s answer about this account isn’t right (${what}). Nothing was signed. Use your own node (--api <port>), or another one.`);
  for (const field of ['balance', 'spendable', 'nonce', 'nextNonce']) if (typeof account[field] !== 'string' || !DECIMAL.test(account[field])) throw wrong(field);
  if (BigInt(account.spendable) > BigInt(account.balance)) throw wrong('spendable'); // more to spend than there is (1.2.7)
  if (typeof account.keysStored !== 'boolean') throw wrong('keysStored');
  if (!Number.isInteger(account.generation) || account.generation < 0 || account.generation > 0xffff_ffff) throw wrong('generation');
  const whole = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const payment = q => q && typeof q === 'object' && typeof q.id === 'string' && HEX64.test(q.id) && ADDRESS.test(q.from) && ADDRESS.test(q.to)
    && ['amount', 'fee', 'nonce'].every(field => typeof q[field] === 'string' && DECIMAL.test(q[field]))
    && (q.height === null || q.height === undefined || whole(q.height));
  const list = account.payments ?? [];
  if (!Array.isArray(list) || !list.every(payment)) throw wrong('payments');
  if (account.lastSent !== null && account.lastSent !== undefined && !payment(account.lastSent)) throw wrong('lastSent');
  const numbers = q => q && { ...q, height: q.height ?? null, time: whole(q.time), confirmations: whole(q.confirmations) ?? 0 };
  return { ...account, keyChangeWaiting: account.keyChangeWaiting === true, count: whole(account.count) ?? 0, mined: { ...account.mined, count: whole(account.mined?.count) ?? 0 },
    payments: list.map(numbers), lastSent: numbers(account.lastSent) ?? null };
}

// Errors from before a connection stood: nothing left this computer.
const notSent = error => ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code);
// One question to the node. Problems come back in plain words, with `status` when the node itself said no.
async function api(path, body) {
  const at = await findApi(), own = at.startsWith('http://');
  const ask = () => fetch(`${at}/${path}`, { ...(body && { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), signal: AbortSignal.timeout(20_000) });
  // Signing keeps this program busy for seconds, on a slow computer for longer than a node keeps an idle connection open (5 s).
  // So before something is sent, what happened to the connection meanwhile is looked at, and if it broke anyway the same bytes go
  // once more: the same payment or key change can only go in once (1.2.5: before, every send failed on such a computer, with
  // "no node answers").
  if (body) await new Promise(done => setTimeout(done, 20));
  // `retried`: the bytes went out twice, so "already sent" can be about the first time. `maybe`: they may have arrived, though no answer
  // came back that says so (a timeout, a connection that broke, a server's error page).
  let retried = false, maybe = Boolean(body);
  const response = await ask().catch(error => { if (error.name === 'TimeoutError') throw error; retried = !notSent(error); return ask(); })
    .catch(error => { if (!retried && notSent(error)) maybe = false; throw Object.assign(new Error(own ? `No node answers at ${at}. Start one first (${startNode(options.network)}), or choose another with --api.` : `${new URL(at).host} doesn’t answer. Check the internet connection, or choose a node with --api.`), { noAnswer: true, maybe }); });
  const text = await capped(response, new URL(at).host).catch(error => { throw Object.assign(error, { noAnswer: true, maybe }); });
  const answered = safely(() => parseClean(text), null); // no control characters from the node (1.2.4)
  if (!response.ok || !answered || typeof answered !== 'object') {
    // A website, or a node's address without /api at its end (1.2.5: it said "answered 200. Try again in a moment.").
    const noApi = !new URL(at).pathname.endsWith('/api') && (response.ok || (response.status === 404 && [undefined, "This address doesn't exist."].includes(answered?.error)));
    if (noApi || response.ok) throw Object.assign(new Error(noApi ? `${at} isn't a node's API. Add /api at the end: --api ${at}/api` : `${at} answered, but not as a Nostra node does. Choose another node with --api.`), { status: response.status, maybe: maybe && response.ok });
    // A node on another computer's own words are shown as its words, cut short (1.2.4).
    const theirs = text => (own ? text : `The node at ${new URL(at).host} said: “${String(text).slice(0, 200)}”`);
    const said = response.status === 429 ? `${answered?.error ? theirs(answered.error) : 'The node is asked too often.'}${body && !own ? '' : ' Nothing was sent.'}` : answered?.error ? theirs(answered.error) : `${new URL(at).host} answered ${response.status}. Try again in a moment.`;
    // 429 and 503 come before the node looks at the payment: this try didn't go in. A first one that broke may have.
    const turnedAway = [429, 503].includes(response.status);
    throw Object.assign(new Error(said), { status: response.status, noAnswer: turnedAway || response.status >= 500, retried, maybe: maybe && (turnedAway ? retried : response.status >= 500), held: answered?.held === true || /It is held for up to/.test(answered?.error) });
  }
  return answered;
}
const theNetwork = () => networkOf(options.network);
// Checks the node is on the network this wallet signs for. A payment signed for one network doesn't count on another.
async function nodeStatus(network = theNetwork()) {
  const status = await api('status');
  if (status.network !== network.name) {
    const key = keyOf(status.network);
    // A name we don't know isn't shown: on another computer's node it could be any text.
    throw new Error(`This node is on ${key ? status.network : 'another network'}, and this command is for ${network.name}. ${key ? `To use this node, add --network ${key}` : 'Choose another node with --api'}.`);
  }
  return status;
}
// A node that is still fetching the chain gives old numbers, and a payment made with them would be out of date (1.2.5).
// A node alone on a network without seed nodes (practice on one computer) has nothing to fetch, so it isn't behind.
const alone = status => status.peers === 0;
// Other nodes' word alone doesn't stop a payment: anybody can claim more blocks. What counts is what the node has checked itself: `catchingUp`,
// or for a node from before 1.2.5 the height of the newest header it checked (estimated from its time when that is over 10 blocks ago).
const unsure = status => status.synced === false && !(alone(status) && !theNetwork().seeds?.length);
const ahead = ({ sync, height }) => Number.isSafeInteger(sync?.height) && sync.height - height > (sync.exact === false ? 20 : 3);
const behind = status => unsure(status) && (alone(status) || (status.catchingUp ?? ahead(status)));
const behindWords = status => (alone(status) ? `This node isn't connected to any other node (${whereItIs(status)})` : `This node is still catching up (${whereItIs(status)})`);
const whereItIs = status => `block ${Number(status.height).toLocaleString('en-GB')}${Number.isSafeInteger(status.sync?.height) && status.sync.height > status.height ? ` of about ${status.sync.height.toLocaleString('en-GB')}` : ''}`;
const claimed = status => `Another node says there are more blocks than this node has (${whereItIs({ height: status.height })}), and hasn't shown them`;
const behindNote = status => { if (unsure(status)) console.log(`  ${amber(behind(status) ? `${behindWords(status)}, so these numbers ${alone(status) ? 'may be' : 'are'} old.` : `${claimed(status)}. These numbers may be old.`)}`); };

// The fee from --fee, or the lowest a node takes for this many bytes.
function chooseFee(size, network) {
  const lowest = minFee(size, network);
  if (options.fee === undefined) return lowest;
  const fee = toUnits(options.fee, true);
  if (fee < lowest) throw new Error(`The fee must be at least ${money(lowest)} for ${size.toLocaleString('en-GB')} bytes.`);
  return fee;
}

// A payment's last block comes from the node's height, so a node that made one up could get a payment signed that stays
// valid for years. The clock says how far the chain can be (rules.js). How far it must be at least, the clock can't say: blocks may come
// slowly for hours. Only the newest checkpoint is sure, a block the chain had when this version was made. From a height below it, a
// payment would be signed that is out of date already (1.2.7).
function heightProblem(network, height) {
  if (!Number.isSafeInteger(height) || height < 0) return 'The node gave no block height. Nothing was signed. Choose another node with --api.';
  const most = believableHeight(network), least = Math.max(0, ...Object.keys(network.checkpoints ?? {}).map(Number));
  if (height < least) return `This node says the chain is at block ${height.toLocaleString('en-GB')}, but it was at block ${least.toLocaleString('en-GB')} already when this version was made. Nothing was signed. Choose another node with --api, or wait until this one has the whole chain.`;
  return height > most ? `This node says the chain is at block ${height.toLocaleString('en-GB')}, but it can't be past about block ${most.toLocaleString('en-GB')} yet. Nothing was signed. Choose another node with --api, or check this computer's clock.` : null;
}

// Checks the node is on our network, and reads the account.
async function prepare() {
  const network = theNetwork();
  const { name, file, wallet } = current();
  const status = await nodeStatus(network);
  if (behind(status)) throw new Error(`${behindWords(status)}, so a payment signed now ${alone(status) ? 'would go nowhere' : 'would be out of date'}. Nothing was sent. Wait until it ${alone(status) ? 'finds one' : 'is done'}, or choose another node with --api.`);
  if (unsure(status) && !options.json) console.error(amber(`${claimed(status)}. Going on: a payment signed now is good as long as this node isn't more than about a day behind.`));
  const problem = heightProblem(network, status.height);
  if (problem) throw new Error(problem);
  const account = await readAccount(wallet.address);
  const counter = await counterProblem(network, wallet.address, account);
  if (counter?.problem) throw new Error(counter.problem);
  // Signed payments are valid for about a day of blocks, so one that never got in can't be used much later. `prove`: keys
  // of a key change, which prove the counter only once proveCounter() has found them among this wallet's own (1.2.3).
  // The last block comes from the lower of the node's height and the planned one (1.2.4): a made-up
  // height can't stretch how long a payment stays valid, and a chain that runs fast only makes it expire sooner.
  return { name, file, wallet, network, status, account, expires: expiryFrom(network, Math.min(status.height, plannedHeight(network) ?? status.height)), prove: counter?.prove ?? null };
}

// After the password (1.2.3): a proof signed with keys from after a key change counts only if they are this wallet's own keys
// of some generation. Before, the node's word that the account changed keys was enough, so a node could show a payment it
// signed itself as this account's, raise the counter, and a payment signed at it could go in later as a second one.
async function proveCounter(prepared, password) {
  const { prove, file, account } = prepared;
  if (!prove) return;
  const own = await ownPublicKeys(file, Number(account.generation ?? 0), password, prepared.wallet);
  const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
  const at = own.findIndex(keys => same(keys.lattice, prove.keys.lattice) && same(keys.hash, prove.keys.hash));
  if (at >= 0) return generationProblem(account, at + 1, prove.payment); // own[0] is generation 1
  throw new Error(`This node says this account’s next counter is ${account.nextNonce}, but the payment with counter ${prove.nonce} it shows as proof isn’t signed with this wallet’s keys. A wrong counter can let a payment go in twice, so nothing was signed. Use your own node (--api <port>), or another one.`);
}

// A node on another computer must show the counter it gives: the payment just before it, signed by this account (its
// signatures are checked here, so a node can't make one up). A counter one too high would make the payment wait for a
// gap, and the next payment that fills the gap would let both go in. A node on this computer is your own.
// Answers { problem } (nothing may be signed), { prove } (keys from after a key change, checked against this wallet's own
// keys once the password is given: proveCounter), or null.
// 1.2.4: the key generation the wallet signs with comes
// from the node as well. It must be the one the counter proof shows: the generation whose keys signed the proof, one more if
// the proof is a key change. Else a node could get a payment signed with next generation's keys, held until a key change.
function generationProblem(account, signedWith, proof) {
  const after = proof.kind === 'keyChange' ? proof.generation + 1 : signedWith;
  if (proof.kind === 'keyChange' && proof.generation !== signedWith) throw new Error(`The key change this node shows as proof says generation ${proof.generation}, but it is signed with this account’s generation ${signedWith} keys. Nothing was signed.`);
  if (Number(account.generation ?? 0) !== after) throw new Error(`This node says this account is on key generation ${account.generation}, but its newest payment shows generation ${after}. Nothing was signed. Use your own node (--api <port>), or another one.`);
}
async function counterProblem(network, address, account) {
  const next = BigInt(account.nextNonce ?? -1);
  if (next < 0n) return { problem: 'The node didn’t say this account’s next counter. Nothing was signed.' };
  if ((await findApi()).startsWith('http://')) return null;
  if (next === 0n) return Number(account.generation ?? 0) === 0 ? null : { problem: `This node says this account is on key generation ${account.generation}, but it has never sent anything, so it can't have changed keys. Nothing was signed.` };
  // `lastSent` too: the newest 50 payments can all be ones others sent to this address (1.2.4: dust blocked sending).
  const before = [...(account.payments ?? []), ...(account.lastSent ? [account.lastSent] : [])].find(q => q.from === address && String(q.nonce) === String(next - 1n));
  // This wallet's own key change waits for a block: nothing can be sent until it is in (the node's queue refuses it too).
  if (account.keyChangeWaiting || (before?.kind === 'keyChange' && !before.height)) return { problem: 'A key change from this account is waiting for a block. Send after the next block.' };
  const c = before && await checkSigned(before.id, network).catch(() => null);
  if (!(c && c.lattice && c.hash && c.payment.from === address && c.payment.nonce === next - 1n)) {
    return { problem: `This node says this account’s next counter is ${next}, but doesn’t show the payment with counter ${next - 1n} that proves it. A wrong counter can let a payment go in twice, so nothing was signed. Use your own node (--api <port>), or another one.` };
  }
  if (c.keys === 'changed') return { prove: { keys: c.used, nonce: next - 1n, payment: c.payment } };
  try {
    generationProblem(account, 0, c.payment); // signed with the keys that make the address: generation 0
  } catch (error) {
    return { problem: error.message };
  }
  return null;
}

// --- Payments this wallet signed ------------------------------------------------------------------------------------
// Each one is written next to the wallet file before it goes to the node: its signed bytes and what it pays, nothing
// secret. A payment the node seems to have lost can still go in later, as long as its counter is free. Sending the
// same one again (resend) can only go in once; a NEW payment with another counter can make room for the old one, and
// then both are paid. So send asks first while an earlier payment may still go in, whatever the node says about it.
const journalOf = file => `${file}.sent.json`;
// Only a file that isn't there is an empty list. One that can't be read, or was cut off, is kept as it is, and nothing is sent: without
// it the wallet couldn't warn before the same payment is made twice (1.2.5: before, it counted as empty and was written over).
function readJournal(file) {
  const path = journalOf(file);
  let text;
  for (const end = Date.now() + 5000; text === undefined;) {
    try { text = readFileSync(path, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return [];
      if (!heldOnWindows(error) || Date.now() > end) throw new Error(`The list of payments this wallet sent can't be opened now (${error.code}): ${path}. Nothing was sent. Do it again in a moment. If it stays, check that this account may read that file.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  const list = safely(() => JSON.parse(text), null);
  if (Array.isArray(list) && list.every(p => p && typeof p === 'object' && /^[0-9a-f]{64}$/.test(p.id) && /^\d+$/.test(p.nonce) && /^\d+$/.test(p.amount) && /^0x[0-9a-f]{64}$/.test(p.to))) return list;
  throw new Error(`The list of payments this wallet sent can't be read: ${path}. Without it the wallet can't warn you before it pays twice, so nothing was sent. Look at your last payments first (${nextOf('history')}). Then move that file away, and do it again.`);
}
// Windows refuses to touch a file for a moment while another program (a virus scanner, or another send) has it open or is removing it.
const heldOnWindows = error => process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code);
async function patiently(work) {
  for (const end = Date.now() + 5000; ;) {
    try { return work(); } catch (error) { if (!heldOnWindows(error) || Date.now() > end) throw error; }
    await new Promise(done => setTimeout(done, 25));
  }
}
// One wallet at a time changes the list: the others wait. The work is a read and a write, so a lock older than 10 s was left by a
// program that was stopped, and doesn't count. Nor does one from the future: the clock was set back since.
async function changeJournal(file, change) {
  const lock = `${journalOf(file)}.lock`, clean = `${lock}.old`, end = Date.now() + 60_000;
  const left = path => Math.abs(Date.now() - safely(() => statSync(path).mtimeMs, Date.now())) > 10_000;
  for (;;) {
    try { await patiently(() => writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })); break; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    // Only one program at a time removes a lock that was left behind, and looks at it again first: otherwise the second one could
    // remove the lock that the first one has just made.
    if (left(lock)) {
      if (safely(() => { writeFileSync(clean, '', { flag: 'wx', mode: 0o600 }); return true; }, false)) {
        safely(() => { if (left(lock)) rmSync(lock, { force: true }); }, null);
        safely(() => rmSync(clean, { force: true }), null);
        continue;
      }
      if (left(clean)) safely(() => rmSync(clean, { force: true }), null);
    }
    if (Date.now() > end) throw new Error(`The list of payments this wallet sent is in use for a minute already. If no other send is running, delete the file ${lock} and do it again.`);
    await new Promise(done => setTimeout(done, 15 + Math.random() * 20));
  }
  try { await patiently(() => writeJournal(file, change())); } finally { await patiently(() => rmSync(lock, { force: true })).catch(() => {}); }
}
function writeJournal(file, list) {
  if (!list.length) return rmSync(journalOf(file), { force: true });
  const fresh = `${journalOf(file)}.${process.pid}.new`; // its own name: two sends can write at the same time (1.2.4)
  rmSync(fresh, { force: true }); // a name planted there (a link to a file elsewhere) is removed first and never written through (1.2.8)
  writeFileSync(fresh, JSON.stringify(list, null, 2), { flag: 'wx', mode: 0o600 });
  renameSync(fresh, journalOf(file));
}
// Sorts this wallet's earlier payments on this network: `waiting` (the node has it), `lost` (the node doesn't, and its
// counter isn't shown used). The ones in a block, or whose counter a payment signed by this account used, are done
// and leave the list. A node can't fake that: the other payment's signatures are checked here.
// A node on another computer can say anything about a payment: that it's in a block, that it's waiting, that its time is
// over. If it kept the payment back instead, a second one for the same thing would be paid as well (1.2.4). So with such a node a payment stays in the list until its last block is surely past: by the
// node's height AND by this computer's clock (KEPT_FOR; a payment is signed for about a day). That holds too when the node shows
// another payment with the same counter in a block: its signatures prove it was signed, not that it's in a block. Until then `said` names the
// ones that are in a block or waiting only by the node's word, and send asks before it pays the same again.
const KEPT_FOR = 3 * 24 * 60 * 60_000, ASK_AGAIN = 20, KEEP_BYTES = 50;
async function earlier(file, network, address, account, height = null) {
  const own = (await findApi()).startsWith('http://'); // a node on this computer is believed, as everywhere in this wallet
  const all = readJournal(file), keep = [], waiting = [], lost = [], said = [], unsure = [];
  const past = p => BigInt(account.nonce) > BigInt(p.nonce);
  // Those a node already said are in a block: the newest few are asked about again, and only the newest keep their bytes
  // (for resend), so a wallet that sends a lot stays quick.
  const marked = all.filter(p => p.network === network.name && p.from === address && (p.inBlock || p.replaced));
  const asked = new Set(marked.slice(-ASK_AGAIN)), bytes = new Set(marked.slice(-KEEP_BYTES));
  let changed = false;
  for (const p of all) {
    if (p.network !== network.name || p.from !== address) { keep.push(p); continue; }
    const over = p.expires && Number.isSafeInteger(height) && height > p.expires;
    if (!own && over && Date.now() - Date.parse(p.at) > KEPT_FOR) continue;
    // Its counter is above the next one: an honest node counts what it has, so this one is missing something. It may go in.
    const above = !own && BigInt(p.nonce) > BigInt(account.nextNonce);
    if (above && p.replaced) { keep.push(p); lost.push({ ...p, odd: true }); continue; }
    // Another payment took its counter, by the node's word: nothing the node says later makes that surer.
    if (!own && p.replaced) {
      if (p.hex && !bytes.has(p)) { delete p.hex; changed = true; }
      keep.push(p); said.push(p);
      continue;
    }
    const seen = !own && p.inBlock && !asked.has(p) ? { height: p.inBlock }
      : await api(`payments/${p.id}`).then(answer => answer, error => (error.status === 404 ? null : 'unknown'));
    const inBlock = Number.isSafeInteger(seen?.height) && seen.height > 0 && past(p);
    if (own) {
      // The try that made this payment ended without an answer, but it did arrive: whoever starts it again must hear that first (1.2.5).
      if (p.unanswered && seen && seen !== 'unknown' && Date.now() - Date.parse(p.at) < KEPT_FOR) { keep.push(p); said.push(inBlock ? { ...p, inBlock: seen.height } : p); continue; }
      // In a block, and its account's counter is past this one (1.2.3: both, not the height alone).
      if (inBlock) continue;
      // Past its last block, and the account's counter is past it: it can't go in any more (1.2.4: after a
      // key change a lost payment was never proven replaced, and warned on every send for good).
      if (over && past(p)) continue;
    }
    if (seen && seen !== 'unknown') {
      if (above) { keep.push(p); lost.push({ ...p, odd: true }); continue; }
      const kept = own || !inBlock ? p : { ...p, inBlock: seen.height };
      if (kept !== p && p.inBlock !== seen.height) changed = true;
      if (kept.inBlock && kept.hex && p.inBlock && !bytes.has(p)) { delete kept.hex; changed = true; }
      keep.push(kept);
      (own ? waiting : said).push(kept);
      continue;
    }
    // No answer about one that a node put in a block before: that word stands, and nothing is said to be missing.
    if (!own && seen === 'unknown' && p.inBlock) { keep.push(p); if (above) lost.push({ ...p, odd: true }); else said.push(p); continue; }
    const used = [...account.payments, ...(account.lastSent ? [account.lastSent] : [])].find(q => q.height && q.from === address && q.nonce === String(p.nonce) && q.id !== p.id);
    const proven = used && await checkSigned(used.id, network)
      .then(c => c.lattice && c.hash && c.keys !== 'changed' && c.payment.from === address && c.payment.nonce === BigInt(p.nonce), error => (error.noAnswer ? 'unknown' : false));
    if (proven === 'unknown') { keep.push(p); unsure.push(p); continue; } // busy, not "there is no proof" (1.2.5)
    if (proven && own) continue; // another payment of this account took its counter, so it can never go in (keys the node gave after a key change don't prove it: 1.2.3)
    if (proven) { // the same, but only by the word of a node on another computer: kept, and the same amount to the same address asks
      const kept = { ...p, replaced: used.id };
      keep.push(kept); said.push(kept);
      changed = true;
      continue;
    }
    keep.push(p);
    (seen === 'unknown' ? unsure : lost).push(p); // no answer (busy, a timeout) isn't "not there"
  }
  // Asking took a while, and another send from this wallet may have added a payment meanwhile: the list is read again right before
  // it is written, and only what was decided here changes (1.2.4: before, the older copy went over the newer entry).
  if (changed || keep.length !== all.length) {
    const key = p => `${p.network} ${p.id}`, mine = new Set(all.map(key)), kept = new Map(keep.map(p => [key(p), p]));
    await changeJournal(file, () => {
      const now = readJournal(file); // gone since it was read above: that one still holds (1.2.5). Damaged: it stops here, and the file stays (1.2.7)
      return (now.length ? now : all).flatMap(p => (kept.has(key(p)) ? [kept.get(key(p))] : mine.has(key(p)) ? [] : [p]));
    });
  }
  return { waiting, lost, said, unsure };
}
const describe = p => `${money(p.amount)} to ${short(p.to)} (counter ${p.nonce}, payment ${p.id.slice(0, 10)})`;
// Sends signed bytes, and counts them as sent only if the node names this very payment. On the list it is `unanswered` until then. "Already
// sent" is an answer to these bytes when they went out twice, or are sent again on purpose (`resend`); two sends at the same moment
// can sign the same payment too, and then only one of them paid. A payment the node holds back for now goes in by itself later.
// `again`: these bytes were sent before, so being refused now says nothing about that time.
// `at`: when this command put it on the list, since another terminal may have put the same payment there after it.
async function submit(payment, file, { resend = false, again = resend, at } = {}) {
  // The payment is what counts: a list that can't be written now is said at the next send.
  const answered = () => changeJournal(file, () => readJournal(file).map(p => { if (p.id === payment.id) delete p.unanswered; return p; })).catch(() => {});
  // What the node on this computer refused for good can't go in: it would only make the next sends ask about it. A node on another computer
  // can say no and keep the payment, so there the mark stays: once a node shows that payment, the same again asks first.
  const own = (await findApi()).startsWith('http://');
  const refused = () => changeJournal(file, () => readJournal(file).filter(p => p.id !== payment.id || p.at !== at)).catch(() => {});
  const sent = await api('payments', { payment: toHex(payment.bytes) }).catch(error => {
    if ((resend || error.retried) && /already sent/i.test(error.message)) return { id: payment.id };
    return { error };
  });
  if (sent.id === payment.id) { await answered(); return sent.id; }
  const same = `send the same one again, which can only go in once: ${nextOf(`resend ${payment.id.slice(0, 10)}`)}`;
  if (!sent.error) throw Object.assign(new Error(`The node's answer wasn't about this payment. It may have been sent: look before sending again, with ${nextTx(payment.id)}, or ${same}.`), { id: payment.id });
  if (sent.error.held) throw Object.assign(new Error(`The node holds this payment back for now and puts it in by itself when the ones before it are in a block, for 10 minutes at most. Don't make a new one for it. Once it is in, this shows it: ${nextTx(payment.id)}. If it doesn't after 10 minutes, ${same}.`), { id: payment.id, held: true });
  // It went out twice (`retried`): a refusal is about the second time, and the first one may be in a block already.
  if (sent.error.maybe || (sent.error.retried && !resend)) throw Object.assign(new Error(`The node didn't answer, so this payment may have been sent. Don't make a new one for it: ${same}.`), { id: payment.id });
  // Refused for good only if it was sent this one time. "Already sent" means that the node has it, from another command that sent the same.
  if (own && !again && !/already sent/i.test(sent.error.message)) await refused();
  if (!own && !resend) sent.error.message += ' Only that node says so, and this wallet can\'t check it. To try again, run the same command: it asks first if a node shows that this payment did arrive.';
  throw Object.assign(sent.error, { id: payment.id });
}

// Several answers of the node that belong together. A block that comes in between moves coins from one answer to the next, and a payment
// would count twice (1.2.7). So when the chain's tip changed meanwhile, everything is read again, a few times at most: `steady` is false
// when a block came each time.
async function together(read) {
  const tipOf = status => `${status.height} ${status.tip}`;
  let status = await nodeStatus();
  for (let tries = 1; ; tries++) {
    const got = await read(), after = await nodeStatus().catch(() => status);
    const steady = tipOf(after) === tipOf(status);
    status = after;
    if (steady || tries === 4) return { status, got, steady };
  }
}
const UNSTEADY = 'Blocks came in while this was read, so a payment may be counted twice or not at all. Run it again in a moment.';

// Payments of this account that wait for a block, by the node's word.
const outgoing = (account, address) => (account.payments ?? []).filter(p => !p.height && p.from === address);

// What is on its way. Payments this account sent that aren't in a block yet are in its own list. Payments coming
// to it aren't in its account yet, so they are picked from the node's list of waiting payments (its newest 100).
// `sure` is false when that list is full, so there may be more, and `known` is false when the node didn't give one: then nothing is said
// to be 0 that isn't known to be (1.2.7).
const WAITING = 100;
const waitingNow = () => api(`payments?limit=${WAITING}`).then(({ waiting: list }) => (Array.isArray(list)
  ? { known: true, sure: list.length < WAITING, list: list.filter(p => p && DECIMAL.test(p.amount) && DECIMAL.test(p.fee)) }
  : { known: false, sure: false, list: [] }), () => ({ known: false, sure: false, list: [] }));
const UNKNOWN_IN = 'not known: the node didn’t give its list of waiting payments', MAYBE_MORE = 'maybe more: the node has many payments waiting and shows its newest';
// For --json: null when it isn't known, and `pendingInComplete: false` whenever more may be coming.
const comingIn = (units, { known, sure }) => ({ pendingIn: known ? plain(units) : null, ...(!sure && { pendingInComplete: false }) });
function pending(account, address, { list: waiting }) {
  const out = outgoing(account, address);
  // One that is in a block by now is in the balance already: the list of waiting ones was read a moment earlier (1.2.7).
  const arrived = new Set((account.payments ?? []).filter(p => p.height).map(p => p.id));
  const into = waiting.filter(p => p.to === address && p.from !== address && !arrived.has(p.id));
  return {
    out: out.length, outUnits: out.reduce((sum, p) => sum + BigInt(p.amount) + BigInt(p.fee), 0n),
    in: into.length, inUnits: into.reduce((sum, p) => sum + BigInt(p.amount), 0n),
  };
}

// --- Asking ---------------------------------------------------------------------------------------------------------
// A yes or no question. Return alone gives `otherwise`.
async function confirm(question, otherwise = false) {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const answered = (await askLine(reader, question)).trim();
  return answered ? /^(y|yes)$/i.test(answered) : otherwise;
}
const passwordFor = name => askPassword(store.names().length > 1 || options.wallet ? `Password for ${name}: ` : 'Password: ');

// Before an address is shown to be paid to: a wallet file this program didn't make, or one changed since it was last
// opened here, has its address checked once with its password (the address stands outside the lock). A script without
// NOSTRA_PASSWORD gets the address with a warning on stderr, and "checked": false in --json.
// For the commands that show an address without asking for the password (balance, history, list, overview): a file whose address
// this user hasn't checked is marked, never shown as if it were checked (1.2.8).
const NOT_CHECKED = 'not checked yet: run receive once, with the password, before anyone pays to it';
const checkedFile = file => { try { return isChecked(readFileSync(file)); } catch { return false; } };
async function firstLook(name, file, wallet) {
  if (isChecked(bytesOf(wallet))) return true;
  if (!tty && !process.env.NOSTRA_PASSWORD) {
    console.error(amber(`This wallet file hasn't been opened with its password by this user since 1.2.5, so its address isn't checked yet. Before anyone pays to it, run ${nextOf('receive')} in a terminal.`));
    return false;
  }
  if (!process.env.NOSTRA_PASSWORD) console.error(dim('The address of this wallet file isn\'t checked here yet: its password checks it, once. From 1.2.5 that also goes for files checked before.'));
  wipeKeys(await openWallet(file, 0, await passwordFor(name), wallet)); // the very file whose address is shown; the keys aren't needed (1.2.8)
  return true;
}

async function newPassword() {
  if (!process.env.NOSTRA_PASSWORD) console.error(`Choose a password of at least 16 characters, for example: ${suggestPassword()}`);
  const password = await askPassword('Password: ');
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  if (await askPassword('Type it again: ') !== password) throw new Error("The passwords aren't the same.");
  return password;
}

async function writeNew(file, entropy, password) {
  const address = addressFor(entropy);
  const text = JSON.stringify(await lockVault({ address, secret: { kind: 'phrase', entropy, generation: 0 }, password }), null, 2);
  mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    throw error.code === 'EEXIST' ? new Error(`${file} already has a wallet. Choose another name or file.`) : error;
  }
  markChecked(text); // made here, from its own words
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
    `  ${dim('stays lost. Type them only into your own Nostra wallet: this program, the')}`,
    `  ${dim('Nostra wallet app or wallet.nostra.sh. Nobody from Nostra will ever ask for them.')}`,
  ].join('\n');
  if (!tty) return console.log(text);
  process.stdout.write('\x1b[?1049h\x1b[H\x1b[2J');
  console.log(`\n${text}\n`);
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await askLine(reader, `  ${light('Press Return once they’re written down.')} `, undefined, 'Stopped.');
  } finally { // also on Ctrl+C: the words never stay on the screen (1.2.4)
    reader.close();
    process.stdout.write('\x1b[?1049l');
  }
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

// --- A payment, from sent to in a block -----------------------------------------------------------------------------
const explorerLink = id => (EXPLORER[options.network] ? `${EXPLORER[options.network]}/tx/${id}` : null);
const WATCH_FOR = 20 * 60_000; // how long send keeps watching, in milliseconds. The payment itself stays valid for about a day
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// Watches a sent payment until it's in a block, with a live line in a terminal. Ctrl+C only stops the watching:
// the payment is already with the node. Gives { height, … } once it's in, or says why it stopped watching.
async function watch(id, blockSeconds) {
  const started = Date.now(), every = Math.min(3000, Math.max(400, blockSeconds * 50)), live = tty && !options.json;
  const seconds = () => Math.round((Date.now() - started) / 1000);
  let interrupted = false, asked = 0, missing = 0, frame = 0;
  const stop = () => { interrupted = true; };
  process.once('SIGINT', stop);
  try {
    for (;;) {
      if (interrupted) return { stopped: true };
      if (Date.now() - asked >= every) {
        asked = Date.now();
        try {
          const now = await api(`payments/${id}`);
          missing = 0;
          if (now.height) return { ...now, seconds: seconds() };
        } catch (error) {
          // A node that doesn't answer for a moment is no reason to stop. One that no longer has the payment is.
          if (error.status === 404 && ++missing >= 3) return { dropped: true };
        }
      }
      if (Date.now() - started > WATCH_FOR) return { late: true, seconds: seconds() };
      if (live) process.stdout.write(`\r\x1b[2K  ${light(SPINNER[frame++ % SPINNER.length])} Waiting for a block… ${seconds()} s  ${dim('(Ctrl+C stops watching, not the payment)')}`);
      await sleep(live ? 120 : every);
    }
  } finally {
    process.off('SIGINT', stop);
    if (live) process.stdout.write('\r\x1b[2K');
  }
}

// The whole id, from what was typed: all 64 characters, or the first few of a payment the node or this wallet knows.
function checkId(typed) {
  const id = (typed ?? '').toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{4,64}$/.test(id)) throw new Error(`Write the payment’s id, or at least its first 4 characters: ${RUN_TX} <id>. ${nextOf('history')} lists your payments with theirs.`);
  return id;
}
async function wholeId(typed) {
  const id = checkId(typed);
  if (id.length === 64) return id;
  // Only ids that start with what was typed (1.2.4: a lying node could answer with another real payment).
  const found = new Set((await api(`search?q=${id}`)).filter(hit => hit.type === 'payment' && /^[0-9a-f]{64}$/.test(hit.id) && hit.id.startsWith(id)).map(hit => hit.id));
  // Payments that still wait for a block aren't in the node's search, so look in this wallet's own list too.
  const mine = safely(() => current().wallet.address, null);
  if (mine) for (const p of (await readAccount(mine)).payments) if (p.id.startsWith(id)) found.add(p.id);
  if (found.size === 1) return [...found][0];
  throw new Error(found.size ? `More than one payment starts with ${id}. Write a few more characters.` : `No payment starts with ${id}. Check it, or write the whole id (64 characters).`);
}

// Checks both signatures of a payment on this computer, from the signed bytes the node keeps.
async function checkSigned(id, network) {
  const signed = await api(`signed/${id}`);
  const text = value => typeof value === 'string';
  if (!text(signed.payment) || (signed.keys && !(text(signed.keys.lattice) && text(signed.keys.hash)))) throw new Error('The node’s answer isn’t a signed payment. Try another node with --api.');
  const payment = decodePayment(fromHex(signed.payment), network);
  if (payment.id !== id) throw new Error('The node answered with a different payment than the one asked for. Try another node with --api.');
  const own = carried(payment);
  const keys = own ?? (signed.keys && { lattice: fromHex(signed.keys.lattice), hash: fromHex(signed.keys.hash) });
  if (!keys) return { payment, lattice: null, hash: null, keys: 'missing' };
  // Keys that make the address itself need nobody's word. After a key change, which keys count is the chain's record.
  const first = addressOf(keys.lattice, keys.hash) === payment.from;
  return { payment, lattice: checkLattice(payment, network, keys), hash: checkHash(payment, network, keys), keys: own ? 'carried' : first ? 'first' : 'changed', used: keys };
}

// --- The commands ---------------------------------------------------------------------------------------------------
// The main wallet is named too, unless it is the only one: another one can be the default, and its words would be written down (1.2.7).
const wordsOf = name => printed(`${RUN} export-backup --words`, { file: options.file, wallet: name === MAIN && store.names().length < 2 && !whyNoDefault() ? undefined : name });
const commands = {
  async new() {
    const { name, file } = making();
    const password = await newPassword();
    const entropy = newEntropy();
    const address = await writeNew(file, entropy, password);
    if (options.json) {
      entropy.fill(0);
      console.error(`Write down your 24 backup words: ${wordsOf(name)}`);
      return answer({ wallet: name, address, file: resolve(file) });
    }
    console.log(walletPanel('NEW WALLET', [
      ...(options.file === undefined ? [['Name', bold(name)]] : []),
      ['Address', bold(address)],
      ['Saved in', resolve(file)],
      ['Locked by', 'your password (scrypt and AES-256-GCM)'],
      ['Signs with', `${SIGNATURES}, both post-quantum`],
    ]));
    if (tty && !options.json && await confirm(`\n  Show your 24 backup words now, to write them down? ${dim('[Y/n]')} `, true).catch(() => false) && await showWords(entropyToPhrase(entropy)).then(() => true, () => false)) {} // Ctrl+C there: the wallet is made, so say how to see them
    else console.log(`\n  ${amber('Write down your 24 backup words:')} ${wordsOf(name)}`);
    entropy.fill(0);
    console.log(`  ${dim('Without the wallet file and its password, or the 24 words, the ' + UNIT + ' are lost.')}`);
  },

  // Every wallet on this computer. Needs no node and no password.
  async list() {
    const wallets = store.list();
    const missing = whyNoDefault();
    if (missing) console.error(amber(missing));
    for (const w of wallets) if (w.address && !checkedFile(w.file)) w.checked = false;
    answer({ default: wallets.find(w => w.default)?.name ?? null, wallets }, () => {
      console.log(panel('WALLETS', [])); // no network tag: the same wallets work on every network
      if (!wallets.length) return console.log(`  ${dim('No wallet yet. Make one with:')} ${RUN} new`);
      const wide = !process.stdout.isTTY || (process.stdout.columns ?? 80) >= 92;
      console.log(table(['', 'Name', 'Address', 'File'], wallets.map(w => [w.default ? lilac('●') : ' ', bold(w.name), w.address ? `${wide ? w.address : short(w.address)}${w.checked === false ? amber(' (not checked)') : ''}` : red(w.kind), dim(w.kind === 'older file' ? 'older file, no 24 words' : w.address ? basename(w.file) : '')])));
      console.log(`\n  ${lilac('●')} ${dim('the default wallet. Choose another:')} ${RUN} use <name>${dim('. For one command:')} --wallet <name>`);
      if (wallets.some(w => w.checked === false)) console.log(`  ${amber(`(not checked): ${NOT_CHECKED}.`)}`);
    });
  },

  async use() {
    const [name] = words;
    if (!name) throw new Error(`Write which wallet becomes the default: ${RUN} use <name>. ${RUN} list shows them.`);
    if (!store.has(name)) throw noWallet(name);
    store.setDefault(name);
    answer({ default: name }, () => console.log(`  ${green('✓')} ${bold(name)} is now the default wallet.`));
  },

  // Every wallet with what it holds, in one table.
  async overview() {
    const all = store.list(), wallets = all.filter(w => w.address), damaged = all.filter(w => !w.address);
    // A file that can't be read is said, since the total is without it (1.2.7: it was left out without a word).
    if (!wallets.length) throw damaged.length ? new Error(`No wallet file here can be read: ${damaged.map(w => w.file).join(', ')}. Put back your copy, or restore it from the 24 words.`) : noWallet(MAIN);
    const { status, steady, got: { waiting, rows } } = await together(async () => {
      const waiting = await waitingNow();
      return { waiting, rows: await Promise.all(wallets.map(async w => {
        const account = await readAccount(w.address);
        return { ...w, checked: checkedFile(w.file), balance: BigInt(account.balance), spendable: BigInt(account.spendable), ...pending(account, w.address, waiting) };
      })) };
    });
    if (!steady) console.error(amber(UNSTEADY));
    const sum = key => rows.reduce((total, row) => total + row[key], 0n);
    const moving = row => [row.outUnits ? `−${toCoins(row.outUnits)}` : '', row.inUnits ? `+${toCoins(row.inUnits)}` : ''].filter(Boolean).join('  ') || '-';
    answer({
      network: status.network, height: status.height, synced: !unsure(status),
      wallets: rows.map(r => ({ name: r.name, default: r.default, address: r.address, ...(!r.checked && { checked: false }), balance: plain(r.balance), spendable: plain(r.spendable), pendingOut: plain(r.outUnits), ...comingIn(r.inUnits, waiting), file: r.file })),
      ...(damaged.length && { unreadable: damaged.map(w => ({ name: w.name, file: w.file })) }),
      total: { balance: plain(sum('balance')), spendable: plain(sum('spendable')), pendingOut: plain(sum('outUnits')), ...comingIn(sum('inUnits'), waiting) },
    }, () => {
      behindNote(status);
      console.log(walletPanel('OVERVIEW', []));
      const lines = rows.map(r => [r.default ? lilac('●') : ' ', bold(r.name), r.checked ? dim(short(r.address)) : `${dim(short(r.address))} ${amber('(not checked)')}`, bold(toCoins(r.balance)), toCoins(r.spendable), r.outUnits || r.inUnits ? amber(moving(r)) : dim('-')]);
      for (const w of damaged) lines.push([w.default ? lilac('●') : ' ', bold(w.name), red('can’t be read'), '-', '-', '-']);
      if (rows.length > 1) lines.push(['', dim('Total'), '', bold(lilac(toCoins(sum('balance')))), toCoins(sum('spendable')), sum('outUnits') || sum('inUnits') ? amber(moving({ outUnits: sum('outUnits'), inUnits: sum('inUnits') })) : dim('-')]);
      console.log(table(['', 'Wallet', 'Address', `Balance ${UNIT}`, `Spendable ${UNIT}`, `Pending ${UNIT}`], lines, [3, 4, 5]));
      console.log(`\n  ${dim(`Block ${status.height.toLocaleString('en-GB')}. Pending: − on its way out with fees, + on its way in, until the next block.`)}`);
      if (!waiting.sure) console.log(`  ${amber(`Coming in: ${waiting.known ? MAYBE_MORE : UNKNOWN_IN}.`)}`);
      if (rows.some(r => !r.checked)) console.log(`  ${amber(`(not checked): ${NOT_CHECKED}.`)}`);
      if (damaged.length) console.log(`  ${red(`The total is without ${damaged.map(w => w.name).join(', ')}: that wallet file can’t be read.`)} ${dim('Put back your copy, or restore it from the 24 words.')}`);
    });
  },

  async address() {
    const { name, file, wallet } = current();
    const checked = await firstLook(name, file, wallet);
    answer({ wallet: name, address: wallet.address, ...(!checked && { checked }) }, () => console.log(wallet.address));
  },

  async receive() {
    const { name, file, wallet } = current(), { address } = wallet;
    const checked = await firstLook(name, file, wallet);
    const amount = words[0] ? toUnits(words[0]) : null;
    const link = amount ? `nostra:${address}?network=${options.network}&amount=${plain(amount)}` : address;
    answer({ wallet: name, address, ...(amount && { amount: plain(amount), link }), ...(!checked && { checked }) }, () => {
      console.log(walletPanel('RECEIVE', [['Address', bold(address)], ...(amount ? [['Asking for', money(amount)]] : [])]));
      console.log('');
      console.log(qrText(link));
      console.log(`\n  ${dim(amount ? 'The code holds a payment link with the amount. Any Nostra wallet can read it.' : 'Send this address to whoever pays you, or let them scan the code.')}`);
    });
  },

  async balance() {
    const { name, wallet } = current(), { address } = wallet, checked = isChecked(bytesOf(wallet));
    const { status, steady, got: [waiting, account] } = await together(async () => [await waitingNow(), await readAccount(address)]);
    if (!steady) console.error(amber(UNSTEADY));
    const moving = pending(account, address, waiting);
    const locked = BigInt(account.balance) - BigInt(account.spendable);
    answer({
      wallet: name, address, ...(!checked && { checked }), balance: plain(account.balance), spendable: plain(account.spendable), unlocking: plain(locked),
      pendingOut: plain(moving.outUnits), ...comingIn(moving.inUnits, waiting), waiting: moving.out,
      mined: account.mined?.count ?? 0, payments: account.count ?? 0, keyGeneration: account.generation ?? 0, network: status.network, synced: !unsure(status),
    }, () => { behindNote(status); console.log(walletPanel('BALANCE', [
      ...(options.file === undefined && store.names().length > 1 ? [['Wallet', bold(name)]] : []),
      ['Balance', bold(lilac(money(account.balance)))],
      ['Spendable', `${money(account.spendable)}${locked > 0n ? dim(`   ${money(locked)} of mining rewards still unlocking`) : ''}`],
      ...(moving.out ? [['Waiting', amber(`${many(moving.out, 'payment')} out, ${money(moving.outUnits)} with fees`)]] : []),
      ...(moving.in ? [['Coming in', amber(`${many(moving.in, 'payment')}, ${money(moving.inUnits)}, at the next block`)]] : []),
      ...(waiting.sure ? [] : [[moving.in ? '' : 'Coming in', amber(waiting.known ? MAYBE_MORE : UNKNOWN_IN)]]),
      ['Mined', many(account.mined?.count ?? 0, 'block')],
      ['Payments', (account.count ?? 0).toLocaleString('en-GB')],
      ...(account.generation ? [['Keys', `changed ${account.generation} time${account.generation === 1 ? '' : 's'}${account.keyChangeWaiting ? amber('  (a change is waiting)') : ''}`]] : []),
      ['Address', checked ? dim(address) : `${dim(address)}\n${amber(NOT_CHECKED)}`],
    ])); });
  },

  async send() {
    const [input, amountWord] = words;
    if (!input) throw new Error(`Write who to pay and how much: ${RUN} send <address> <amount>`);
    const { address: to, amount: linked } = readRecipient(input);
    const amount = toUnits(amountWord ?? linked ?? '');
    const prepared = await prepare();
    const { name, file, wallet, network, account, expires } = prepared;
    if (to === wallet.address) throw new Error("That's this wallet's own address.");
    // Earlier payments the node doesn't have may still go in. One with this same counter can't go in together with
    // the new one; one with another counter can, so the person decides, knowing that.
    const { lost, said, unsure } = await earlier(file, network, wallet.address, account, prepared.status.height);
    const replaces = lost.filter(p => BigInt(p.nonce) === BigInt(account.nextNonce)), risky = lost.filter(p => !replaces.includes(p));
    // The same amount to the same address, paid before, and only a node on another computer says it arrived (1.2.4). With the
    // same counter only one of the two can go in, so that's no second payment.
    const before = said.filter(p => p.to === to && BigInt(p.nonce) !== BigInt(account.nextNonce));
    const repeats = before.filter(p => BigInt(p.amount) === amount);
    const word = p => (p.replaced ? 'replaced by another payment' : p.inBlock ? `in block ${p.inBlock.toLocaleString('en-GB')}` : 'waiting for a block');
    const meant = options.again || options.repeat;
    const own = (await findApi()).startsWith('http://'); // only a node on this computer is believed when it says that one arrived
    const lately = p => `This wallet tried to pay this address the same amount before, and got no clear answer. That payment did arrive: ${describe(p)}, ${word(p)}.`;
    if (repeats.length && !meant && (options.yes || !tty || options.json)) {
      const p = repeats.at(-1);
      if (own && p.unanswered) throw Object.assign(new Error(`${lately(p)} So don't pay again. If you mean to pay a second time: add --repeat. Nothing was sent.`), { id: p.id });
      throw new Error(`This wallet already paid this address the same amount: ${describe(p)}. The node says it is ${word(p)}, but this wallet can't check that. If the payee says nothing came, don't pay again: both could go in. Send the same payment once more instead (it can only go in once): ${nextOf(`resend ${p.id.slice(0, 10)}`)}, best through another node. If you mean to pay a second time: add --repeat. Nothing was sent.`);
    }
    // After the question whether this very payment is there already: both name --again, which answers that one too.
    if (risky.length && !options.again && (options.yes || !tty || options.json)) {
      throw new Error(`An earlier payment from this wallet may still go in: ${risky.map(describe).join('; ')}. ${risky.every(p => p.odd) ? "What the node says about it doesn't fit together" : "The node doesn't have it"}, but it isn't in a block either, and a new payment can make room for it: then both are paid. To send that same payment again (it can only go in once): ${nextOf(`resend ${risky[0].id.slice(0, 10)}`)}. To send a new payment anyway: add --again. Nothing was sent.`);
    }
    // The node didn't answer about an earlier payment (it's busy, or slow): nobody knows if that one went in. With the same
    // counter only one of the two can go in.
    const open = unsure.filter(p => BigInt(p.nonce) !== BigInt(account.nextNonce));
    if (open.length && !options.again && (options.yes || !tty || options.json)) {
      throw new Error(`The node didn't answer about an earlier payment from this wallet: ${open.map(describe).join('; ')}. So it isn't known whether that one went in. Nothing was sent. Run the same command again in a moment. To send without knowing: add --again.`);
    }
    const fee = chooseFee(FORMS[account.keysStored ? 2 : 1].size, network);
    // The node counts this account's waiting payments first, so they are taken off here too (1.2.7: before, one that couldn't go in was
    // signed and sent, and "Left after" was too high). One with this same counter isn't among them: the node doesn't have it.
    const leaving = outgoing(account, wallet.address), taken = leaving.reduce((sum, p) => sum + BigInt(p.amount) + BigInt(p.fee), 0n);
    const free = BigInt(account.spendable) - taken, left = free - amount - fee;
    if (left < 0n) {
      const unlocking = BigInt(account.balance) - BigInt(account.spendable);
      throw new Error(`Not enough ${UNIT}. This wallet can spend ${money(free > 0n ? free : 0n)} now, and this payment needs ${money(amount + fee)} with the fee: ${money(free > 0n ? -left : amount + fee)} short.${taken ? ` ${money(taken)} is on its way out already, in ${many(leaving.length, 'payment')} waiting for a block.` : ''}${unlocking > 0n ? ` ${money(unlocking)} more is mining rewards that unlock 20 blocks after they were mined.` : ''} Nothing was sent.`);
    }
    if (!options.yes) {
      if (!tty || options.json) throw new Error(`send shows the payment and asks before it sends. In a script${options.json ? ', or with --json' : ''}, add --yes.`);
      // An address the chain has never seen is fine for a new wallet, and also what a typing mistake looks like.
      const fresh = await readAccount(to).then(other => !other.count && !BigInt(other.balance), () => false);
      console.log(walletPanel('SEND', [
        ['From', `${bold(name)}  ${dim(short(wallet.address))}`],
        ['To', bold(to)],
        ...(fresh ? [['', amber('Nobody has used this address yet. Check it once more.')]] : []),
        ['Amount', bold(money(amount))],
        ['Fee', `${money(fee)} ${dim(options.fee === undefined ? '(the lowest for its size)' : '(your choice)')}`],
        ['Total', bold(money(amount + fee))],
        ['Left after', money(left)],
        ['Counter', `${account.nextNonce} ${dim('(this account’s payment number)')}`],
        ['Valid until', `block ${expires.toLocaleString('en-GB')} ${dim('(about a day)')}`],
        ...replaces.map(p => ['Replaces', dim(`${describe(p)}: same counter, so only one of the two can go in`)]),
        ...risky.map(p => ['Earlier', amber(`${describe(p)} may still go in. Both may be paid.`)]),
        ...open.map(p => ['Earlier', amber(`${describe(p)}: the node didn’t answer about it. Both may be paid.`)]),
        ...before.slice(-3).map(p => ['Paid before', (repeats.includes(p) ? amber : dim)(`${describe(p)}, ${word(p)} by the node’s word`)]),
        ['Signed with', `${SIGNATURES} ${dim('(both post-quantum)')}`],
      ]));
      if (risky.length && !options.again) console.log(`\n  ${amber('An earlier payment isn’t in a block and may still go in.')} ${dim(`To send that same one again: ${nextOf(`resend ${risky[0].id.slice(0, 10)}`)}`)}`);
      if (own && repeats.at(-1)?.unanswered && !meant) console.log(`\n  ${amber(lately(repeats.at(-1)))}`);
      else if (repeats.length && !meant) console.log(`\n  ${amber('You already paid this address the same amount.')} ${dim(`Only the node says it arrived. If the payee says nothing came, send that same one again: ${nextOf(`resend ${repeats.at(-1).id.slice(0, 10)}`)}`)}`);
      if (!await confirm(`\n  ${risky.length || open.length ? 'Send a NEW payment anyway? Both may be paid.' : repeats.length ? 'Pay a SECOND time? Both may be paid.' : 'Send it?'} ${dim('[y/N]')} `)) return console.log('  Not sent.');
    }
    const keyProblem = keyListProblem(wallet, network, account.generation);
    if (keyProblem) throw new Error(keyProblem);
    const password = await passwordFor(name);
    await proveCounter(prepared, password);
    const keys = await openWallet(file, account.generation, password, wallet);
    // Once the chain keeps this account's keys, the payment leaves them out and is about 2 KB smaller.
    const from = account.keysStored ? wallet.address : undefined;
    let payment;
    try {
      payment = decodePayment(signPayment(keys, { to, amount, fee, nonce: BigInt(account.nextNonce), from, expires }, network), network);
    } finally { wipeKeys(keys); } // this was their only use: sending again and waiting need only the signed bytes (1.2.7)
    // What was signed pays from this wallet's own address, whatever keys were opened.
    if (payment.from !== wallet.address) throw new Error('The signed payment doesn’t come from this wallet’s address. Nothing was sent. Check the wallet file.');
    // Written down before it leaves, so it is known even if the answer never comes.
    // The same payment made twice within one block has the same id: one entry (1.2.5: with two, resend didn't know which).
    // Whoever pays a second time has heard about the first one: it isn't asked about again.
    const heard = new Set(repeats.map(p => p.id));
    const at = new Date().toISOString();
    let again = false; // the very same payment is on the list already: it was sent before, maybe a moment ago from another terminal
    await changeJournal(file, () => [...readJournal(file).filter(p => { if (p.id !== payment.id) return true; again = true; return false; }).map(({ unanswered, ...p }) => ({ ...p, ...(unanswered && !heard.has(p.id) && { unanswered }) })), { network: network.name, from: wallet.address, id: payment.id, nonce: String(payment.nonce), expires, to, amount: String(amount), fee: String(fee), hex: toHex(payment.bytes), at, unanswered: true }]);
    const id = await submit(payment, file, { again, at });
    const link = explorerLink(id);
    const sent = { id, wallet: name, from: wallet.address, to, amount: plain(amount), fee: plain(fee), ...(link && { explorer: link }) };
    if (!options.json) {
      console.log(`  ${green('✓')} Signed on this computer with ${SIGNATURES}.`);
      console.log(`  ${green('✓')} Sent ${bold(money(amount))} to ${short(to)}, with a fee of ${money(fee)}.`);
      console.log(`  ${dim('Payment')}   ${id}`);
    }
    // In a terminal it watches until the payment is in a block. Scripts get the id at once, unless they ask to wait.
    if (options['no-wait'] || !(options.wait || (tty && !options.json))) {
      return answer({ ...sent, status: 'waiting', height: null }, () => console.log(`  ${dim('It counts once it is in a block, usually within a minute or two:')} ${nextTx(id)}`));
    }
    const seen = await watch(id, network.blockSeconds);
    if (seen.height) {
      return answer({ ...sent, status: 'confirmed', height: seen.height, time: seen.time, seconds: seen.seconds }, () => {
        console.log(`  ${green('✓')} In block ${bold(`#${seen.height.toLocaleString('en-GB')}`)} after ${seen.seconds} s.`);
        if (network.settled) console.log(`  ${dim(`It counts as settled after ${network.settled} blocks, about ${Math.round(network.settled * network.blockSeconds / 60)} minutes.`)}`);
        if (link) console.log(`  ${dim('Explorer')}  ${link}`);
      });
    }
    if (seen.dropped) throw new Error(`The node no longer has this payment, and it isn't in a block. It can still go in until block ${expires.toLocaleString('en-GB')}, so don't make a new payment for it: send the same one again, which can only go in once: ${nextOf(`resend ${id.slice(0, 10)}`)}`);
    return answer({ ...sent, status: 'waiting', height: null }, () => console.log(seen.stopped
      ? `  ${dim('Stopped watching. The payment is with the node and goes into a block by itself:')} ${nextTx(id)}`
      : `  ${amber(`Not in a block after ${Math.round(seen.seconds / 60)} minutes.`)} ${dim('It stays valid for about a day. Check it with:')} ${nextTx(id)}`));
  },

  // One payment: where it stands, what it moved, and both signatures checked on this computer.
  async tx() {
    const network = theNetwork();
    checkId(words[0]); // before a node is asked: a missing id isn't a missing node
    const status = await nodeStatus(network), synced = !unsure(status);
    const id = await wholeId(words[0]);
    const seen = await api(`payments/${id}`).catch(error => {
      throw error.status === 404 ? new Error(`The node knows no payment with the id ${id}. It may be on another network (--network), or not sent yet.`) : error;
    });
    // Numbers stay numbers: a node can't put words into the status line (1.2.4).
    for (const field of ['height', 'confirmations', 'time']) seen[field] = Number.isSafeInteger(seen[field]) ? seen[field] : null;
    const checked = await checkSigned(id, network);
    // What it moved is read from the signed bytes, the ones whose signatures are checked here. Only where it stands
    // (block, confirmations, time) is the node's word, and it says so.
    const p = checked.payment, key = p.kind === 'keyChange';
    const differs = (key ? ['kind', 'from', 'fee', 'nonce', 'generation'] : ['kind', 'from', 'to', 'amount', 'fee', 'nonce']).filter(k => seen[k] !== undefined && String(seen[k]) !== String(p[k]));
    const link = explorerLink(id);
    const mine = new Map(store.list().filter(w => w.address).map(w => [w.address, w.name]));
    const who = address => `${address}${mine.has(address) ? `  ${lilac(`(${mine.get(address)})`)}` : ''}`;
    // Keys the node names after a key change aren't checked against the address (only the sender's own wallet can): then the
    // signatures are valid for those keys, which isn't proof the account signed it (1.2.4).
    const nodeKeys = checked.keys === 'changed';
    const mark = (good, name) => (good === null ? amber('not checked: the node gave no keys') : good && nodeKeys ? `${amber('✓ valid with the keys the node gave')} ${dim(`${name}; those keys aren’t checked against the address`)}` : good ? `${green('✓ valid')} ${dim(`${name}, checked on this computer`)}` : red(`✗ NOT valid (${name})`));
    const keyNote = { carried: 'carried in the payment, and they make the sender’s address', first: 'kept by the chain, and they make the sender’s address', changed: `kept by the chain since the sender’s key change (the node’s word)`, missing: 'the node didn’t give them' }[checked.keys];
    answer({
      id, status: seen.height ? 'confirmed' : 'waiting', height: seen.height, confirmations: seen.confirmations, time: seen.time, statusFrom: 'the node', synced,
      // Never settled by the word of a node that isn't synced: the block may be on a branch that is gone (1.2.7).
      ...(network.settled && { settled: synced && seen.confirmations >= network.settled, settledAt: network.settled }),
      kind: p.kind, from: p.from, to: p.to, amount: plain(p.amount), fee: plain(p.fee), nonce: String(p.nonce), ...(key && { keyGeneration: p.generation }),
      expires: p.expires || null, bytes: p.bytes.length,
      signatures: { 'ML-DSA-65': checked.lattice, 'SLH-DSA-SHA2-128s': checked.hash, keys: checked.keys, keysChecked: checked.keys === 'carried' || checked.keys === 'first' },
      verdict: checked.lattice === false || checked.hash === false ? 'invalid' : nodeKeys ? 'keys-from-node' : checked.lattice && checked.hash ? 'valid' : 'not-checked',
      ...(differs.length && { nodeDisagrees: differs }),
      ...(link && { explorer: link }),
    }, () => { behindNote(status); console.log(walletPanel(key ? 'KEY CHANGE' : 'PAYMENT', [
      ['Status', seen.height
        ? `${green('✓')} In block ${bold(`#${seen.height.toLocaleString('en-GB')}`)}  ${dim(many(seen.confirmations, 'confirmation') + (network.settled ? (seen.confirmations >= network.settled ? (synced ? ', settled' : '') : ` of the ${network.settled} that settle it`) : '') + ', the node says')}`
        : `${amber('Waiting for a block')}  ${dim(`the chain is at block ${status.height.toLocaleString('en-GB')}${p.expires ? `, and this is valid until block ${p.expires.toLocaleString('en-GB')}` : ''}`)}`],
      ...(differs.length ? [['Node', red(`its answer doesn’t match the signed payment (${differs.join(', ')}). Shown here: the signed payment.`)]] : []),
      ...(key ? [['Account', who(p.from)], ['New keys', `generation ${p.generation} to ${p.generation + 1}, for the same address`]] : [['Amount', bold(money(p.amount))]]),
      ['Fee', money(p.fee)],
      ...(key ? [] : [['From', who(p.from)], ['To', who(p.to)]]),
      ...(seen.time ? [['Time', `${when(seen.time)} UTC`]] : []),
      ['Size', `${checked.payment.bytes.length.toLocaleString('en-GB')} bytes, most of it the two signatures`],
      ['ML-DSA-65', mark(checked.lattice, 'lattice signature')],
      ['SLH-DSA', mark(checked.hash, 'hash signature, SHA2-128s')],
      ['Public keys', dim(keyNote)],
      ['Id', id],
      ...(link ? [['Explorer', link]] : []),
    ])); });
    if (checked.lattice === false || checked.hash === false || differs.length) process.exitCode = 1;
    // 2: the signatures weren't checked against the address: valid only with keys the node gave, or the
    // node gave no keys at all.
    else if (nodeKeys || checked.lattice === null || checked.hash === null) process.exitCode = 2;
  },

  // The same signed payment again, byte for byte, from this wallet's own list. It can only go in once, so this is the
  // safe way to try again after the node lost a payment.
  async resend() {
    const network = theNetwork();
    const { file, wallet } = current();
    const typed = (words[0] ?? '').toLowerCase().replace(/^0x/, '');
    if (!/^[0-9a-f]{4,64}$/.test(typed)) throw new Error(`Write the payment’s id, or at least its first 4 characters: ${RUN} resend <id>`);
    const found = [...new Map(readJournal(file).filter(p => p.network === network.name && p.from === wallet.address && p.id.startsWith(typed)).map(p => [p.id, p])).values()]; // a list from before 1.2.5 can hold one twice
    if (found.length !== 1) throw new Error(found.length ? `More than one payment starts with ${typed}. Write a few more characters.` : `This wallet has no payment starting with ${typed} that may still go in.`);
    if (!found[0].hex) throw new Error(`${describe(found[0])} is an older payment that a node said is ${found[0].inBlock ? `in block ${found[0].inBlock}` : 'replaced by another one'}. Its signed bytes aren't kept any more.`);
    await nodeStatus(network);
    const payment = decodePayment(fromHex(found[0].hex), network);
    const id = await submit(payment, file, { resend: true });
    answer({ id, status: 'sent again' }, () => console.log(`  ${green('✓')} Sent the same payment again: ${describe(found[0])}. It can only go in once.`));
  },

  async history() {
    const { name, wallet } = current(), { address } = wallet, checked = isChecked(bytesOf(wallet));
    const status = await nodeStatus();
    const account = await readAccount(address);
    const list = account.payments ?? [];
    const shown = options.all ? list : list.slice(0, 20);
    const kindOf = p => (p.kind === 'keyChange' ? 'key' : p.from === address && p.to === address ? 'self' : p.from === address ? 'out' : 'in');
    if (options.json) {
      return console.log(JSON.stringify({ wallet: name, address, ...(!checked && { checked }), network: status.network, synced: !unsure(status), count: account.count ?? 0, mined: account.mined?.count ?? 0, payments: shown.map(p => ({
        id: p.id, direction: { key: 'keyChange', self: 'self', out: 'sent', in: 'received' }[kindOf(p)], from: p.from, to: p.to, amount: plain(p.amount), fee: plain(p.fee),
        status: p.height ? 'confirmed' : 'waiting', height: p.height, time: p.time, confirmations: p.confirmations,
      })) }, null, 2));
    }
    const roomy = !process.stdout.isTTY || (process.stdout.columns ?? 80) >= 104; // a narrow window leaves the fee out
    const rows = shown.map(p => {
      const kind = kindOf(p);
      const sign = { out: amber('▲ sent    '), in: green('▼ received'), key: light('◆ new keys'), self: dim('● to self ') }[kind];
      const value = kind === 'key' ? '-'.padStart(16) : `${kind === 'out' ? '−' : '+'}${toCoins(p.amount)}`.padStart(16);
      const other = kind === 'out' ? `to ${short(p.to)}` : kind === 'in' ? `from ${short(p.from)}` : '';
      const fee = p.from === address ? dim(`fee ${toCoins(p.fee)}`) : '';
      const status = p.height ? dim(`#${p.height.toLocaleString('en-GB')}`) : amber('waiting');
      return `  ${dim(when(p.time))}  ${sign}  ${bold(value)} ${UNIT}  ${pad(other, 19)}  ${roomy ? `${pad(fee, 14)}  ` : ''}${pad(status, 9)}  ${dim(p.id.slice(0, 10))}`;
    });
    behindNote(status);
    console.log(walletPanel('HISTORY', []));
    if (!checked) console.log(`  ${amber(`The address of this wallet file is ${NOT_CHECKED}.`)}`);
    if (!rows.length) console.log(`  ${dim('No payments yet.')}`);
    else console.log(rows.join('\n'));
    const every = account.count + list.filter(p => !p.height).length; // `count` is only the ones in a block (1.2.7: a waiting one hid this line)
    const more = every > shown.length ? `  ${dim(`${shown.length} of ${every.toLocaleString('en-GB')} payments.${list.length > shown.length ? ' --all shows every one the node lists.' : ''}`)}` : '';
    if (more) console.log(more);
    if (rows.length) console.log(`  ${dim('The last column starts each payment’s id. See one in full:')} ${nextTx(shown[0].id)}`);
    if (account.mined?.count) console.log(`  ${dim('Mined')} ${account.mined.count.toLocaleString('en-GB')} block${account.mined.count === 1 ? '' : 's'}${dim(', not listed here.')}`);
  },

  async restore() {
    const { name, file } = making();
    const typed = await askHidden(`Type your 24 words, with spaces between them ${tty ? '(nothing shows while you type)' : ''}: `, process.env.NOSTRA_WORDS ?? '', 'NOSTRA_WORDS'); // '' so a password in NOSTRA_PASSWORD is never taken for the words
    const entropy = phraseToEntropy(typed);
    console.error(`${green('✓')} The words check out. Address: ${addressFor(entropy)}`);
    const password = await newPassword();
    const address = await writeNew(file, entropy, password);
    entropy.fill(0);
    answer({ wallet: name, address, file: resolve(file) }, () => console.log(walletPanel('RESTORED', [
      ...(options.file === undefined ? [['Name', bold(name)]] : []),
      ['Address', bold(address)],
      ['Saved in', resolve(file)],
      ['Account', 'I, the first of these words. More accounts, if you made any, open in the web wallet'],
      ['Keys', 'every key generation comes from the same words'],
    ])));
  },

  async 'export-backup'() {
    const { name, file, wallet } = current();
    if (options.words) {
      if (words[0] !== undefined) throw new Error(`export-backup --words only shows the 24 words, it writes no file. For a locked copy in a file, leave out --words: ${nextOf('export-backup <file>')}`);
      if (options.json) throw new Error('export-backup --words shows the words for you to write down, so it has no --json.');
      if (!isVault(wallet)) throw new Error('This wallet file is from before 24-word backups, so it has no words. Make a new wallet and send your N to it.');
      // The words shown must be this address's own: a file made to look like someone else's wallet is refused.
      const secret = checkOwn(wallet, await openVault(wallet, await passwordFor(name)));
      markChecked(bytesOf(wallet));
      if (secret.kind !== 'phrase') throw new Error('This wallet file only holds its keys, not 24 words.');
      try { await showWords(entropyToPhrase(secret.entropy)); } finally { secret.entropy.fill(0); }
      return;
    }
    // Checks the password first, so you know the copy opens.
    wipeKeys(await openWallet(file, 0, await passwordFor(name), wallet)); // only the password is checked here (1.2.8)
    const target = words[0] ?? `nostra-wallet-${options.file === undefined && name !== MAIN ? `${name}-` : ''}backup-${new Date().toISOString().slice(0, 10)}.json`;
    try {
      writeFileSync(target, bytesOf(wallet), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      throw error.code === 'EEXIST' ? new Error(`${target} already exists. Choose another name: ${nextOf('export-backup <file>')}`)
        : ['ENOENT', 'ENOTDIR'].includes(error.code) ? new Error(`There is no folder ${dirname(resolve(target))}. Make it first, or choose another place.`)
        : ['EACCES', 'EPERM', 'EROFS'].includes(error.code) ? new Error(`No permission to write ${target}. Choose another place.`) : error;
    }
    if (options.json) return answer({ wallet: name, address: wallet.address, file: resolve(target) });
    console.log(walletPanel('BACKUP', [
      ['Saved in', bold(resolve(target))],
      ['Locked by', 'the same password'],
      ['Opens in', isVault(wallet) ? 'this wallet, or the Nostra wallet app (Restore, then Wallet file)' : 'this wallet'],
    ]));
    console.log(`  ${dim('Keep it on a USB stick or another computer. It is no use to anyone without the password.')}`);
    console.log(`  ${dim('The list of payments you sent lately is not in it: after opening the copy, look at your last payments before you pay the same again.')}`);
  },

  // New keys for the same address. Both current keys sign the change, and the old keys stop working once it's in a block.
  async 'change-keys'() {
    const prepared = await prepare();
    const { name, file, wallet, network, account, expires } = prepared;
    const fee = chooseFee(FORMS[account.keysStored ? 3 : 4].size, network);
    if (account.keyChangeWaiting) throw new Error('A key change is already waiting. Wait for the next block.');
    const { generation } = account;
    const keyProblem = keyListProblem(wallet, network, generation, true);
    if (keyProblem) throw new Error(keyProblem);
    // What the node would refuse, in its words, before the password is asked, anything is signed or new keys are saved (1.2.7).
    if (outgoing(account, wallet.address).length) throw new Error('Payments from this account are still waiting. Change keys after the next block.');
    if (fee > BigInt(account.spendable)) throw new Error("This account doesn't have enough coins it can spend.");
    if (!options.yes && tty && !options.json) {
      console.log(walletPanel('CHANGE KEYS', [
        ['Wallet', `${bold(name)}  ${dim(short(wallet.address))}`],
        ['Keys', `generation ${generation} to ${generation + 1}, for the same address`],
        ['Fee', money(fee)],
        ['Counter', String(account.nextNonce)],
        ['Valid until', `block ${expires.toLocaleString('en-GB')} ${dim('(about a day)')}`],
      ]));
      if (!await confirm(`\n  Change the keys? The old keys stop working once it’s in a block. ${dim('[y/N]')} `)) return console.log('  Not changed.');
    }
    const password = await passwordFor(name);
    await proveCounter(prepared, password);
    let keys, next, change;
    try {
      if (isVault(wallet)) {
        const secret = checkOwn(wallet, await openVault(wallet, password));
        if (secret.kind !== 'phrase') throw new Error('This wallet file only has its first keys. Open it in the wallet app to change keys.');
        // The next keys come from the same 24 words, so nothing new needs saving.
        [keys, next] = [keysFor(secret.entropy, generation), keysFor(secret.entropy, generation + 1)];
        secret.entropy.fill(0);
      } else {
        keys = await openWallet(file, generation, password, wallet);
        next = createKeys();
        // Saved before sending, so the new keys can't be lost. Keys from a change that never got in are replaced.
        const saved = saveWallet(file, { ...wallet, later: [...(wallet.later ?? []).slice(0, generation), JSON.parse(await exportBackup(next, password))] });
        markChecked(saved); // opened and checked just above; its bytes changed
      }
      const from = account.keysStored ? wallet.address : undefined;
      change = signKeyChange(keys, { next, generation, fee, nonce: BigInt(account.nextNonce), from, expires }, network);
    } finally { wipeKeys(keys); wipeKeys(next); } // the new ones are made again, or read from the file, when they are needed (1.2.7)
    const own = decodePayment(change, network).id;
    const { id } = await api('keys', { change: toHex(change) }).catch(error => {
      if (error.retried && /already sent/i.test(error.message)) return { id: own }; // the first of two tries arrived, and only its answer was lost
      if (error.maybe || error.retried) throw Object.assign(new Error(`The node didn't answer, so the key change may have been sent. Look before you do it again: ${nextOf('history')}. Your ${UNIT} and your address stay the same either way.`), { id: own });
      throw error;
    });
    if (id !== own) throw Object.assign(new Error(`The node's answer wasn't about this key change. It may have been sent: look before you do it again, with ${nextOf('history')}. Your ${UNIT} and your address stay the same either way.`), { id: own });
    if (options.json) return answer({ id, wallet: name, address: wallet.address, keyGeneration: generation + 1, status: 'waiting' });
    console.log(`  ${green('✓')} Sent a key change: generation ${generation} to ${generation + 1}. Your address stays ${wallet.address}.`);
    console.log(`  ${dim('Once it’s in a block, the old keys stop working.')}\n  ${dim('Key change')} ${id}`);
  },
};
commands.create = commands.new; // the same, as people who name their wallets tend to type it
commands.transfer = commands.send;
commands.pay = async () => { options.yes = true; return commands.send(); }; // the old name, for scripts: no question
commands.help = async () => {
  if (about !== undefined && about !== 'help' && !Object.hasOwn(WALLET_COMMANDS, about)) throw new Error(`${RUN} doesn't know "${about}". Run ${RUN} help to see the commands.`);
  console.log(about && about !== 'help' ? helpOf(about) : HELP());
};

// A mistyped command gets the nearest real one, not the whole help.
function nearest(typed) {
  const distance = (a, b) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let before = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) [before, row[j]] = [row[j], Math.min(row[j] + 1, row[j - 1] + 1, before + (a[i - 1] === b[j - 1] ? 0 : 1))];
    }
    return row[b.length];
  };
  const [best] = NAMES.map(name => [name, distance(typed, name)]).sort((x, y) => x[1] - y[1]);
  return best[1] <= 2 || best[0].startsWith(typed) ? best[0] : null;
}

try {
  if (command === undefined) throw new Error(HELP());
  if (!Object.hasOwn(commands, command)) {
    const close = nearest(command.toLowerCase());
    throw new Error(`${RUN} doesn't know ${command.length > 20 ? 'that command' : `"${command}"`}.${close ? ` Did you mean: ${RUN} ${close}` : ''}\nRun ${RUN} help to see the commands.`);
  }
  await commands[command]();
} catch (error) {
  // In plain words, and never a stack of code. With --json, scripts get the same words as JSON.
  if (options.json && command !== undefined) console.error(JSON.stringify({ error: error.message, ...(error.id && { id: error.id }), ...(error.held && { held: true }) }));
  else console.error(error.message);
  process.exitCode = 1;
}
