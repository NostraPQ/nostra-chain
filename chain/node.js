// Puts the parts together: blockchain, queue, saved blocks, other nodes and, if asked, a miner.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startApi } from './api.js';
import { Chain } from './chain.js';
import { Faucet } from './faucet.js';
import { Miner } from './miner.js';
import { NodeLog } from './nodes.js';
import { Peers } from './peers.js';
import { Queue } from './queue.js';
import { openStore } from './store.js';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));

// `reward`: an address this node announces for node rewards. `countNodes`: keep the node count (nodes.js), with its
// settings, as the testnet's seed node does.
export async function startNode({ network, folder, port, api, site, peers, mine, threads, faucet, reward, countNodes, log = () => {}, ...options }) {
  const store = stopOnError(openStore(folder));
  let chain;
  try {
    chain = new Chain({ network, store });
  } catch (error) {
    store.close();
    throw error;
  }
  const queue = new Queue(chain);
  // Adds a payment to the queue and passes it on. Throws Refused if something is wrong with it.
  const submit = (bytes, from) => {
    const payment = queue.add(bytes);
    talk.sharePayment(payment, from);
    return payment;
  };
  const talk = new Peers({ chain, queue, submit, port, peers, log, onPeers: () => node.miner?.update(), about: { version, reward, mining: Boolean(mine) }, checkEvery: countNodes?.checkEvery, ...options });
  // On a public network, mining waits while this node has no other node to talk to (rules.js `pauseAlone`).
  const paused = () => Boolean(network.pauseAlone) && talk.count === 0;
  const node = { chain, queue, peers: talk, submit, paused, started: Date.now() };
  if (faucet) node.faucet = new Faucet({ chain, queue, submit, keys: faucet });
  chain.onChange = ({ returned }) => {
    for (const payment of queue.refresh(returned)) talk.sharePayment(payment);
    talk.announce();
    node.miner?.update();
  };
  node.close = async () => {
    await node.closeApi?.();
    node.nodes?.close();
    await node.miner?.close();
    await talk.close();
    store.close();
  };
  try {
    if (countNodes) node.nodes = new NodeLog({ peers: talk, file: join(folder, 'nodes.json'), log, ...countNodes });
    await talk.start();
    node.nodes?.start();
    if (api) node.closeApi = await startApi(node, api, site);
  } catch (error) {
    await node.close();
    throw error;
  }
  if (mine) node.miner = new Miner({ chain, queue, address: mine, threads, log, paused, behind: () => talk.behind() });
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
