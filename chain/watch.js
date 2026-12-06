// Watches a node that's already running, with the live mining screen (screen.js). It only reads the node's local API,
// so it can be started and stopped at any time without touching the node:
//   node watch.js                      the node on this computer, API port 4310
//   node watch.js --api 4311           another port (or --api 127.0.0.1:4311)
//   node watch.js --plain              one plain line for each block and event (also when piped into a file)
//   node watch.js --address 0x...      whose blocks to count, for a node older than 0.2.0-rc.2
//   node watch.js --frame 80           one screen, 80 columns wide, then stop (to check how it looks)
// A node started with --mine in a real terminal shows this screen by itself; watch.js is for a second window or a
// node running as a service.
import { parseArgs } from 'node:util';
import { startScreen } from './screen.js';

const { values } = parseArgs({
  options: {
    api: { type: 'string', default: '127.0.0.1:4310' },
    address: { type: 'string' },
    plain: { type: 'boolean', default: false },
    frame: { type: 'string' },
    rows: { type: 'string' }, // with --frame: how tall the screen is
  },
});
const [host, port] = /^\d+$/.test(values.api) ? ['127.0.0.1', values.api] : values.api.split(':');
if (!port || !/^[a-z0-9.-]+$/i.test(host)) {
  console.error('--api must be a port, like 4311, or host:port, like 127.0.0.1:4311.');
  process.exit(1);
}

const screen = await startScreen({ host, port, address: values.address, plain: values.plain, frame: Number(values.frame) || 0, rows: Number(values.rows) || 0 });
if (screen.text) {
  console.log(screen.text);
  process.exit(0);
}
const stop = () => {
  screen.close();
  process.exit(0);
};
process.once('SIGINT', stop).once('SIGTERM', stop);
