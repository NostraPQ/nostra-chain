// Puts the parts together: blockchain, queue, saved blocks, other nodes and, if asked, a miner.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startApi } from './api.js';
import { Chain } from './chain.js';
import { Faucet } from './faucet.js';
import { Miner } from './miner.js';
import { NodeLog } from './nodes.js';
import { loadNodeKey } from './link.js';
import { LINKS, Peers } from './peers.js';
import { Queue } from './queue.js';
import { openStore } from './store.js';
import { Tries } from './tries.js';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
const OWN_BLOCKS = 20; // this many blocks in a row, all by this node's miner, before `warnOwnChain` says anything

// `reward`: an address this node announces for node rewards. `countNodes`: keep the node count (nodes.js), with its
// settings, as the testnet's seed node does.
// `trustProxy`: the API is behind a web server on this computer that writes each visitor's address (limits.js).
export async function startNode({ network, folder, port, api, site, trustProxy, peers, mine, threads, light, faucet, reward, countNodes, log = () => {}, ...options }) {
  const store = stopOnError(openStore(folder));
  let chain;
  let key;
  try {
    chain = new Chain({ network, store });
    // This node's own key for protected links, kept beside the blocks. It is a secret of this computer.
    if ((options.links ?? LINKS) !== 'off') key = options.key ?? loadNodeKey(join(folder, 'node-key.json'));
  } catch (error) {
    store.close();
    throw error;
  }
  const queue = new Queue(chain, { fill: options.fill }); // `fill`: bytes of a block this node's miner fills (queue.js)
  // The alarm's two events, in the log. `check.js` reads the same from the API.
  chain.onReorg = ({ depth, from }) => log(`The chain changed: ${depth} block${depth === 1 ? '' : 's'} from block ${from} on gave way to a branch with more work.`);
  chain.onRefused = ({ depth, from, checkpoint }) => log(checkpoint
    ? `Another node showed a branch that leaves the chain before a checkpoint, at block ${from}. This node doesn't follow it.`
    : `Another node showed a branch with more work that would replace ${depth} of this node's blocks, from block ${from} on. This node doesn't follow it: the limit is ${network.maxReorg}. If most of the network is on that branch, this node is on the wrong side.`);
  // Payments refused for their signatures are counted for the address they tried to spend from (tries.js).
  const tries = new Tries({ file: join(folder, 'refused.json'), log });
  queue.onBadSignature = (from, print) => tries.add(from, print);
  // Adds a payment to the queue and passes it on. Throws Refused if something is wrong with it.
  const submit = (bytes, from, { beforeCheck } = {}) => {
    const payment = queue.add(bytes, { beforeCheck });
    // While this node is still catching up (`alone`: since it started, or after it was cut off) it passes nothing on: a payment
    // may be valid only on its old view of the accounts (keys changed since). From the API too. It stays in the queue and goes
    // out once the node has caught up (1.2.4). Not `behind()`: that
    // believes what other nodes claim, so a lying node could switch the relay off. Receivers no longer strike such
    // payments either (queue.js STALE_BLOCKS), which also covers nodes 1 to 3 blocks behind and older versions.
    if (talk.holding) return payment;
    talk.sharePayment(payment, from);
    for (const next of queue.takeFresh()) talk.sharePayment(next); // held payments that could follow it, in order
    return payment;
  };
  const talk = new Peers({ chain, queue, submit, port, peers, log, onPeers: () => node.miner?.update(), about: { version, reward, mining: Boolean(mine) }, checkEvery: countNodes?.checkEvery, file: join(folder, 'peers.json'), ...options, key });
  // On a public network (rules.js `pauseAlone`), mining waits while this node has no other node to talk to, and while it
  // is still loading the chain: a node counts as alone from its start until it has caught up with the nodes it found
  // (peers.js `watchAlone`). Blocks mined before that are on an old tip and vanish, and they take the processor away from
  // checking the chain. Not `behind()`: that believes what other nodes say, so a lying node could hold a miner up for
  // good, while `alone` ends by itself after `catchUp`. The reason, for the words: 'peers', 'loading' or false.
  const paused = () => (!network.pauseAlone ? false : talk.count === 0 ? 'peers' : chain.alone ? 'loading' : false);
  const node = { chain, queue, peers: talk, submit, paused, tries, started: Date.now() };
  if (faucet) node.faucet = new Faucet({ chain, queue, submit, keys: faucet, behind: () => Boolean(paused()) || talk.behind() });
  let held = true; // a node starts out catching up
  chain.onChange = ({ returned }) => {
    const shared = queue.refresh(returned);
    // The new tip first, then payments that may depend on it (1.2.4: receivers judge a payment's
    // signatures by the work its sender claims).
    talk.announce();
    const hold = talk.holding;
    if (!hold && held) talk.offerAll(); // caught up: what waited goes out, once
    else if (!hold) {
      for (const payment of shared) talk.sharePayment(payment);
      // A node passes a payment on once. One that a node missed (it was busy, or turned it away before this block came)
      // is offered again here: the first few waiting payments, which hold up everything behind them.
      for (const payment of queue.firstInLines()) if (!shared.includes(payment)) talk.sharePayment(payment);
    }
    held = hold;
    node.miner?.update();
    if (mine) warnOwnChain();
  };
  // Says so once in OWN_BLOCKS blocks (1.2.7).
  let warnedAt = -Infinity;
  const warnOwnChain = () => {
    const { height } = chain.tip;
    if (paused() || !talk.dials.size || height < OWN_BLOCKS || Math.abs(height - warnedAt) < OWN_BLOCKS) return;
    if ([...talk.connections].some(peer => peer.ready && peer.dialled !== undefined)) return;
    if (!chain.best.slice(-OWN_BLOCKS).every(block => block.miner === mine)) return;
    warnedAt = height;
    log(`The last ${OWN_BLOCKS} blocks are all yours, and none of the nodes this one dials answers. It may be cut off from the network, and then these blocks won't count. Check your internet connection, and compare block ${height} with a block explorer.`);
  };
  node.close = async () => {
    await node.closeApi?.();
    node.nodes?.close();
    tries.close();
    await node.miner?.close();
    await talk.close();
    store.close();
  };
  try {
    if (countNodes) node.nodes = new NodeLog({ peers: talk, file: join(folder, 'nodes.json'), log, ...countNodes });
    await talk.start();
    node.nodes?.start();
    if (api) node.closeApi = await startApi(node, api, site, { trustProxy });
  } catch (error) {
    await node.close();
    throw error;
  }
  if (mine) node.miner = new Miner({ chain, queue, address: mine, threads, log, paused, behind: () => talk.behind(), ...(light && { fast: false }) });
  return node;
}

// If the disk is full or broken, what's in memory may no longer match what's saved. Stopping is the only
// safe answer: the next start works everything out again from the saved blocks.
function stopOnError(store) {
  const guard = action => (...values) => {
    try {
      return action(...values);
    } catch (error) {
      process.nextTick(() => { throw error; });
      throw error;
    }
  };
  return { ...store, append: guard(store.append), read: guard(store.read) };
}
