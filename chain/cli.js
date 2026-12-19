// Words for the command line: --help, the startup banner, the plain status line and the first-run guide.
// Printing only. Nothing here touches the chain. Colour comes from style.js, so NO_COLOR is respected.
import { bold, dim, light, lilac } from './style.js';

// What kind of network this is, for the words: 'main' has real coins, 'rehearsal' has mainnet's rules and test coins.
export const kindOf = network => (network?.test === false ? 'main' : /rehearsal/i.test(network?.name ?? '') ? 'rehearsal' : 'test');
const coinOf = network => network?.coin ?? 'testnet N';
const ABOUT = {
  test: network => `for the ${network.title} (testnet software)`,
  rehearsal: network => `for the ${network.title} (test coins)`,
  main: () => 'for the Nostra mainnet',
};
const seedText = seeds => (seeds?.length > 1 ? 'the network\'s seed nodes' : seeds?.length ? seeds[0] : 'none');
const otherNetworks = key => (key === 'testnet' ? 'or local for one computer' : 'testnet, or local');

// The --help text for a release whose default network is `network`, known by the short name `key` (rules.js).
export const help = (network, key = 'testnet') => `Nostra miner and node, ${ABOUT[kindOf(network)](network)}.

Commands
  nostra mine [0x...]     mine ${coinOf(network)} to an address, or to your wallet
                          (the first time, it offers to make a wallet)
  nostra node             run a full node that helps the network, no mining
  nostra wallet <cmd>     new, list, overview, balance, send, history ...
                          (nostra wallet help lists them all)
  nostra tx <id>          one payment, with both signatures checked
  nostra watch            the live screen of a node that is already running
  nostra version          show the installed version
  nostra update           update to the newest release (--check: only say if
                          there is one). Your chain and your wallet are kept
  nostra help             show this text

Options for mine and node
  --threads <n>           mining threads (default: all cores but one)
  --plain                 log lines and a status line, no live screen
  --public                let other nodes connect in (open port ${network.port})
  --proxy <url>           Veil mode, through Tor: socks5h://127.0.0.1:9050
  --places <n>            how many nodes may connect in (default 64)
  --fill <MB>             how full this node mines its blocks (default 1)
${kindOf(network) === 'test' ? '  --reward <0x...>        announce an address for node rewards\n' : ''}  --peer <host:port>      a node to join (default: ${seedText(network.seeds)})
  --port <n>              port for other nodes (default ${network.port})
  --api <n>               local API port (default ${network.api})
  --folder <path>         where blocks are saved
  --network <name>        ${key} (default), ${otherNetworks(key)}
  --help, -h              show this text
  --version, -v           show the version

Examples
  nostra wallet new
  nostra mine --threads 1
  nostra node --public --plain

Ctrl+C stops the node. The chain is saved, so the next start continues.`;

export const banner = ({ network, version, address, reward, threads, port, api, folder, public: open }) => [
  '',
  `  ${bold(lilac('NOSTRA'))}  ${dim(`miner and node v${version}`)}`,
  `  ${dim('Network'.padEnd(10))}${network.name}${{ test: ' (test network)', rehearsal: ' (rehearsal: test coins, not the mainnet)', main: '' }[kindOf(network)]}`,
  `  ${dim('Mining'.padEnd(10))}${address ? `${threads} thread${threads === 1 ? '' : 's'}` : 'off (full node only)'}`,
  ...(address ? [`  ${dim('Rewards'.padEnd(10))}${address}`] : []),
  ...(reward ? [`  ${dim('Announces'.padEnd(10))}${reward}`] : []),
  `  ${dim('Ports'.padEnd(10))}nodes ${port}${open ? ' (public)' : ' (this computer only)'}, API ${api}`,
  `  ${dim('Data'.padEnd(10))}${folder}`,
  `  ${dim('Stop'.padEnd(10))}Ctrl+C`,
  '',
].join('\n');

const span = seconds => {
  seconds = Math.max(0, Math.round(seconds));
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
};
const rate = perSecond => {
  const units = ['H/s', 'kH/s', 'MH/s', 'GH/s'];
  let value = perSecond ?? 0, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
};

// Testnet N from base units (a string or number of 1/100,000,000 N), with at most 2 decimals: 10, 0.25, 1,250.5.
const COIN = 100_000_000n;
export const coins = units => {
  const value = BigInt(units ?? 0), whole = value / COIN, cents = (value % COIN) / 1_000_000n;
  return `${whole.toLocaleString('en-GB')}${cents ? `.${String(cents).padStart(2, '0').replace(/0$/, '')}` : ''}`;
};

// One line from the node's /api/status, under 80 columns: the time, the block height and where the sync is, peers,
// hashrate, blocks this node found on the best chain and what the address earned, and uptime.
//   13:45:53  #1,204  synced  peers 3  98 H/s  found 2  earned 20 N  up 1h02m
// From 1.2.2, while a node loads or syncs the chain: "block X of Y, about N min left", from the network's height (sync.height:
// "of about Y" while it is projected from the newest header's time, sync.exact false) and how fast the chain grows here
// (sync.pace, blocks a minute). Null when there is nothing left to fetch.
export const syncLeft = status => {
  const here = Number(status.height ?? 0), there = Number(status.sync?.height ?? 0), pace = Number(status.sync?.pace ?? 0);
  if (!(there > here)) return null;
  const minutes = pace > 0 ? Math.max(1, Math.ceil((there - here) / pace)) : null;
  const n = v => v.toLocaleString('en-GB');
  const time = minutes === null ? '' : minutes < 120 ? `, about ${n(minutes)} min left` : `, about ${n(Math.round(minutes / 60))} h left`;
  return `block ${n(here)} of ${status.sync?.exact === false ? 'about ' : ''}${n(there)}${time}`;
};

export const statusLine = (status, now = new Date()) => {
  const time = now.toTimeString().slice(0, 8);
  const m = status.mining;
  const work = status.sync && BigInt(status.sync.best || 0) > 0n ? Number((BigInt(status.sync.work) * 1000n) / BigInt(status.sync.best)) / 10 : null;
  const left = syncLeft(status);
  const state = m && status.miningPaused && status.loading ? (left ? `loading the chain: ${left}` : `loading the chain${work !== null && work < 100 ? ` ${work < 10 ? work.toFixed(1) : Math.floor(work)}%` : ''}`)
    : m && status.miningPaused ? 'mining paused, no peers'
    : !status.peers ? 'no peers yet'
    : status.synced === false ? (left ? `syncing: ${left}` : `syncing${work !== null && work < 100 ? ` ${work < 10 ? work.toFixed(1) : Math.floor(work)}%` : ''}`)
    : 'synced';
  // With "block X of Y" the height is in the words already: no #height in front, so the line stays under 80 columns.
  const parts = [...(left && state !== 'synced' ? [] : [`#${Number(status.height ?? 0).toLocaleString('en-GB')}`]), state, `peers ${status.peers ?? 0}`];
  // While syncing, blocks mined on the old tip are counted for a moment and then dropped: show no count until synced.
  // While loading the chain, the miner waits, so there is nothing to count yet.
  // While loading, the miner waits: no rate or count yet, and with "block X of Y" the words say all there is.
  if (m && state.startsWith('loading')) { if (!left) parts.push('mining starts when it is complete'); }
  else if (m) parts.push(rate(m.hashrate), ...(state.startsWith('syncing') ? ['found: once synced']
    : [`found ${m.thisNode ?? 0}`, ...(m.earned !== undefined ? [`earned ${coins(m.earned)} N`] : [])]));
  if (!(left && state !== 'synced')) parts.push(`up ${span(status.uptime ?? 0)}`);
  // Under 80 columns: a long "block X of about Y" line first drops the peer count, then "loading the chain:" becomes "loading:".
  let text = parts.join('  ');
  if (left && time.length + 2 + text.length > 80) text = parts.filter(part => !part.startsWith('peers ')).join('  ');
  if (time.length + 2 + text.length > 80) text = text.replace('loading the chain: ', 'loading: ');
  return `${time}  ${light(text)}`;
};

export const guide = network => `First run: this will make a wallet for your ${coinOf(network)}.
  - Pick a password of at least 16 characters. A few random words are fine.
  - The password locks the wallet file on this computer. It cannot be reset.
  - You will see your 24 backup words once. Write them down and keep them private.
  - ${kindOf(network) === 'main' ? 'These coins are real. Nobody can reset the password or bring the words back for you.' : 'Treat the wallet like a real one: keep the words and password safe.'}`;

// The messages for a wrong command line, each with the fix.
export function optionProblem(error) {
  const text = String(error.message ?? error);
  const unknown = text.match(/Unknown option '([^']+)'/);
  if (unknown) return `nostra doesn't know the option ${unknown[1]}. Run with --help to see the options.`;
  const missing = text.match(/Option '([^']+)' argument missing/);
  if (missing) return `The option ${missing[1].replace(/ <.*$/, '')} needs a value after it. Run with --help for examples.`;
  if (/Unexpected argument|positional/i.test(text)) return `${text.replace(/\.$/, '')}. To mine to an address use: nostra mine 0x... (see --help).`;
  return text;
}

// The words after the options: at most one, an address to mine to. `nostra mine --threads 1 0x...` works as well as
// `nostra mine 0x... --threads 1`. A node started with `nostra node` doesn't mine, so it takes none.
// `nostra mine` with no address and no terminal to ask on (a service, a script): the node runs without mining, and
// this line says why, so the "Mining off" line isn't a puzzle.
export const noMiningHint = hasWallet => hasWallet
  ? 'Not mining: no address was given, and with no terminal there is no one to ask. Use: nostra mine 0x... (nostra wallet address shows yours)'
  : 'Not mining: no address was given and there is no wallet. Run nostra wallet new, then nostra mine (or nostra mine 0x...)';

export function addressFrom(positionals, { mine, command } = {}) {
  if (!positionals.length) return mine;
  const [word, ...rest] = positionals;
  if (command === 'node') throw new Error(`nostra node doesn't mine, so it takes no address (${short(word)}).\nTo mine, use: nostra mine <address>`);
  if (rest.length || mine) throw new Error(`Give one address to mine to, not ${positionals.length + (mine ? 1 : 0)}. See --help.`);
  if (!/^0x/i.test(word)) throw new Error(`nostra doesn't know "${word}". To mine to an address use: nostra mine 0x... (see --help).`);
  return word;
}
const short = word => (word.length > 16 ? `${word.slice(0, 10)}...` : word);
