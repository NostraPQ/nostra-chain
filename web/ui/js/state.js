// What every screen shares: the locked wallet file, what the node last said, and a few helpers.
import { coins } from '../../core/money.js';
import { cleanAccounts } from '../../core/accounts.js';
import { cleanBook } from '../../core/book.js';
import { DEFAULT_NETWORK, NETWORKS, fileNetwork, fileProblem, hasFaucet, readNetwork, signingNetwork } from '../../core/networks.js';
import { esc, icon } from './dom.js';
import { band } from './scene.js';
import { host, node } from './host.js';

export const state = {
  hello: null, // what the desktop app or website said about itself
  settings: null,
  vault: null, // the locked wallet file; its address is readable without the password
  info: null, // { address, kind, generation } while unlocked
  status: null, // the node's latest status
  network: null, // the node's description of its network
  account: null, // the node's view of the account in use
  online: false,
  accounts: [], // [{ index, name, address }]: Account I, II… from the same words
  active: 0, // the account in use
  book: [], // the address book: [{ name, address }]
  labels: {}, // payment id → the owner's label
  seen: '', // the network an older wallet file was first used on, from before files named their network
  wrongNet: '', // why nothing is signed or sent here: the node or the wallet file is on another network ('' : all fine)
  payLink: null, // a payment request waiting to fill in Send
  wallets: { current: '', list: [] }, // every wallet in this browser: [{ id, name, kind, address }]
  adding: false, // set while a wallet is being added next to the others
};

export const redraw = () => dispatchEvent(new Event('redraw'));
export const go = to => { if (location.hash === to) redraw(); else location.hash = to; };
export const isWatch = () => state.vault?.type === 'nostra-watch';
// The address in use: the chosen account while unlocked, or the wallet's own address.
export const me = () => (!isWatch() && state.info?.address) || state.vault?.address || '';
export const accountName = () => state.accounts.find(a => a.index === state.active)?.name ?? 'My wallet';
// The accounts the lists show: every one the owner hasn't hidden (the one in use always shows).
export const shownAccounts = () => state.accounts.filter(a => !a.hidden || a.index === state.active);
// What can be done to accounts (add, rename, switch, hide, show, look for old ones). app.js fills this in, so the
// rail menu and Settings use the very same steps.
export const accountActs = {};
// A removed wallet leaves no note of its addresses in this browser: what the faucet button remembered goes with it.
export function forgetFaucet(addresses, last = false) {
  try {
    for (const a of new Set(addresses)) if (a) { localStorage.removeItem(`nostra-faucet:${a}`); localStorage.removeItem(`nostra-faucet-ids:${a}`); }
    if (last) localStorage.removeItem('nostra-faucet-ids'); // the older, shared list, once no wallet is left here
  } catch { /* storage is off: nothing was kept */ }
}
export const thisWallet = () => state.wallets.list.find(w => w.id === state.wallets.current) ?? null;
// After the open wallet changed (another one opened, or it was removed): its file, accounts and labels.
export async function reopen() {
  state.wallets = await host.wallets();
  state.vault = await host.loadVault(); state.info = null; state.account = null; state.after = null; state.seen = ''; state.wrongNet = '';
  await loadData();
}

// The small files kept next to the wallet: account names, the address book, labels and the network last seen.
export async function loadData() {
  const [acc, book, labels, seen] = await Promise.all(['accounts', 'book', 'labels', 'network'].map(n => host.data(n).catch(() => null)));
  const main = state.vault?.address ?? '';
  const mine = acc?.main === main;
  state.accounts = main && !isWatch() ? cleanAccounts(mine ? acc.list : [], main) : [];
  state.active = mine && state.accounts.some(a => a.index === acc.active) ? acc.active : 0;
  state.book = cleanBook(book);
  state.labels = labels && typeof labels === 'object' ? labels : {};
  state.seen = typeof seen === 'string' ? seen : '';
  // A wallet file from before files named their network gets its network written in now (see core/networks.js).
  // The line sits outside the lock, so no password is needed and the locked part stays byte for byte the same.
  if (state.vault && !state.vault.network) {
    state.vault = { ...state.vault, network: fileNetwork(state.vault, state.seen) };
    host.saveVault(state.vault).catch(() => {}); // kept in memory either way; the next start tries again
  }
}
export const saveAccounts = () => host.saveData('accounts', { main: state.vault.address, list: state.accounts, active: state.active });
export const saveBook = () => host.saveData('book', state.book);
export const saveLabels = () => host.saveData('labels', state.labels);
// What the wallet makes of the node's network: { network, problem, text } (core/networks.js).
export const network = () => readNetwork(state.status);
// The network to sign for: the wallet file's own, with this wallet's name and first block for it. Throws, with
// words for the person, when the node is on another network. The node never chooses what is signed.
export const net = () => signingNetwork(state.vault, state.status, state.seen);
// The network a new wallet file is made for: the one the node is on, or this wallet's own while there is no answer.
export function homeNetwork() {
  const read = network();
  if (read.problem === 'none') return NETWORKS[DEFAULT_NETWORK].name;
  if (read.problem) throw new Error(`${read.text} A wallet can’t be made or opened on it.`);
  return read.network.name;
}
// Why a wallet file from outside can't be opened here, or ''. A file without a network line is a testnet file.
export const importProblem = file => fileProblem(file, network().network);
export const faucetHere = () => hasFaucet(network().network, node.features);
// The block explorer's page for `path` on this network, or '' when the network has none.
export const explorerAt = path => { const at = network().network?.explorer; return at ? `${at}/${path}` : ''; };
// Amounts show the number and the Nostra mark as the coin sign. The coin's unit is N, and the mark is read out as "N". On a test network a small tag says so.
export const NM = '<svg class="nm" viewBox="0 0 700 700" role="img" aria-label="N"><path fill="currentColor" d="M0 0H300V300H500V600H600V0H700V700H400V400H200V100H100V700H0Z"/></svg>';
export const onTest = () => network().network?.kind !== 'main';
export const testTag = () => onTest() ? '<span class="tag nt">Testnet</span>' : '';
export const testCoins = () => 'coins';
export const amount = (units, digits = 8) => `<span class="amt">${coins(units, digits)}${NM}</span>`;
export { host, node };

// One question per address at a time: a screen opening while the same answer is on its way waits for that one.
// state.accountFor says whose answer state.account is, so a screen can show it at once and refresh after.
let asking = null;
export async function loadAccount() {
  const who = me(); if (!who) return null;
  if (asking?.who === who) return asking.p;
  // The node lists an address's waiting payments only when it sent them. Payments coming in (like a faucet gift) are
  // found in the node's list of waiting payments and shown too, marked as waiting, until a block takes them.
  const coming = node.waiting ? node.waiting().catch(() => []) : Promise.resolve([]);
  const p = Promise.all([node.account(who), coming]).then(([a, w]) => {
    const known = new Set((a.payments ?? []).map(x => x.id));
    const extra = (Array.isArray(w) ? w : []).filter(x => x?.to === who && x.from !== who && x.kind !== 'keyChange' && !known.has(x.id)).map(x => ({ ...x, height: null, coming: true }));
    if (extra.length) a = { ...a, payments: [...extra, ...(a.payments ?? [])] };
    if (me() === who) { state.account = a; state.accountFor = who; }
    return a;
  })
    .finally(() => { if (asking?.p === p) asking = null; });
  asking = { who, p };
  return p;
}
// The last answer for the address in use, if there is one (shown while a fresh one is asked for).
export const cachedAccount = () => (state.account && state.accountFor === me() ? state.account : null);

// The opening of each screen: Latin title, plain English, a line, and engraved art.
export function hero({ la, en, lead = '', art = '', alt = '', extra = '' }) {
  return `<header class="hero rise"><div><h1>${la}</h1><p class="en">${en}</p>${lead ? `<p class="lead">${lead}</p>` : ''}${extra}</div>${art ? `<img class="art" src="ui/art/${art}.webp" alt="${esc(alt)}" decoding="async">` : ''}</header>`;
}

// The top of each screen inside the app: an English title, its Latin name, one line, and buttons.
export function page({ title, la = '', sub = '', acts = '', back = '', art = '', alt = '', hero = '' }) {
  if (art) return band({ art, alt, title, la, sub, acts, back, hero });
  return `${back ? `<a class="back" href="${esc(String(back[0]).startsWith('#/') ? back[0] : '#/overview')}">${icon('back')} ${esc(back[1])}</a>` : ''}<header class="ph"><div><h1>${title}${la ? `<span class="la">${la}</span>` : ''}</h1>${sub ? `<p>${sub}</p>` : ''}</div>${acts ? `<div class="acts">${acts}</div>` : ''}</header>`;
}

// An empty state: a small engraved picture, a line, and what to do next.
// An empty list: the kit's state card, with a calm line icon and no colour.
const EMPTY_ICON = '<span class="k-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 13l2.5-7h11L20 13v5H4zM4 13h5l1 2h4l1-2h5"/></svg></span>';
export const emptyState = ({ title, text = '', action = '' }) => `<div class="k-state empty">${EMPTY_ICON}<div>${title ? `<b>${title}</b>` : ''}${text ? `<p>${text}</p>` : ''}${action ? `<div class="k-act">${action}</div>` : ''}</div></div>`;

// Tabs inside a screen. items: [[key, label]]; each links to #/<screen>/<key>.
export const tabs = (screen, items, current) => `<nav class="tabs" role="tablist">${items.map(([k, label]) => `<a role="tab" href="#/${screen}/${k}" aria-selected="${k === current}">${label}</a>`).join('')}</nav>`;

// A request that failed: a plain line where the answer would have been, and a button that really asks again.
// `again` may take a while; the button waits for it, so two tries never run at once.
export function tryAgain(el, { title = '', text, again, label = 'Try again' }) {
  if (!el) return;
  el.innerHTML = `<div class="note bad retry" role="alert"><div>${title ? `<b>${esc(title)}</b>` : ''}${esc(text)}</div><button class="btn sm" type="button" data-again>${esc(label)}</button></div>`;
  const b = el.querySelector('[data-again]');
  b.onclick = async () => { b.disabled = true; b.textContent = 'Trying…'; try { await again(); } catch { /* the caller shows what went wrong */ } finally { if (b.isConnected) { b.disabled = false; b.textContent = label; } } };
}
export const loading = (text = 'Loading…') => `<p class="loading"><span class="spin"></span> ${text}</p>`;
// The network's short name for the page. A network this version doesn't work with is not named.
export const netName = () => { const read = network(); return read.problem === 'none' ? '' : read.network && !read.network.hidden ? read.network.label : 'Another network'; };

export const needs = (text = 'Needs chain support') => `<span class="tag need">${text}</span>`;
export const dirIcon = out => `<span class="dir ${out ? 'out' : 'in'}">${icon(out ? 'out' : 'in')}</span>`;
