// Watches a node that's already running, with the live mining screen (screen.js). It only reads the node's local API,
// so it can be started and stopped at any time without touching the node:
//   node watch.js                      the node on this computer, on the default network's API port (options.js)
//   node watch.js --network testnet    the testnet node's port
//   node watch.js --api 4311           another port (or --api 127.0.0.1:4311)
//   node watch.js --plain              one plain line for each block and event (also when piped into a file)
//   node watch.js --address 0x...      whose blocks to count, for a node older than 0.2.0-rc.2
//   node watch.js --frame 80           one screen, 80 columns wide, then stop (to check how it looks)
// A node started with --mine in a real terminal shows this screen by itself; watch.js is for a second window or a
// node running as a service.
import { NETWORKS } from './rules.js';
import { optionLines, readOptions, settle, typedNetwork, WATCH_OPTIONS } from './options.js';
import { startScreen } from './screen.js';

const RUN = process.env.NOSTRA_LAUNCHER ? 'nostra watch' : 'node watch.js', argv = process.argv.slice(2);
const rows = rare => optionLines(WATCH_OPTIONS, { on: NETWORKS[typedNetwork(argv)], rare }).map(([name, what]) => `  ${name.padEnd(22)}${what}`).join('\n');
let values;
try {
  const read = readOptions(WATCH_OPTIONS, argv, RUN);
  if (read.values.help) {
    console.log(`${RUN}: the live screen of a Nostra node that is already running.

  ${RUN.padEnd(22)}the node on this computer (API port ${NETWORKS[typedNetwork(argv)].api})
${rows(false)}

More options
${rows(true)}

It only reads the node's local API. Ctrl+C closes the screen, not the node.`);
    process.exit(0);
  }
  if (read.positionals.length) throw new Error(`${RUN} takes no words after it ("${read.positionals[0]}"). See ${RUN} --help.`);
  values = settle(WATCH_OPTIONS, read.values);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const [host, port] = (/:/.test(values.api) ? values.api : `127.0.0.1:${values.api}`).split(':');

const screen = await startScreen({ host, port, address: values.address, plain: values.plain, frame: Number(values.frame) || 0, rows: Number(values.rows) || 0 });
if (screen.text) {
  console.log(screen.text);
  process.exit(screen.failed ? 1 : 0); // no node answered (1.2.7: it ended as if all was well)
}
const stop = () => {
  screen.close();
  process.exit(0);
};
process.once('SIGINT', stop).once('SIGTERM', stop);
