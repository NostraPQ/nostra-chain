// Starts a node: start.js checks the Node.js version, then loads this. See README.md for the options.
// The testnet and its seed node are the defaults, so `node start.js --mine <address>` is all it takes to mine.
import { spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { decodeAddress } from './address.js';
import { startNode } from './node.js';
import { QUICK, SEASON } from './nodes.js';
import { readPeer } from './peers.js';
import { readProxy } from './socks.js';
import { randomxProblem, randomxProblemApart } from './randomx.js';
import { leaveScreen, splash, startScreen, wantsScreen } from './screen.js';
import { DEFAULT_NETWORK, maxBlockSizeOf, NETWORKS } from './rules.js';
import { askLine, bytesOf, isChecked, openWallet, readWallet } from './wallet-file.js';
import { MAIN, walletStore } from './wallet-store.js';
import { guide, help, addressFrom, banner, noMiningHint, statusLine } from './cli.js';
import { networkOf, NODE_OPTIONS, printed, readOptions, settle, typedNetwork } from './options.js';
import { readFileSync } from 'node:fs';

const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')).version;
const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) { console.log(help(NETWORKS[typedNetwork(argv)], DEFAULT_NETWORK)); process.exit(0); }
if (argv.includes('--version') || argv.includes('-v')) { console.log(`nostra ${VERSION}`); process.exit(0); }
const RUN = process.env.NOSTRA_LAUNCHER ? `nostra ${process.env.NOSTRA_COMMAND ?? 'node'}` : 'node start.js';
let values;
try {
  // Everything that was typed is checked here, before anything is asked, said or started (1.2.5).
  const read = readOptions(NODE_OPTIONS, argv, RUN);
  read.values.mine = addressFrom(read.positionals, { mine: read.values.mine, command: process.env.NOSTRA_COMMAND });
  values = settle(NODE_OPTIONS, read.values);
  if (values.mine) {
    try { decodeAddress(values.mine); } catch (error) {
      throw new Error(`The address ${process.env.NOSTRA_LAUNCHER ? 'after nostra mine' : 'after --mine'} isn't right. ${error.message} Your wallet shows yours: ${process.env.NOSTRA_LAUNCHER ? 'nostra wallet address' : 'node wallet.js address'}`);
    }
  }
  if (values['count-from'] !== undefined) {
    if (!values['count-nodes']) throw new Error('--count-from only works together with --count-nodes.');
    const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(values['count-from']) ? Date.parse(values['count-from']) : NaN;
    if (!(at > 0)) throw new Error("The time after --count-from isn't right. Write it like 2026-12-10T05:00:00Z.");
  }
  if (values.proxy !== undefined) readProxy(values.proxy);
  if (values.proxy !== undefined && values.public) throw new Error('--proxy and --public do not go together: a node that hides behind a proxy cannot also accept other nodes.');
  for (const address of values.reserve) if (!isIP(address)) throw new Error('--reserve must be an IP address, like 203.0.113.7.');
  for (const peer of values.peer) readPeer(peer);
  if (values.port === values.api) throw new Error(`--port and --api can't both be ${values.port}: other nodes and the API need a port each.`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const time = () => new Date().toTimeString().slice(0, 8);
const say = message => console.log(`${time()}  ${message}`);
const ask = async question => {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await askLine(reader, question, undefined, 'Stopped. Nothing was started.')).trim().toLowerCase();
  return answer === '' || answer.startsWith('y');
};

// No --mine in a terminal: offer to mine to the wallet, or to make one first.
async function offerWallet(network) {
  if (values.mine || values.faucet || process.env.NOSTRA_NO_OFFER) return;
  // The default wallet, as in every wallet command (1.2.7: it was always the main one, also after `nostra wallet use savings`).
  const store = walletStore({ mainFile: process.env.NOSTRA_WALLET ?? 'wallet.json', folder: process.env.NOSTRA_WALLETS || undefined });
  const terminal = process.stdin.isTTY && process.stdout.isTTY;
  let name;
  try { name = store.default(); } catch (error) { // the chosen one isn't there: no other one in its place
    if (process.env.NOSTRA_COMMAND === 'mine' && terminal) throw error;
    return say(`Not mining. ${error.message}`);
  }
  const file = resolve(store.fileOf(name));
  if (!terminal && process.env.NOSTRA_COMMAND === 'mine') say(noMiningHint(existsSync(file)));
  if (!terminal || values.network === 'local') return;
  if (existsSync(file)) {
    const wallet = readWallet(file), { address } = wallet;
    if (!isChecked(bytesOf(wallet))) console.log(`This wallet file's address isn't checked with its password yet. To check it: ${printed(`${process.env.NOSTRA_LAUNCHER ? 'nostra wallet' : 'node wallet.js'} receive`, { wallet: name === MAIN && store.names().length < 2 ? undefined : name })}`);
    if (await ask(`Mine to your wallet${store.names().length > 1 ? ` “${name}”,` : ''} ${address.slice(0, 10)}…${address.slice(-4)}? [Y/n] `)) values.mine = address;
    return;
  }
  console.log(guide(NETWORKS[values.network]) + '\n');
  if (!await ask('No address to mine to. Make a wallet now and mine to it? [Y/n] ')) return;
  const made = spawnSync(process.execPath, [join(import.meta.dirname, 'wallet.js'), 'new', '--file', file, '--network', network], { stdio: 'inherit' });
  if (made.status !== 0 || !existsSync(file)) throw new Error('No wallet was made, so the node starts without mining.');
  values.mine = readWallet(file).address;
  console.log('');
}

// Mining in a real terminal, the node draws the live screen (screen.js) and its messages go into the screen's log.
// With --plain, under systemd or piped into a file, it prints plain log lines instead.
let showScreen = false;
const early = []; // messages from before the screen is ready
let screen = null;
const log = message => {
  if (!showScreen) return say(message);
  if (screen) screen.nodeSays(message);
  else early.push(message);
};

let node = null;
let folder = null;
try {
  const network = networkOf(values.network);
  // A system this release has no RandomX addon for follows the chain only until the switch (1.2.4).
  const at = network.randomx?.from.toLocaleString('en-GB');
  const noMining = problem => new Error(`${problem}\nFrom block ${at} blocks are mined with RandomX, so mining doesn't start on this system. A node without mining follows the chain until block ${at}.`);
  const asked = Boolean(values.mine);
  const rxProblem = network.randomx ? (asked ? randomxProblem({ hash: true }) : randomxProblemApart()) : null; // both check the test vector (a plain node since 1.2.7)
  if (rxProblem) {
    if (asked) throw noMining(rxProblem);
    console.error(`Warning: ${rxProblem}\nUnless that changes, this node can't follow the chain from block ${at} on, where RandomX starts.`);
  }
  // No offer to mine where mining can't work, and one that was accepted gets the miner's check too (1.2.7).
  if (!rxProblem) await offerWallet(values.network);
  if (!asked && values.mine && network.randomx) {
    const problem = randomxProblem({ hash: true });
    if (problem) throw noMining(problem);
  }
  const countFrom = values['count-from'] === undefined ? 0 : Date.parse(values['count-from']);
  const proxy = values.proxy === undefined ? null : readProxy(values.proxy);
  // The network's own seed nodes, when no --peer is given. In Veil mode (--proxy, from 1.2.2) its onion seeds: through Tor only
  // they can be reached (rules.js ONION_SEEDS).
  const peers = values.peer.length ? values.peer : (proxy && network.onionSeeds?.length ? network.onionSeeds : network.seeds ?? []);
  // Nodes we connect to by IP address get a reserved place too, for when they connect to us.
  const reserve = [...values.reserve, ...peers.map(peer => readPeer(peer).host).filter(host => isIP(host) && host !== '127.0.0.1')];
  const [port, api, threads, maxInbound] = [values.port, values.api, values.threads, values.places].map(Number);
  const fill = Math.min(Number(values.fill) * 1_000_000, maxBlockSizeOf(network)); // a block rule caps it anyway
  folder = values.folder ?? join(process.env.NOSTRA_DATA ?? join(import.meta.dirname, 'data'), `${values.network}-${port}`);
  showScreen = wantsScreen(values);
  if (showScreen) splash('Opening the chain…');
  node = await startNode({
    network, port, api, log,
    peers: peers.map(peer => readPeer(peer) && peer),
    folder,
    open: values.public,
    proxy,
    ...(values.links && { links: values.links }),
    find: Boolean(network.seeds?.length) && !values['only-peers'], // on a public network a node looks for more nodes than its seeds
    reserve,
    maxInbound,
    mine: values.mine,
    reward: values.reward,
    countNodes: values['count-nodes'] && { ...(values.network === 'local' ? QUICK : SEASON), from: countFrom }, // QUICK only for trying it on one computer (1.2.4)
    faucet: values.faucet && await openWallet(values.faucet),
    site: values.site,
    trustProxy: values['trust-proxy'],
    threads,
    light: values.light,
    fill,
  });
  // From here on the node is stopped in order, also while its screen is only starting (1.2.7: that left the terminal on that screen).
  let stopping = false, starting = null;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await starting?.catch(() => {});
    screen?.close();
    screen = null;
    showScreen = false;
    await node.close();
    say(`Stopped. The chain is saved in ${folder}.`);
    process.exit(0);
  };
  process.once('SIGINT', stop).on('SIGTERM', stop); // TERM can come twice, from systemd and from the launcher: the second must not end it halfway (1.2.7)
  if (!showScreen) console.log(banner({ network, version: VERSION, address: values.mine, reward: values.reward, threads, port, api, folder, public: values.public }));
  log(`Running on ${network.name} at block ${node.chain.tip.height}. API on port ${api}.`);
  if (proxy) log(`Veil mode on: this node reaches other nodes only through ${proxy.host}:${proxy.port}. They do not see your home address. Your reward address and the blocks you mine stay public.`);
  if (values.public) log(`Other nodes can connect on port ${port}. Open it in your router or firewall.`);
  else if (values.network !== 'local') log(`Outgoing connections only. To accept other nodes: --public, port ${port}.`);
  if (node.peers.links === 'off') log('Protected links are off: this node talks to other nodes without encryption.');
  else log(`Protected links: ${node.peers.links === 'require' ? 'only' : 'with every node that can'}. This node's key: ${node.peers.key.id}`);
  if (values.reward) log(`Announcing ${values.reward.slice(0, 10)}…${values.reward.slice(-4)} for node rewards.`);
  if (values['count-nodes']) log('Counting the nodes that announce a reward address. The count is in nodes.json, next to the blocks.');
  if (countFrom) log(`Time before ${values['count-from']} doesn't count.`);
  log(values.mine ? `Mining with ${threads} thread${threads === 1 ? '' : 's'}. Press Ctrl+C to stop.` : 'Press Ctrl+C to stop.');
  if (showScreen) {
    screen = await (starting = startScreen({ port: api, builtIn: true }));
    early.splice(0).forEach(message => screen.nodeSays(message));
  }
  if (!showScreen) {
    // Without the live screen: one status line every 15 seconds, read from the node's own API.
    setInterval(async () => {
      try {
        const status = await (await fetch(`http://127.0.0.1:${api}/api/status`, { signal: AbortSignal.timeout(3000) })).json();
        console.log(statusLine(status));
      } catch {}
    }, 15_000).unref();
  }
  // No other node after a while: say why, if we can tell (no internet, or the seed node not answering).
  let told = false;
  setInterval(async () => {
    // Nothing left to dial: no --peer, or the only one turned out to be this node itself (the seed node's own case).
    if (node.peers.count > 0 || !node.peers.dials.size) return void (told = false);
    if (told) return;
    told = true;
    const host = readPeer(peers[0]).host;
    const online = isIP(host) || proxy || await lookup(host).then(() => true, () => false);
    const who = peers.length > 1 ? `None of the ${peers.length} nodes this node dials answers yet` : `${peers[0]} doesn't answer yet`;
    log(online ? `${who}. The node keeps trying.` : `Can't find ${host}. Is this computer online? The node keeps trying.`);
  }, 20_000).unref();
} catch (error) {
  if (showScreen) leaveScreen();
  console.error(friendly(error));
  await node?.close().catch(() => {});
  process.exit(1);
}

// A crash after the start: put the terminal back, say what happened, and keep the saved chain.
const crashed = async error => {
  screen?.close();
  if (showScreen && !screen) leaveScreen();
  console.error(`\n${friendly(error)}\nThe chain is saved in ${folder}. Start the node again with the same command to continue.`);
  process.exit(2); // 2: it crashed while running (the nostra launcher starts it again); 1: it couldn't start
};
process.on('uncaughtException', crashed).on('unhandledRejection', crashed);

function friendly(error) {
  if (error.code === 'EADDRINUSE') {
    const which = error.port ? `Port ${error.port}` : 'A port this node needs';
    return `${which} is already in use. Is another Nostra node running on this computer? Stop it first, or choose other ports with --port and --api.`;
  }
  if (error.syscall !== 'listen' && ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EROFS', 'EEXIST'].includes(error.code)) return `Can't use ${error.path ?? folder} (${error.code === 'EACCES' || error.code === 'EPERM' ? 'no permission' : error.code === 'EROFS' ? 'the disk is read-only' : 'it is not a folder, or the folder above it is missing'}). Choose another place for the blocks with --folder.`;
  if (error.code === 'EACCES') return `No permission to use port ${error.port ?? ''}. Choose a port above 1024 with --port and --api.`;
  if (error.code === 'ENOSPC') return 'The disk is full, so the node can\'t save blocks. Free some space and start again.';
  return error.message;
}
