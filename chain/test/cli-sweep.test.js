// The whole command line, swept (1.2.5): every command with every option of options.js, with values that are wrong, missing, empty or there
// twice; every help text against the code; every command in every situation (no wallet, no node, a node on another network, one that is
// still catching up); and every command that a message tells people to run, run exactly as it is printed. A new option in options.js is
// tested here without a change. The real programs, made-up nodes on ports the system picks, no real network and no real coins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { PassThrough, Writable } from 'node:stream';
import { fromHex } from '../bytes.js';
import { help } from '../cli.js';
import { NODE_OPTIONS, UPDATE_OPTIONS, WALLET_COMMANDS, WALLET_OPTIONS, WATCH_OPTIONS, printed } from '../options.js';
import { decodePayment } from '../payment.js';
import { addressFor, entropyToPhrase } from '../phrase.js';
import { DEFAULT_NETWORK, NETWORKS } from '../rules.js';
import { askLine } from '../wallet-file.js';

const HERE = join(import.meta.dirname, '..'), OTHER = 'instant', network = NETWORKS[OTHER];
const PROGRAM = { 'nostra node': ['start.js'], 'nostra mine': ['start.js'], 'nostra watch': ['watch.js'], 'nostra update': ['update.js'], 'nostra tx': ['wallet.js', 'tx'], 'nostra wallet': ['wallet.js'] };
const entropy = n => Uint8Array.from({ length: 32 }, (_, i) => (i * n + 1) & 255);
const shop = `0x${'5a'.repeat(32)}`, main = addressFor(entropy(1)), savings = addressFor(entropy(3));
const lines = text => text.split('\n').filter(line => line.trim());
const RAW = /\n\s+at |file:\/\/|node:internal|TypeError|\bE[A-Z]{4,}\b:|ERR_|undefined|\[object|unsettled/;

// Runs `nostra <typed>`, as the launcher does. `running`: it was still there after `ms`, or said that a node runs.
function nostra(typed, { env = {}, cwd = HERE, ms = 30_000 } = {}) {
  const words = Array.isArray(typed) ? typed : typed.split(' '), first = `nostra ${words[0]}`;
  const args = [...PROGRAM[first], ...words.slice(1)];
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(HERE, args[0]), ...args.slice(1)], { cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: cwd, NO_COLOR: '1', NOSTRA_LAUNCHER: '1', NOSTRA_COMMAND: words[0], NOSTRA_NO_OFFER: '1', NOSTRA_DATA: join(cwd, 'data'), NOSTRA_WALLET: join(cwd, 'wallet.json'), ...env } });
    let out = '', err = '', running = false;
    child.stdout.on('data', d => { out += d; if (/Running on /.test(out)) { running = true; child.kill('SIGKILL'); } });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { running = true; child.kill('SIGKILL'); }, ms);
    child.on('close', code => { clearTimeout(timer); resolve({ typed: words.join(' '), code, out, err, all: out + err, running }); });
  });
}
async function each(list, work, size = 4) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < list.length) await work(list[next++]); }));
}
// Refused the way everything is refused: one line, code 1, nothing on the answer's side, nothing started.
function refused(r, what) {
  const note = `nostra ${r.typed}\n${r.all.slice(0, 600)}`;
  assert.equal(r.running, false, `started: ${note}`);
  assert.equal(r.code, 1, `code ${r.code}: ${note}`);
  assert.equal(lines(r.err).length, 1, `one line: ${note}`);
  assert.equal(r.out, '', `nothing on stdout: ${note}`);
  assert.doesNotMatch(r.all, RAW, note);
  if (what) assert.match(r.err, what, note);
}

// A home with two wallets, and made-up nodes. `node.payments`: what it was sent.
async function world(t) {
  const cwd = mkdtempSync(join(import.meta.dirname, '.tmp-')), empty = mkdtempSync(join(import.meta.dirname, '.tmp-')), nodes = [];
  t.after(async () => { for (const s of nodes) { s.closeAllConnections(); await new Promise(done => s.close(done)); } rmSync(cwd, { recursive: true, force: true }); rmSync(empty, { recursive: true, force: true }); });
  const env = { NOSTRA_PASSWORD: 'only for this test 123' };
  const run = (typed, o = {}) => nostra(typed, { cwd, env, ...o });
  for (const [name, n] of [['main', 1], ['savings', 3]]) assert.equal((await run(['wallet', 'restore', ...(name === 'main' ? [] : ['--name', name])], { env: { ...env, NOSTRA_WORDS: entropyToPhrase(entropy(n)) } })).code, 0);
  async function made({ on = network.name, synced = true, height = 6000, cut } = {}) {
    const node = { payments: [], changes: 0, asked: 0 };
    const view = p => ({ id: p.id, kind: 'payment', from: p.from, to: p.to, amount: String(p.amount), fee: String(p.fee), nonce: String(p.nonce), height: null, time: null, confirmations: 0 });
    const server = createServer((q, r) => {
      node.asked++;
      if (cut) { clearTimeout(q.socket.cut); r.on('finish', () => { q.socket.cut = setTimeout(() => q.socket.destroy(), cut); }); }
      const reply = (code, body) => { r.writeHead(code, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); };
      const path = decodeURIComponent(q.url.replace(/^\/api\//, ''));
      if (q.method === 'POST') { let b = ''; q.on('data', d => { b += d; }).on('end', () => {
        if (path === 'keys') { node.changes++; node.changed = decodePayment(fromHex(JSON.parse(b).change), network).id; return reply(200, { id: node.lies ? 'cd'.repeat(32) : node.changed, generation: 1 }); }
        const p = decodePayment(fromHex(JSON.parse(b).payment), network);
        if (!node.payments.some(k => k.id === p.id)) node.payments.push(p);
        reply(200, { id: p.id });
      }); return; }
      if (path === 'status') return reply(200, { network: on, height, synced, peers: 2, sync: { height: synced ? height : 9900 } });
      if (path.startsWith('accounts/')) { const a = path.slice(9), sent = node.payments.filter(p => p.from === a); return reply(200, { address: a, balance: '100000000000', spendable: '100000000000', nonce: '0', nextNonce: String(sent.length), keysStored: false, generation: 0, count: sent.length, payments: sent.map(view).reverse(), lastSent: null, mined: { count: 0 } }); }
      if (path.startsWith('payments?')) return reply(200, { waiting: [] });
      if (path.startsWith('search?q=')) return reply(200, node.payments.filter(p => p.id.startsWith(path.slice(9))).map(p => ({ type: 'payment', id: p.id })));
      const one = node.payments.find(p => path === `payments/${p.id}`), signed = node.payments.find(p => path === `signed/${p.id}`);
      if (one) return reply(200, view(one));
      if (signed) return reply(200, { payment: Buffer.from(signed.bytes).toString('hex') });
      reply(404, { error: 'There is nothing like this.' });
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    nodes.push(server);
    return Object.assign(node, { api: String(server.address().port), on: ['--network', OTHER, '--api', String(server.address().port)] });
  }
  return { cwd, empty, env, run, made };
}

test('help: every option of the code is in it, with the code\'s own defaults, on every network', async () => {
  const named = text => new Set([...text.matchAll(/--([a-z][a-z-]*[a-z])/g)].map(m => m[1]));
  for (const key of Object.keys(NETWORKS)) {
    const n = NETWORKS[key], text = (await nostra(['node', '--network', key, '--help'])).out;
    assert.equal(text.trim(), help(n, DEFAULT_NETWORK).trim(), 'the help is for the network that was typed');
    for (const name of Object.keys(NODE_OPTIONS)) assert.ok(named(text).has(name), `--${name} isn't in the node's help`);
    for (const name of named(text)) assert.ok(NODE_OPTIONS[name] || ['help', 'version', 'check'].includes(name), `the node's help names --${name}`);
    assert.match(text, new RegExp(`--port <n> .*default ${n.port}\\)`)); assert.match(text, new RegExp(`--api <n> .*default ${n.api}\\)`)); assert.match(text, new RegExp(`open port ${n.port}\\)`));
    const watch = (await nostra(['watch', '--network', key, '--help'])).out;
    assert.match(watch, new RegExp(`the node on this computer \\(API port ${n.api}\\)`));
    for (const name of Object.keys(WATCH_OPTIONS)) assert.ok(named(watch).has(name), `--${name} isn't in watch's help`);
    for (const line of [...lines(text), ...lines(watch)]) assert.ok(line.length <= 80, line);
  }
  assert.equal(NODE_OPTIONS.places.def, '64'); assert.match(help(NETWORKS[DEFAULT_NETWORK]), /may connect in \(default 64\)/);
  const wallet = (await nostra('wallet help')).out;
  for (const name of Object.keys(WALLET_OPTIONS)) assert.ok(named(wallet).has(name), `--${name} isn't in the wallet's help`);
  for (const [name, c] of Object.entries(WALLET_COMMANDS)) if (c.group) assert.match(wallet, new RegExp(`nostra wallet ${name}\\b`));
  for (const name of Object.keys(UPDATE_OPTIONS)) assert.ok(named((await nostra('update --help')).out).has(name));
});

test('help: every command has its own, with --help, -h and in `wallet help <command>`', async () => {
  for (const [name, c] of Object.entries(WALLET_COMMANDS)) {
    if (name === 'help') continue;
    const own = name === 'tx' ? 'nostra tx' : `nostra wallet ${name}`, texts = [];
    for (const typed of [`wallet ${name} --help`, `wallet ${name} -h`, `wallet help ${name}`, ...(name === 'tx' ? ['tx --help'] : [])]) { const r = await nostra(typed); assert.equal(r.code, 0, typed); texts.push(r.out); }
    assert.equal(new Set(texts).size, 1);
    assert.ok(texts[0].startsWith(`${own}: ${c.what}\n`), texts[0]);
    for (const option of c.options ?? []) assert.match(texts[0], new RegExp(`--${option}\\b`));
    for (const [option, o] of Object.entries(WALLET_OPTIONS)) if (!o.all && !c.options?.includes(option)) assert.doesNotMatch(texts[0].split('For every wallet command')[0], new RegExp(`^  --${option} `, 'm'));
  }
});

test('the code reads no option that isn\'t in the table', () => {
  for (const [file, name, table] of [['start-node.js', 'values', NODE_OPTIONS], ['watch.js', 'values', WATCH_OPTIONS], ['wallet.js', 'options', WALLET_OPTIONS]]) {
    const code = readFileSync(join(HERE, file), 'utf8').replace(/\/\/.*$/gm, '');
    for (const [, dot, bracket] of code.matchAll(new RegExp(`(?<![\\w./])${name}(?:\\??\\.([a-z][\\w]*)|\\['([a-z-]+)'\\])`, 'g'))) assert.ok(table[dot ?? bracket] || (dot ?? bracket) === 'help', `${file} reads ${name}.${dot ?? bracket}`);
    assert.doesNotMatch(code, /parseArgs/);
  }
});

test('values: every option of every program refuses what is wrong, in one line, and starts nothing', async t => {
  const { run, made } = await world(t), node = await made();
  const cases = [];
  const add = (base, table, only = () => true) => {
    for (const [name, o] of Object.entries(table)) {
      if (!only(name, o)) continue;
      const own = new RegExp(`--${name}\\b`);
      if (!o.value) { cases.push([[...base, `--${name}=yes`], own], [[...base, `--no-${name}x`], /doesn't know the option/]); continue; }
      cases.push([[...base, `--${name}`, ''], own], [[...base, `--${name}`, ' '], own], [[...base, `--${name}`, '-1'], own], [[...base, `--${name}`], own]);
      if (!o.multiple) cases.push([[...base, `--${name}`, '1', `--${name}`, '2'], own]);
      if (o.check) for (const bad of ['abc', '0', '1.5', '1e3', '0x10', '99999999999', 'é']) cases.push([[...base, `--${name}`, bad], own]);
    }
    cases.push([[...base, '--bogus'], /doesn't know the option --bogus/], [[...base, '-x'], /doesn't know the option -x/]);
  };
  const quiet = ['--network', 'local', '--port', '29998', '--api', '29999'];
  add(['node', ...quiet.slice(0, 2)], NODE_OPTIONS, name => name !== 'network'); add(['mine', shop], NODE_OPTIONS, name => ['threads', 'port', 'network', 'mine'].includes(name));
  add(['watch'], WATCH_OPTIONS);
  for (const command of ['balance', 'send', 'tx', 'new']) add(command === 'tx' ? ['tx'] : ['wallet', command], WALLET_OPTIONS, (name, o) => o.all || WALLET_COMMANDS[command].options?.includes(name));
  for (const more of [['--peer', 'nowhere'], ['--proxy', 'tor'], ['--reserve', 'host'], ['--mine', 'abc'], ['--count-from', '2026-12-10T05:00:00Z'], ['--port', '5000', '--api', '5000'], ['one'], ['--folder', '/dev/null/x']]) cases.push([['node', ...quiet, ...more], null]);
  // An option that a wallet command doesn't use, and a word too many.
  for (const [command, c] of Object.entries(WALLET_COMMANDS)) {
    if (command === 'help') continue;
    for (const [name, o] of Object.entries(WALLET_OPTIONS)) if (!o.all && !c.options?.includes(name)) cases.push([['wallet', command, `--${name}`, ...(o.value ? ['x'] : [])], new RegExp(`--${name}\\b`)]);
    cases.push([['wallet', command, ...Array.from({ length: (c.max ?? 0) + 1 }, (_, i) => String(i + 1))], /a word too many/]);
  }
  await each(cases, async ([typed, what]) => refused(await run(typed), what));
  assert.equal(node.asked, 0);
  // With --json a refusal is JSON too, also for an option it doesn't know.
  for (const typed of [['wallet', 'balance', '--json', '--bogus'], ['wallet', 'send', shop, '1', '2', '--json'], ['wallet', 'nothing', '--json']]) { const r = await run(typed); assert.equal(r.code, 1); assert.equal(typeof JSON.parse(r.err).error, 'string'); }
  t.diagnostic(`${cases.length} cases`);
});

test('money: the wallet that was named, the amount that was typed, the network that was asked for', async t => {
  const { run, made } = await world(t), node = await made();
  refused(await run(['wallet', 'send', shop, '5', '--yes', '--name', 'savings', ...node.on]), /To use a wallet you have, write --wallet savings\./);
  refused(await run(['wallet', 'send', shop, '1', '500', '--yes', ...node.on]), /"500"\. An amount is one word, without spaces/);
  // A payment link is paid only on the network it names; one without a name (from before 1.2.5) is paid as before.
  const link = (await run(['wallet', 'receive', '2', '--wallet', 'savings', '--json', '--network', OTHER])).out;
  assert.equal(JSON.parse(link).link, `nostra:${savings}?network=${OTHER}&amount=2`);
  refused(await run(['wallet', 'send', `nostra:${shop}?amount=2&network=${DEFAULT_NETWORK}`, '--yes', ...node.on]), new RegExp(`This link asks for a payment on the ${DEFAULT_NETWORK}, and this command is for the ${OTHER}\\. Nothing was sent\\. To pay it there, add --network ${DEFAULT_NETWORK}\\.`));
  refused(await run(['wallet', 'send', `nostra:${shop}?network=${DEFAULT_NETWORK}`, '2', '--yes', ...node.on]), new RegExp(`This link asks for a payment on the ${DEFAULT_NETWORK}`)); // cut by a terminal at the "&"
  refused(await run(['wallet', 'send', `nostra:${shop}?amount=2&network=moon`, '--yes', ...node.on]), /a network this wallet doesn’t know/);
  // What a terminal leaves of a link: cut at the "&" or the "=", and pasted out of a page's source. None of them may read as a link without a network.
  for (const typed of [[`nostra:${shop}?network`, OTHER], [`nostra:${shop}?amount`, '5'], [`nostra:${shop}?`, '5'], [`nostra:${shop}?network=&amount=5`], [`nostra:${shop}?amount=5&network=`]]) refused(await run(['wallet', 'send', ...typed, '--yes', ...node.on]), /This link was cut off/);
  for (const typed of [`?amount=5&amp;network=${DEFAULT_NETWORK}`, `?amount=5&NETWORK=${DEFAULT_NETWORK}`, `?network=${OTHER}&network=${DEFAULT_NETWORK}&amount=5`, '?amount=5&amount=6']) refused(await run(['wallet', 'send', `nostra:${shop}${typed}`, '--yes', ...node.on]), /isn’t written the way a payment link is/);
  assert.equal(node.payments.length, 0, 'nothing was signed');
  const paid = await run(['wallet', 'send', shop, '5', '--yes', '--wallet', 'savings', ...node.on]);
  assert.equal(paid.code, 0, paid.all);
  assert.deepEqual([node.payments[0].from, node.payments[0].amount], [savings, 500_000_000n]);
  for (const [typed, amount] of [[`nostra:${shop}?amount=3&network=${OTHER}`, 300_000_000n], [`nostra:${shop}?amount=4`, 400_000_000n]]) {
    assert.equal((await run(['wallet', 'send', typed, '--yes', ...node.on])).code, 0);
    assert.equal(node.payments.at(-1).amount, amount);
  }
});

test('situations: each command names the real cause', async t => {
  const { run, made, empty, cwd } = await world(t), node = await made(), slow = await made({ synced: false, height: 50 });
  const asks = { overview: [], balance: [], history: [], send: [shop, '5', '--yes'], 'change-keys': ['--yes'], tx: ['ab'.repeat(32)] };
  await each(Object.entries(asks), async ([command, words]) => {
    const typed = ['wallet', command, ...words];
    // The node is on another network: said by every command that asks a node, with what to add.
    refused(await run([...typed, '--api', node.api]), new RegExp(`This node is on ${network.name}, and this command is for ${NETWORKS[DEFAULT_NETWORK].name}\\. To use this node, add --network ${OTHER}\\.`));
    // No node there: how to start one, on the network that was asked for.
    refused(await run([...typed, '--api', '1', '--network', OTHER]), new RegExp(`No node answers.*nostra node --network ${OTHER}, or nostra mine --network ${OTHER}`));
    if (command !== 'tx') refused(await run([...typed, ...node.on], { cwd: empty }), /There is no wallet on this computer yet\. Make one with: nostra wallet new/);
    // The node is still catching up: nothing is signed, and old numbers are called old.
    const r = await run([...typed, ...slow.on]);
    if (['send', 'change-keys'].includes(command)) refused(r, /still catching up \(block 50 of about 9,900\).*Nothing was sent/);
    else if (command !== 'tx') {
      assert.match(r.out, /still catching up \(block 50 of about 9,900\), so these numbers are old/);
      assert.equal(JSON.parse((await run([...typed, ...slow.on, '--json'])).out).synced, false);
      assert.equal(JSON.parse((await run([...typed, ...node.on, '--json'])).out).synced, true);
    }
  });
  assert.equal(slow.payments.length + slow.changes, 0);
  refused(await run('tx --api 1'), /Write the payment’s id/); // the missing id, not the missing node
  refused(await run('wallet export-backup nowhere/x.json'), /There is no folder .*nowhere/);
  for (const [typed, variable] of [['wallet new --name third', 'NOSTRA_PASSWORD'], ['wallet restore --name third', 'NOSTRA_WORDS'], ['wallet export-backup y.json', 'NOSTRA_PASSWORD']]) {
    const r = await run(typed, { env: {} }); // a script without them
    assert.equal(r.code, 1, r.all); assert.match(r.err, new RegExp(`${variable} isn't set`)); assert.doesNotMatch(r.all, RAW);
  }
  // --json answers in JSON, for every command that does something.
  const json = async (typed, o) => { const r = await run([...typed, '--json'], o); assert.equal(r.code, 0, r.all); return JSON.parse(r.out); };
  assert.match((await json(['wallet', 'new', '--name', 'third'])).address, /^0x[0-9a-f]{64}$/);
  assert.equal((await json(['wallet', 'export-backup', 'copy.json'])).file.endsWith('copy.json'), true);
  assert.equal((await json(['wallet', 'restore', '--name', 'fourth'], { env: { NOSTRA_PASSWORD: 'only for this test 123', NOSTRA_WORDS: entropyToPhrase(entropy(9)) } })).address, addressFor(entropy(9)));
  assert.equal((await json(['wallet', 'change-keys', '--yes', ...node.on])).id, node.changed);
  // (1.2.7) An answer about another key change is not a success: the id is this wallet's own.
  node.lies = true;
  const lied = await run(['wallet', 'change-keys', '--yes', ...node.on]);
  assert.equal(lied.code, 1, lied.all); assert.match(lied.err, /wasn't about this key change.*wallet history/s);
  writeFileSync(join(cwd, 'busy'), '');
  refused(await run(['node', '--network', 'local', '--port', '29996', '--api', '29997', '--folder', join(cwd, 'busy')]), /Can't use .*busy .*--folder/);
});

test('what a message tells people to run works exactly as it is printed', async t => {
  const { run, made, cwd } = await world(t), node = await made();
  const commands = text => [...text.matchAll(/nostra ((?:tx|wallet [a-z-]+)(?: (?:[0-9a-f]{8,}|--[a-z-]+(?: [^\s-][^\s]*)?))+)/g)].map(m => m[1].replace(/[.,]$/, ''));
  let ran = 0;
  for (const which of [['--wallet', 'savings'], ['--file', join(cwd, 'wallet.json')], []]) {
    const sent = await run(['wallet', 'send', shop, '5', '--yes', ...which, ...node.on]), list = await run(['wallet', 'history', ...which, ...node.on]);
    const again = nostra; // kept apart: these run as a person types them
    if (which.length) assert.ok(commands(sent.out).some(typed => typed.startsWith('tx ') && typed.includes(which[0])), `tx, for the wallet it was used with: ${sent.out}`);
    for (const typed of new Set([...commands(sent.out), ...commands(list.out)])) { const r = await again(typed, { cwd, env: { NOSTRA_PASSWORD: 'only for this test 123' } }); assert.equal(r.code, 0, `${typed}\n${r.all}`); ran++; }
    // A payment that the node lost: "send that same one again", as it is printed.
    const lost = await made();
    const nonce = node.payments.at(-1).nonce; lost.payments.push(...Array.from({ length: Number(nonce) + 1 }, (_, i) => ({ ...node.payments.at(-1), id: String(i).repeat(64).slice(0, 64), nonce: BigInt(i) })));
    const warned = await run(['wallet', 'send', shop, '5', '--yes', ...which, ...lost.on]);
    assert.match(warned.err, /may still go in/, warned.all);
    const [resend] = commands(warned.err);
    assert.ok(node.payments.some(p => resend.startsWith(`wallet resend ${p.id.slice(0, 10)} `)), warned.err); // the oldest lost one
    const r = await again(resend, { cwd });
    assert.equal(r.code, 0, `${resend}\n${r.all}`); ran++;
    assert.ok(resend.includes(lost.payments.at(-1).id.slice(0, 10)), 'the node has it now');
  }
  assert.ok(ran >= 6, `${ran} commands run as printed`);
  const made2 = await run('wallet new --name fifth');
  const [words] = commands(made2.out);
  assert.equal(words, 'wallet export-backup --words --wallet fifth');
});

test('a slow computer: the node closed the idle connection while the wallet was signing', async t => {
  const { run, made } = await world(t);
  // A node keeps an idle connection open for 5 s and says so. Here it cuts it much sooner, in the middle of the signing.
  for (const ms of [600, 1000, 1400]) {
    const node = await made({ cut: ms });
    const r = await run(['wallet', 'send', shop, '5', '--yes', '--again', ...node.on]);
    assert.equal(r.code, 0, r.all);
    assert.equal(node.payments.length, 1, 'it reached the node, once');
    await run(['wallet', 'send', shop, '5', '--yes', '--again', ...node.on]);
    assert.equal(node.payments.length, 2);
  }
});

test('answers from a pipe: one line for each question, and a pipe that ends too soon is said', async t => {
  const { cwd, made } = await world(t), node = await made(), secret = 'aaaabbbbccccdddd1';
  const piped = (typed, input, end = true) => new Promise(resolve => {
    const [first, ...words] = typed, child = spawn(process.execPath, [join(HERE, ...PROGRAM[`nostra ${first}`]), ...words], { cwd, env: { PATH: process.env.PATH, HOME: cwd, NO_COLOR: '1', NOSTRA_LAUNCHER: '1', NOSTRA_WALLET: join(cwd, 'wallet.json') } });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.stdin.on('error', () => {}).write(input); if (end) child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err, all: out + err }); });
  });
  for (const [name, input, end] of [['a', `${secret}\n${secret}\n`], ['b', `${secret}\r\n${secret}`], ['c', `${secret}\n${secret}\n`, false]]) { // the last: a pipe that stays open
    const r = await piped(['wallet', 'new', '--name', name, '--json'], input, end);
    assert.equal(r.code, 0, r.all); assert.match(JSON.parse(r.out).address, /^0x[0-9a-f]{64}$/); assert.ok(!r.all.includes(secret));
  }
  const back = await piped(['wallet', 'restore', '--name', 'd', '--json'], `${entropyToPhrase(entropy(11))}\n${secret}\n${secret}\n`);
  assert.equal(back.code, 0, back.all); assert.equal(JSON.parse(back.out).address, addressFor(entropy(11)));
  const half = await piped(['wallet', 'new', '--name', 'e'], `${secret}\n`);
  assert.equal(half.code, 1); assert.match(half.err, /nobody to ask here, and NOSTRA_PASSWORD isn't set/); assert.doesNotMatch(half.all, RAW);
  const other = await piped(['wallet', 'new', '--name', 'e'], `${secret}\nsomething else 123\n`);
  assert.equal(other.code, 1); assert.match(other.err, /The passwords aren't the same/);
  // A payment: the password from the pipe, and with "y" before it when --yes isn't given.
  const paid = await piped(['wallet', 'send', shop, '5', '--yes', ...node.on], 'only for this test 123\n');
  assert.equal(paid.code, 0, paid.all); assert.equal(node.payments.length, 1);
});

test('a printed command quotes a path the way that computer\'s terminal reads it', t => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform'), windows = process.platform === 'win32';
  t.after(() => Object.defineProperty(process, 'platform', real));
  const on = (platform, file) => { Object.defineProperty(process, 'platform', { ...real, value: platform }); const text = printed('node wallet.js tx 0x12', { file }); Object.defineProperty(process, 'platform', real); return text; };
  const path = String.raw`C:\Users\Ana (home)\my wallet.json`;
  assert.equal(on('win32', path), `node wallet.js tx 0x12 --file "${path}"`); // cmd.exe knows no single quotes
  assert.equal(on('linux', "/home/ana/ana's wallet.json"), String.raw`node wallet.js tx 0x12 --file '/home/ana/ana'\''s wallet.json'`);
  // And this computer's own terminal reads it as one word.
  const file = windows ? path : "/home/ana/ana's wallet.json", typed = printed(`"${process.execPath}" -p "process.argv[2]" --`, { file });
  assert.equal(execSync(typed, { encoding: 'utf8' }).trim(), file);
});

test('small causes, named: a fee of 0, an address without /api, a folder another node uses', async t => {
  const { run, made, cwd } = await world(t), node = await made();
  for (const fee of ['0', '0.00000001']) refused(await run(['wallet', 'send', shop, '1', '--fee', fee, '--yes', ...node.on]), /The fee must be at least [\d.]+ .* for [\d,]+ bytes/);
  refused(await run(['wallet', 'send', shop, '1', '--fee', 'abc', '--yes', ...node.on]), /Write the fee like/);
  refused(await run(['wallet', 'send', shop, '0', '--yes', ...node.on]), /The amount must be more than 0/);
  assert.equal(node.payments.length, 0);
  // A website where its API should be. It answers every address with a page, or with a 404.
  for (const code of [200, 404]) {
    const site = createServer((q, r) => { r.writeHead(code, { 'content-type': 'text/html' }).end('<!doctype html><title>Explorer</title>'); });
    await new Promise(done => site.listen(0, '127.0.0.1', done));
    t.after(() => { site.closeAllConnections(); site.close(); });
    const at = `http://127.0.0.1:${site.address().port}`;
    refused(await run(['wallet', 'balance', '--network', OTHER, '--api', at]), new RegExp(`${at} isn't a node's API\\. Add /api at the end: --api ${at}/api`));
    if (code === 200) refused(await run(['wallet', 'balance', '--network', OTHER, '--api', `${at}/api`]), /answered, but not as a Nostra node does/);
  }
  // The folder of a node that runs: which process it is comes before the advice about its file `lock`.
  const folder = join(cwd, 'chain');
  mkdirSync(folder);
  writeFileSync(join(folder, 'lock'), String(process.pid));
  const r = await run(['node', '--network', 'local', '--port', '29994', '--api', '29995', '--folder', folder]);
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, new RegExp(`already using this folder \\(process ${process.pid}\\)[^]*Stop that one first[^]*Only if process ${process.pid} isn't a Nostra node`));
});

test('questions: Ctrl+C stops in plain words, and nobody there is said too', async () => {
  const asked = keys => {
    const input = new PassThrough(), reader = createInterface({ input, output: new Writable({ write: (c, e, done) => done() }), terminal: true });
    const answer = askLine(reader, 'Send it? ', 'Nobody.', 'Stopped by hand.');
    keys === null ? input.end() : input.write(keys);
    return answer;
  };
  assert.equal(await asked('yes\r'), 'yes');
  assert.equal(await asked('\r'), '');
  await assert.rejects(asked('\x03'), /^Error: Stopped by hand\.$/); // Ctrl+C
  await assert.rejects(asked(null), /^Error: Nobody\.$/); // a script with nothing to type
  for (const file of ['wallet.js', 'start-node.js', 'wallet-file.js']) assert.equal(readFileSync(join(HERE, file), 'utf8').match(/reader\.question\(/g)?.length ?? 0, file === 'wallet-file.js' ? 1 : 0, `${file}: every question goes through askLine`);
});
