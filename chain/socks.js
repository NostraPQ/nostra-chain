// Reaching other nodes through a SOCKS5 proxy, such as Tor. Off unless the node is started with --proxy.
// Only what a node needs: no login, the CONNECT command, and the proxy resolves names ("socks5h"), so this
// computer never asks a DNS server for a node's name.
import { connect, isIPv4 } from 'node:net';

export const PROXY_HELP = '--proxy must look like socks5h://127.0.0.1:9050 (Tor listens there). Only socks5h works: the proxy looks up names, so your computer never does.';

// 'socks5h://127.0.0.1:9050' -> { host: '127.0.0.1', port: 9050 }
export function readProxy(text) {
  const [, host, port] = /^socks5h:\/\/([a-z0-9.-]+):(\d{1,5})$/i.exec(String(text ?? '')) ?? [];
  if (!host || Number(port) < 1 || Number(port) > 65535) throw new Error(PROXY_HELP);
  return { host, port: Number(port) };
}

const REFUSED = {
  1: 'the proxy failed',
  2: 'the proxy does not allow it',
  3: 'the network is unreachable',
  4: 'the node is unreachable',
  5: 'the node refused',
  6: 'the connection timed out',
  7: 'the proxy does not support CONNECT',
  8: 'the proxy does not accept this address',
};

// Resolves with a socket that is already connected to host:port through the proxy and has nothing read from it yet.
// Rejects with an Error that says in words what went wrong.
export function socksConnect(proxy, host, port, { timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const name = Buffer.from(host, 'utf8');
    if (!isIPv4(host) && (name.length < 1 || name.length > 255)) return reject(new Error('The node address is too long for a proxy.'));
    const socket = connect(proxy.port, proxy.host);
    let step = 0; // 0: waiting for the method choice, 1: waiting for the answer to CONNECT
    let held = Buffer.alloc(0);
    const timer = setTimeout(() => fail(new Error(`The proxy at ${proxy.host}:${proxy.port} did not answer in ${timeout / 1000} s.`)), timeout);
    const done = () => {
      clearTimeout(timer);
      socket.off('data', onData).off('error', fail).off('close', closed);
    };
    function fail(error) {
      done();
      socket.destroy();
      reject(error);
    }
    function closed() {
      fail(new Error(`The proxy at ${proxy.host}:${proxy.port} closed the connection.`));
    }
    function onData(chunk) {
      held = Buffer.concat([held, chunk]);
      if (step === 0) {
        if (held.length < 2) return;
        if (held[0] !== 5 || held[1] !== 0) return fail(new Error(`${proxy.host}:${proxy.port} is not a SOCKS5 proxy that needs no login.`));
        held = held.subarray(2);
        step = 1;
        const address = isIPv4(host) ? Buffer.from([1, ...host.split('.').map(Number)]) : Buffer.concat([Buffer.from([3, name.length]), name]);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([port >> 8, port & 255])]));
      }
      if (step === 1) {
        if (held.length < 5) return;
        if (held[0] !== 5) return fail(new Error('The proxy answered in a way that is not SOCKS5.'));
        if (held[1] !== 0) return fail(new Error(`The proxy could not reach ${host}:${port}: ${REFUSED[held[1]] ?? `code ${held[1]}`}.`));
        const size = 4 + (held[3] === 1 ? 4 : held[3] === 4 ? 16 : held[3] === 3 ? 1 + held[4] : -1) + 2;
        if (size < 6) return fail(new Error('The proxy answered in a way that is not SOCKS5.'));
        if (held.length < size) return;
        const rest = held.subarray(size);
        done();
        socket.pause();
        if (rest.length) socket.unshift(rest); // what the node on the other side sent right away stays for the node code
        resolve(socket);
      }
    }
    socket.on('data', onData).on('error', fail).on('close', closed);
    socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])));
  });
}
