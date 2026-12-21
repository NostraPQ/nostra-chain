// Every command and every option of the command line, in one table (1.2.5). What a command reads, what it refuses and what its help
// says all come from here, so they can't differ. test/cli-sweep.test.js runs every command with every option of this table.
import { availableParallelism } from 'node:os';
import { parseArgs } from 'node:util';
import { decodeAddress } from './address.js';
import { DEFAULT_NETWORK, NETWORKS } from './rules.js';

const LAUNCHED = Boolean(process.env.NOSTRA_LAUNCHER); // started as `nostra ...`
const PUBLIC_NETWORKS = ['mainnet', 'testnet', 'local'].filter(key => Object.hasOwn(NETWORKS, key)); // the ones for people. `rehearsal` and `instant` work too
export const networkOf = key => {
  if (!Object.hasOwn(NETWORKS, key)) throw new Error(`--network must be one of: ${PUBLIC_NETWORKS.join(', ')}.`);
  return NETWORKS[key];
};
export const keyOf = name => Object.keys(NETWORKS).find(key => NETWORKS[key].name === name) ?? null; // nostra-testnet-1 -> testnet

// --- What a value must look like. Each check answers with the value to use, or throws one line for people ---------------
const whole = (min, max) => (text, name) => {
  if (!/^\d{1,15}$/.test(text) || Number(text) < min || Number(text) > max) throw new Error(`--${name} must be a number from ${min} to ${max}.`);
  return text;
};
const port = whole(1, 65535);
const address = (text, name) => {
  try { decodeAddress(text); } catch (error) { throw new Error(`The address after --${name} isn't right. ${error.message}`); }
  return text;
};
const website = (text, name) => {
  let url = null;
  try { url = new URL(text); } catch {}
  if (!/^https?:$/.test(url?.protocol ?? '') || url.pathname !== '/' || url.search || url.hash) throw new Error(`--${name} must be a website's address without a path, like https://nostra.sh.`);
  return url.origin;
};
const oneOf = (...words) => (text, name) => {
  if (!words.includes(text)) throw new Error(`--${name} must be ${words.slice(0, -1).join(', ')} or ${words.at(-1)}.`);
  return text;
};
const network = text => { networkOf(text); return text; };

// `value`: how the help writes the value. `def`: used when it isn't given (a function gets the network). `rare`: under "More options".
export const THREADS = Math.min(64, Math.max(1, availableParallelism() - 1));
export const NODE_OPTIONS = {
  threads: { value: '<n>', def: String(THREADS), check: whole(1, 64), help: 'mining threads (default: all cores but one, max 64)' },
  plain: { help: 'log lines and a status line, no live screen' },
  public: { help: n => `let other nodes connect in (open port ${n.port})` },
  proxy: { value: '<url>', help: 'Veil mode, through Tor: socks5h://127.0.0.1:9050' },
  places: { value: '<n>', def: '64', check: whole(1, 1000), help: 'how many nodes may connect in (default 64)' },
  light: { help: 'mine RandomX with 256 MB, not 2 GB (slower)' },
  fill: { value: '<MB>', def: '1', check: whole(1, 64), help: 'how full this node mines its blocks (default 1)' },
  reward: { value: '<0x...>', check: address, help: n => (n.test === false || /rehearsal/.test(n.name) ? 'on the testnet: announce an address for node rewards' : 'announce an address for node rewards') },
  peer: { value: '<host:port>', multiple: true, help: n => `a node to join (default: ${n.seeds?.length > 1 ? "the network's seed nodes" : n.seeds?.[0] ?? 'none'})` },
  port: { value: '<n>', def: n => String(n.port), check: port, help: n => `port for other nodes (default ${n.port})` },
  api: { value: '<n>', def: n => String(n.api), check: port, help: n => `local API port (default ${n.api})` },
  folder: { value: '<path>', help: 'where blocks are saved' },
  network: { value: '<name>', def: DEFAULT_NETWORK, check: network, help: (n, key) => `${key} (default), ${key === 'testnet' ? 'or local for one computer' : 'testnet, or local'}` },
  links: { value: '<how>', check: oneOf('prefer', 'require', 'off'), rare: true, help: 'protected links: prefer (default), require or off' },
  'only-peers': { rare: true, help: 'talk only to the nodes given with --peer' },
  reserve: { value: '<ip>', multiple: true, rare: true, help: 'a known node that always gets a place' },
  mine: { value: '<0x...>', rare: true, help: 'the address to mine to, as nostra mine 0x...' },
  site: { value: '<url>', check: website, rare: true, help: 'a website that may read the API' },
  'trust-proxy': { rare: true, help: 'the API is behind a web server on this computer' },
  faucet: { value: '<file>', rare: true, help: 'a wallet file whose coins are given away' },
  'count-nodes': { rare: true, help: "keep the node count, as the testnet's seed does" },
  'count-from': { value: '<time>', rare: true, help: 'with --count-nodes: 2027-01-01T00:00:00Z' },
};

export const WATCH_OPTIONS = {
  network: { value: '<name>', def: DEFAULT_NETWORK, check: network, help: `picks the port: ${PUBLIC_NETWORKS.map(key => `${key} ${NETWORKS[key].api}`).join(', ')}` },
  api: { value: '<port>', def: n => String(n.api), help: 'another API port, or host:port', check: (text, name) => {
    const [, host, at] = /^(?:([a-z0-9.-]+):)?(\d{1,5})$/i.exec(text) ?? [];
    if (!at || Number(at) < 1 || Number(at) > 65535) throw new Error(`--${name} must be a port, like 4211, or host:port, like 127.0.0.1:4211.`);
    return `${host ?? '127.0.0.1'}:${at}`;
  } },
  plain: { help: 'one plain line for each block and event' },
  address: { value: '<0x...>', check: address, help: 'whose blocks to count (older nodes)' },
  frame: { value: '<n>', check: whole(20, 500), rare: true, help: 'one screen, this many columns wide, then stop' },
  rows: { value: '<n>', check: whole(10, 500), rare: true, help: 'with --frame: how tall the screen is' },
};

export const UPDATE_OPTIONS = { check: { help: 'only say if there is a newer release' } };

// The wallet's options. Those with `all` belong to every command; the others only to the commands that name them below.
export const WALLET_OPTIONS = {
  wallet: { value: '<name>', short: 'w', all: true, help: 'which wallet. Short: -w' },
  file: { value: '<file>', all: true, help: 'a wallet file anywhere, by its path' },
  api: { value: '<where>', all: true, help: n => `your node’s API port (${n.api}), an https address${DEFAULT_NETWORK === 'testnet' ? ', or public' : ''}` },
  network: { value: '<name>', def: DEFAULT_NETWORK, check: network, all: true, help: `${PUBLIC_NETWORKS.filter(key => key !== 'local').join(', ')}, or local for practice on one computer` },
  json: { all: true, help: 'answers as JSON, for scripts' },
  name: { value: '<name>', help: 'the new wallet’s name' },
  fee: { value: '<amount>', help: 'normally the lowest for the payment’s size' },
  yes: { help: 'send without asking, for scripts' },
  repeat: { help: 'send: the same amount again, on purpose' },
  again: { help: 'send though an older payment may go in' },
  wait: { help: 'send: watch until it’s in a block' },
  'no-wait': { help: 'send: don’t watch, answer at once' },
  words: { help: 'export-backup: show the 24 words' },
  all: { help: 'history: every payment the node lists' },
};

// `args`: how the words after the command are written, `max` how many there can be, `extra` what to say to one word too many.
const SEND = { group: 'PAYMENTS', args: '<address> <amount>', max: 2, options: ['fee', 'yes', 'repeat', 'again', 'wait', 'no-wait'], what: 'pay someone, after a check', extra: 'An amount is one word, without spaces: 1500 or 0.25.' };
export const WALLET_COMMANDS = {
  list: { group: 'YOUR WALLETS', what: 'every wallet on this computer' },
  overview: { group: 'YOUR WALLETS', what: 'every wallet with its balance' },
  new: { group: 'YOUR WALLETS', what: 'make a wallet, with 24 backup words', options: ['name'], extra: 'A name goes after --name.' },
  create: { group: 'YOUR WALLETS', args: '--name <name>', what: 'make another wallet, with a name', options: ['name'], extra: 'A name goes after --name.' },
  restore: { group: 'YOUR WALLETS', what: 'bring a wallet back from its 24 words', options: ['name'], extra: 'It asks for the words: never type them in the command.', more: ['In a script the words come from NOSTRA_WORDS, or from a pipe, before the password.'] },
  use: { group: 'YOUR WALLETS', args: '<name>', max: 1, what: 'choose the default wallet' },
  balance: { group: 'PAYMENTS', what: 'what you have and can spend now' },
  address: { group: 'PAYMENTS', what: 'show your address' },
  receive: { group: 'PAYMENTS', args: '[amount]', max: 1, what: 'your address, with a QR code to scan', extra: 'An amount is one word, without spaces: 1500 or 0.25.' },
  send: SEND,
  history: { group: 'PAYMENTS', what: 'payments in and out (--all: every one)', options: ['all'] },
  tx: { group: 'PAYMENTS', args: '<id>', max: 1, what: 'one payment, both signatures checked', more: ['Exit code 0: both signatures are valid. 1: one is wrong, or the node’s answer differs.', '2: they couldn’t be checked against the address.'] },
  resend: { group: 'PAYMENTS', args: '<id>', max: 1, what: 'send a lost payment again, same bytes' },
  'export-backup': { group: 'SAFETY', args: '[file]', max: 1, what: 'a locked copy of the wallet file', options: ['words'] },
  'change-keys': { group: 'SAFETY', what: 'new keys for the same address', options: ['fee', 'yes'] },
  transfer: { ...SEND, group: null, what: 'the same as send' }, // names from before
  pay: { ...SEND, group: null, what: 'the same as send --yes' },
  help: { group: null, args: '[command]', max: 1, what: 'this list, or one command' },
};

// --- Reading what was typed --------------------------------------------------------------------------------------------
// Answers { values, positionals, given } or throws one line. `run`: how the command was started, for the messages. A wrong option,
// an empty value, a value that begins with a dash, and two different values for one option are all refused here, for every command.
export function readOptions(table, args, run, { helpWith = '--help' } = {}) {
  const see = `See ${run} ${helpWith}.`;
  const options = Object.fromEntries(Object.entries({ ...table, help: { short: 'h' } }).map(([name, o]) => [name, { type: o.value ? 'string' : 'boolean', ...(o.short && { short: o.short }), multiple: true }]));
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    const text = String(error.message), named = /(-{1,2}[^\s',<]+)/.exec(text.replace(/^Option '-\w, /, "Option '"))?.[1] ?? '';
    if (/^Unknown option/.test(text)) throw new Error(`${run} doesn't know the option ${/'([^']+)'/.exec(text)[1]}. ${see}`);
    if (/argument is ambiguous/.test(text)) throw new Error(`${named} needs a value after it, and a value can't begin with a dash. ${see}`);
    if (/argument missing/.test(text)) throw new Error(`${named} needs a value after it. ${see}`);
    if (/does not take an argument/.test(text)) throw new Error(`${named} takes nothing after it: write it alone. ${see}`);
    throw new Error(`${text.split('\n')[0]} ${see}`);
  }
  const values = { help: Boolean(parsed.values.help) }, given = new Set(Object.keys(parsed.values));
  for (const [name, o] of Object.entries(table)) {
    const typed = parsed.values[name];
    if (typed === undefined) { values[name] = o.multiple ? [] : o.value ? undefined : false; continue; }
    if (o.value && typed.some(value => !value.trim())) throw new Error(`--${name} is empty: it needs a value after it. ${see}`);
    if (!o.multiple && new Set(typed).size > 1) throw new Error(`--${name} is there twice, with different values. ${see}`);
    values[name] = o.multiple ? typed : typed[0];
  }
  return { values, positionals: parsed.positionals, given };
}
// The values as they are used: checked, and with the default where nothing was given.
export function settle(table, values) {
  const out = { ...values };
  const key = table.network ? table.network.check(values.network ?? table.network.def, 'network') : DEFAULT_NETWORK;
  for (const [name, o] of Object.entries(table)) {
    if (out[name] === undefined && o.def !== undefined) out[name] = typeof o.def === 'function' ? o.def(NETWORKS[key]) : o.def;
    if (out[name] !== undefined && o.value && o.check) out[name] = o.multiple ? out[name].map(value => o.check(value, name)) : o.check(out[name], name);
  }
  return out;
}

// --- Help --------------------------------------------------------------------------------------------------------------
// The lines of a table, for the network that was typed, or the default one.
export function optionLines(table, { on = NETWORKS[DEFAULT_NETWORK], key = DEFAULT_NETWORK, rare = false, only } = {}) {
  return Object.entries(table).filter(([name, o]) => (only ? only(name, o) : Boolean(o.rare) === rare))
    .map(([name, o]) => [`--${name}${o.value ? ` ${o.value}` : ''}`, typeof o.help === 'function' ? o.help(on, key) : o.help]);
}
export const typedNetwork = args => { const at = args.indexOf('--network'); const key = at >= 0 ? args[at + 1] : args.find(a => a.startsWith('--network='))?.slice(10); return key !== undefined && Object.hasOwn(NETWORKS, key) ? key : DEFAULT_NETWORK; };

// A command for people to run, exactly as they need it: on the network, the node and the wallet this command was used with.
export function printed(command, { network: key, api, wallet, file } = {}) {
  const quote = text => (/^[\w@%+=:,./~-]+$/.test(text) ? text : process.platform === 'win32' ? `"${text}"` : `'${text.replaceAll("'", `'\\''`)}'`); // cmd.exe knows only double quotes
  return [command, ...(file !== undefined ? ['--file', quote(file)] : wallet !== undefined ? ['--wallet', quote(wallet)] : []), ...(key && key !== DEFAULT_NETWORK ? ['--network', key] : []), ...(api ? ['--api', quote(api)] : [])].join(' ');
}
export const startNode = key => (LAUNCHED ? ['nostra node', 'nostra mine'] : ['node start.js']).map(command => printed(command, { network: key })).join(', or ');
