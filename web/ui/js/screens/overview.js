// Overview: the balance as a banknote, three quiet figures (spendable, network, miner), the latest
// activity, and the two-locks relief that says every payment is signed twice.
import { coins, cut } from '../../../core/money.js';
import { spendable } from '../../../core/history.js';
import { $, esc, icon, nf, secs, speed, toast } from '../dom.js';
import { accountName, cachedAccount, faucetHere, host, isWatch, loadAccount, me, netName, node, state, testTag, NM, tryAgain } from '../state.js';
import { arm, disarm } from '../minerule.js';
import { feedList, rememberFaucet } from './wallet.js';

// "1,284.50316" → big whole part, small decimals
// Balances on this screen always show four decimals, zeros included (quality, 9 Dec), so the banknote, "ready to
// spend" and "waiting" line up and add up by eye. Each is cut to four decimals before it is shown.
const CUT = 10000n, cut4 = units => { const v = BigInt(units); return v - (v % CUT); };
const fixed4 = units => { const s = coins(units, 4); if (s.startsWith('<')) return s; const [w, p = ''] = s.split('.'); return `${w}.${p.padEnd(4, '0')}`; };
const money = units => { const s = fixed4(units), i = s.indexOf('.'); return `${s.slice(0, i)}<small>${s.slice(i)}</small>${NM}`; };
// The balance counts up to a new value in about 0.7 s (calm ease-out); it is set at once for reduced motion.
function countUp(el, to) {
  const from = el.dataset.v ? BigInt(el.dataset.v) : 0n;
  if (el.dataset.v === String(to)) return;
  el.dataset.v = String(to);
  // the whole part's length (commas included) sizes the figure so a long balance still fits the paper
  el.style.setProperty('--len', String(Math.max(coins(from, 4).split('.')[0].length, coins(to, 4).split('.')[0].length)));
  if (from === to || matchMedia('(prefers-reduced-motion: reduce)').matches) { el.innerHTML = money(to); return; }
  const t0 = performance.now(), D = 700;
  const step = now => {
    if (!el.isConnected || el.dataset.v !== String(to)) return;
    const k = Math.min(1, (now - t0) / D), e = 1 - (1 - k) ** 3;
    el.innerHTML = money(k < 1 ? from + ((to - from) * BigInt(Math.round(e * 1e6))) / 1000000n : to);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
const groups4 = a => { const h = a.replace(/^0x/, ''); return `0x${h.slice(0, 4)} ${h.slice(4, 8)} … ${h.slice(-8, -4)} ${h.slice(-4)}`; };

// The note's engraving, drawn once per size and theme (it stays still): a guilloche rosette on the paper, fine
// engraved wave lines on the plate, and a carved egg-and-dart frame round the paper only (the plate and its picture are unframed).
// The plate is beside the paper on wide cards and under it on narrow ones; the drawing follows where it is.
function engrave(card) {
  const c = card?.querySelector('canvas.engrave'), x = c?.getContext('2d');
  if (!x) return () => {};
  const TAU = Math.PI * 2;
  const stroke = pts => { x.beginPath(); pts.forEach(([px, py], i) => (i ? x.lineTo(px, py) : x.moveTo(px, py))); x.closePath(); x.stroke(); };
  // points round a rounded rectangle, about `step` px apart, each with its outward normal
  const ring = (x0, y0, x1, y1, rr, step) => {
    const p = [];
    const seg = (ax, ay, bx, by, nx, ny) => { const n = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / step)); for (let i = 0; i < n; i++) p.push([ax + ((bx - ax) * i) / n, ay + ((by - ay) * i) / n, nx, ny]); };
    const arc = (cx, cy, a0) => { const n = Math.max(2, Math.round((rr * Math.PI) / 2 / step)); for (let i = 0; i < n; i++) { const a = a0 + (i / n) * (Math.PI / 2); p.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr, Math.cos(a), Math.sin(a)]); } };
    seg(x0 + rr, y0, x1 - rr, y0, 0, -1); arc(x1 - rr, y0 + rr, -Math.PI / 2);
    seg(x1, y0 + rr, x1, y1 - rr, 1, 0); arc(x1 - rr, y1 - rr, 0);
    seg(x1 - rr, y1, x0 + rr, y1, 0, 1); arc(x0 + rr, y1 - rr, Math.PI / 2);
    seg(x0, y1 - rr, x0, y0 + rr, -1, 0); arc(x0 + rr, y0 + rr, Math.PI);
    return p;
  };
  let drawn = '';
  const draw = () => {
    const b = card.getBoundingClientRect(), W = b.width, H = b.height, end = card.querySelector('.end');
    if (!W || !H || !end) return;
    const r = Math.min(2, devicePixelRatio || 1);
    // The same size, layout, sharpness and theme as last time: the drawing on the canvas is already right.
    const e0 = end.getBoundingClientRect(), f0 = card.querySelector('.foil')?.getBoundingClientRect();
    const key = [W, H, r, e0.left - b.left, e0.top - b.top, f0 ? f0.left - b.left : '', document.documentElement.dataset.theme].join();
    if (key === drawn) return;
    drawn = key;
    c.width = Math.round(W * r); c.height = Math.round(H * r);
    x.setTransform(r, 0, 0, r, 0, 0); x.clearRect(0, 0, W, H); x.lineJoin = 'round';
    const e = end.getBoundingClientRect(), down = e.top - b.top > 1; // narrow card: the plate sits under the paper
    const sx = down ? W : e.left - b.left, sy = down ? e.top - b.top : H;
    const css = getComputedStyle(card), tone = k => css.getPropertyValue(k).trim();
    const paper = () => { x.beginPath(); x.rect(0, 0, sx, sy); x.clip(); };
    // the paper's frame box: it closes just left of the foil thread, at one of three sizes
    const k = W < 620 ? 0.6 : W < 900 ? 0.8 : 1, v = n => n * k, lw = n => n * Math.max(0.75, k);
    const f = card.querySelector('.foil')?.getBoundingClientRect();
    const fw = down || !f ? sx : f.left - b.left + v(3), fh = sy;
    const plate = () => { x.beginPath(); if (down) x.rect(0, sy, W, H - sy); else x.rect(sx, 0, W - sx, H); x.clip(); };

    // Paper: a guilloche medallion. Two families of lobed rings run against each other, which weaves the net; a
    // rope ring closes it and a small rose sits in the middle.
    // Side by side the field runs on under the foil thread (the frame is open there), so nothing stops short of it.
    const fIn = !down && f ? f.left - b.left + f.width / 2 : fw;
    x.save(); paper(); x.beginPath(); x.rect(v(42.8), v(42.8), fIn - v(42.8), fh - v(85.6)); x.clip(); // inside the frame
    // The whole field first (founder, 7 Dec: "more complex on the whole card"): two families of waved lines woven
    // against each other across the paper, like the ground of a banknote, fading out behind the balance.
    { const x0 = v(42.8), x1 = fIn, y0 = v(42.8), y1 = fh - v(42.8), gap = v(7.5), amp = v(9);
      x.strokeStyle = tone('--g-paper'); x.lineWidth = 0.45;
      for (const ph of [0, Math.PI]) for (let y = y0 - amp, j = 0; y < y1 + amp; y += gap, j++) {
        x.beginPath();
        for (let X = x0; X <= x1 + 4; X += 3) { const Y = y + amp * Math.sin(X * 0.021 + j * 0.42 + ph) * (0.55 + 0.45 * Math.sin(X * 0.0047 + ph)); X === x0 ? x.moveTo(X, Y) : x.lineTo(X, Y); }
        x.stroke();
      } }
    // and the medallion, as large as the field allows, whole and clear of the thread
    const inH = fh - v(85.6), room = (fIn - v(42.8)) - v(14);
    const R = down ? Math.min(sy * 0.5, W * 0.3) : Math.min(inH * 0.5 / 1.1, room * 0.36), cx = down ? W * 0.74 : fIn - v(14) - R * 1.12, cy = sy * (down ? 0.56 : 0.5);
    x.globalCompositeOperation = 'destination-out'; x.beginPath(); x.arc(cx, cy, R * 1.1, 0, TAU); x.fill(); x.globalCompositeOperation = 'source-over';
    x.strokeStyle = tone('--g-paper'); x.lineWidth = 0.5;
    const N = 22, lobes = 18;
    for (const f of [1, -1]) for (let k = 0; k < N; k++) {
      const base = R * (0.42 + (0.5 * k) / N), pts = [];
      for (let s = 0; s < 420; s++) { const a = (s / 420) * TAU, rr = base * (1 + 0.075 * Math.sin(lobes * a + f * k * 0.2)); pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]); }
      stroke(pts);
    }
    for (const rr of [R * 0.97, R * 1.06]) { x.beginPath(); x.arc(cx, cy, rr, 0, TAU); x.stroke(); }
    for (const ph of [0, Math.PI]) { const pts = []; for (let s = 0; s < 720; s++) { const a = (s / 720) * TAU, rr = R * 1.015 + R * 0.035 * Math.sin(72 * a + ph); pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]); } stroke(pts); }
    for (let k = 0; k < 9; k++) { const pts = []; for (let s = 0; s < 360; s++) { const a = (s / 360) * TAU, rr = R * 0.34 * (0.35 + 0.65 * Math.abs(Math.cos(6 * a + (k * Math.PI) / 54))) * (0.6 + k * 0.05); pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]); } stroke(pts); }
    x.restore();

    // Plate: engraved wave lines, quiet at the top and fuller towards the foot where the strongbox stands.
    x.save(); plate();
    const px0 = down ? 0 : sx, py0 = down ? sy : 0, ph = H - py0, lc = tone('--g-plate');
    x.lineWidth = 0.6;
    for (let y = py0 + 2, i = 0; y < H + 6; y += 3.2, i++) {
      const t = (y - py0) / ph, a = Math.max(0, Math.min(1, (t - 0.3) / 0.6));
      if (a <= 0) continue;
      x.globalAlpha = a * a * (3 - 2 * a); x.strokeStyle = lc; x.beginPath();
      for (let X = px0; X <= W; X += 4) { const Y = y + 3.2 * Math.sin(X * 0.016 + i * 0.07) + 2 * Math.sin(X * 0.041 - i * 0.13); X === px0 ? x.moveTo(X, Y) : x.lineTo(X, Y); }
      x.stroke();
    }
    x.restore();

    // Frame: a carved egg-and-dart moulding round the paper, closed beside the foil thread (founder, 7 Dec: model D).
    // Outside a heavy fillet and a row of beads and reels, inside eggs in their shells with darts between, a lighter
    // inner rule, and a patera in each corner block. It scales with the card (1, 0.8, 0.6 at 900 and 620px); the text
    // insets in style.css follow the same sizes. The plate and its picture have no frame.
    const rgb = tone('--key-rgb') || '84,70,140', ink = a => `rgba(${rgb},${a})`;
    const fill = tone('--key-fill') || '#f7f4fc', egg = tone('--key-egg') || ink(0.12);
    // Side by side, the frame runs open into the foil thread (founder, 7 Dec): its right edge and right corner blocks
    // lie past the cut at the thread's middle, so the top and bottom bands end inside the thread.
    const open = !down && f, fc = open ? f.left - b.left + f.width / 2 : fw, FW = open ? fc + cb0() + v(24) : fw;
    function cb0() { return v(40.2); }
    const rect = n => x.strokeRect(n, n, FW - 2 * n, fh - 2 * n);
    const side = fn => { for (const [ox, oy, a, L] of [[0, 0, 0, FW], [FW, 0, Math.PI / 2, fh], [FW, fh, Math.PI, FW], [0, fh, -Math.PI / 2, fh]]) { x.save(); x.translate(ox, oy); x.rotate(a); fn(L); x.restore(); } };
    const cb = v(40.2);
    x.save(); paper(); if (open) { x.beginPath(); x.rect(0, 0, fc, H); x.clip(); } x.strokeStyle = ink(0.92);
    x.lineWidth = lw(2.2); rect(v(11.5));
    x.lineWidth = lw(0.6); rect(v(14.3)); rect(v(21));
    x.lineWidth = lw(1.4); rect(cb);
    x.lineWidth = lw(0.6); rect(v(42.8));
    side(L => {
      const u0 = cb + v(2), u1 = L - cb - v(2);
      // beads and reels
      { const n = Math.max(1, Math.round((u1 - u0) / v(13))), p = (u1 - u0) / n, y = v(17.65);
        for (let i = 0; i < n; i++) {
          const c = u0 + (i + 0.5) * p;
          x.beginPath(); x.ellipse(c, y, p * 0.28, v(2.3), 0, 0, TAU); x.fillStyle = egg; x.fill(); x.strokeStyle = ink(0.85); x.lineWidth = lw(0.9); x.stroke();
          if (i < n - 1) for (const d of [-v(1.5), v(1.5)]) { x.beginPath(); x.ellipse(c + p / 2 + d, y, v(0.8), v(2), 0, 0, TAU); x.fillStyle = ink(0.6); x.fill(); }
        } }
      // eggs in their shells, darts between
      { const n = Math.max(1, Math.round((u1 - u0) / v(15))), p = (u1 - u0) / n, top = v(21), ey = v(28.8);
        for (let i = 0; i < n; i++) {
          const c = u0 + (i + 0.5) * p, sw = p * 0.42;
          x.strokeStyle = ink(0.88); x.lineWidth = lw(1.15);
          x.beginPath(); x.moveTo(c - sw, top); x.lineTo(c - sw, ey); x.ellipse(c, ey, sw, v(8.6), 0, Math.PI, 0, true); x.lineTo(c + sw, top); x.stroke();
          x.beginPath(); x.ellipse(c, ey - v(0.4), p * 0.31, v(6.4), 0, 0, TAU); x.fillStyle = egg; x.fill(); x.lineWidth = lw(0.9); x.stroke();
          x.lineWidth = lw(0.5); x.strokeStyle = ink(0.6);
          for (const s of [0.55, 0.75]) { x.beginPath(); x.ellipse(c - v(0.6), ey - v(0.4), p * 0.31 * s, v(6.4) * s, 0, Math.PI * 0.55, Math.PI * 1.25); x.stroke(); }
          if (i < n - 1) {
            const d = u0 + (i + 1) * p; x.strokeStyle = ink(0.88); x.lineWidth = lw(0.9);
            x.beginPath(); x.moveTo(d, top); x.lineTo(d, v(34.5)); x.stroke();
            x.beginPath(); x.moveTo(d - v(2.3), v(33)); x.lineTo(d, v(37.6)); x.lineTo(d + v(2.3), v(33)); x.closePath(); x.fillStyle = ink(0.85); x.fill();
          }
        } }
      // the corner block where this side starts, with a patera
      const a = v(11.5), s = cb - a, m = a + s / 2, R = s * 0.3;
      x.fillStyle = fill; x.fillRect(a + lw(1.1), a + lw(1.1), s - lw(2.2), s - lw(2.2));
      x.strokeStyle = ink(0.92); x.lineWidth = lw(0.6); x.strokeRect(a + v(2.8), a + v(2.8), s - v(5.6), s - v(5.6));
      x.lineWidth = lw(1.1); x.beginPath(); x.arc(m, m, s * 0.36, 0, TAU); x.stroke();
      x.strokeStyle = ink(0.85); x.lineWidth = lw(0.7);
      for (let i = 0; i < 8; i++) { const t = (i / 8) * TAU; x.beginPath(); x.ellipse(m + Math.cos(t) * R * 0.5, m + Math.sin(t) * R * 0.5, R * 0.5, R * 0.2, t, 0, TAU); x.fillStyle = egg; x.fill(); x.stroke(); }
      x.beginPath(); x.arc(m, m, R * 0.16, 0, TAU); x.fillStyle = ink(0.85); x.fill();
    });
    x.restore();
  };
  // (a resize observer calls at most once a frame, before it is painted; a theme change always draws again)
  const recolour = () => { drawn = ''; draw(); };
  // while the side bar is dragged or springing, the card waits; it draws once when the rail settles
  const sizes = new ResizeObserver(() => { if (!document.documentElement.matches('.raildrag, .railanim')) draw(); }); sizes.observe(card);
  addEventListener('theme', recolour); addEventListener('railsettle', draw);
  draw();
  return () => { sizes.disconnect(); removeEventListener('theme', recolour); removeEventListener('railsettle', draw); };
}

export function overview() {
  let ms = null;
  const m = null, a0 = me();

  const drawMiner = () => {
    if (!$('#mspeed')) return;
    if (!m) { $('#mspeed').innerHTML = '—'; $('#mline').textContent = 'Mining isn’t available here.'; return; }
    if (!ms) return;
    $('#mspeed').innerHTML = ms.on ? `${speed(ms.speed)}<small> a second</small>` : 'Off';
    const h = ms.history.slice(-28), top = Math.max(1, ...h);
    const pairs = Array.from({ length: 14 }, (_, i) => ((h[i * 2] ?? 0) + (h[i * 2 + 1] ?? 0)) / 2);
    $('#mbars').innerHTML = ms.on || h.some(Boolean) ? pairs.map((v, i) => `<i class="${i > 10 ? 'on' : ''}" style="height:${Math.max(4, (v / top) * 100)}%"></i>`).join('') : '';
    const wait = ms.speed && state.status?.difficulty ? secs(Number(state.status.difficulty) / ms.speed) : '';
    $('#mline').textContent = ms.on ? `${ms.threads} thread${ms.threads > 1 ? 's' : ''}, ${nf(ms.found.length)} found here${wait ? `, a block every ${wait} or so` : ''}` : `${nf(state.account?.mined?.count ?? 0)} blocks mined by this address`;
    const b = $('#mc-go'); b.innerHTML = ms.on ? `${icon('stop')} Stop mining` : `${icon('play')} Start mining`; b.classList.toggle('main', !ms.on);
  };

  const drawNet = () => {
    const s = state.status; if (!$('#height') || !s) return;
    $('#height').innerHTML = nf(s.height);
    $('#netline').textContent = `${netName() || 'Network'}, ${nf(s.peers)} peer${s.peers === 1 ? '' : 's'}, ${nf(s.waiting)} waiting`;
  };

  // The numbers and the activity list for one answer from the node.
  const fill = a => {
    if (!a || !$('#bal')) return;
    const total = BigInt(a.balance), free = spendable(a) > 0n ? spendable(a) : 0n, wait = total > free ? total - free : 0n;
    countUp($('#bal'), total);
    $('#free').innerHTML = money(free);
    const waitShown = cut4(total) - cut4(free); // what the two figures above leave, so the three always add up
    $('#meter').style.width = `${total > 0n ? Number((free * 1000n) / total) / 10 : 0}%`;
    $('#meter').parentElement.hidden = total === 0n; // an empty wallet has nothing to measure
    const out = a.payments.filter(p => !p.height && p.from === me()).length;
    $('#wait').textContent = wait > 0n ? `${waitShown > 0n ? fixed4(waitShown) : coins(wait, 4)} waiting${out ? `, ${out} payment${out > 1 ? 's' : ''} going out` : ', mining rewards unlock after 20 blocks'}` : total > 0n ? 'Nothing locked' : '';
    $('#acts').innerHTML = feedList(a.payments, 5, a.mined?.blocks ?? []);
    drawMiner();
  };

  return {
    html: `<h1 class="sr">Overview</h1>
      <div class="ov">
        <section class="ov-top">
          <div class="holder"><article class="bank" aria-label="Balance">
            <div class="end" aria-hidden="true"></div>
            <canvas class="engrave" aria-hidden="true"></canvas>
            <div class="foil" aria-hidden="true"></div>
            <div class="face"><div class="l">Balance <span>${esc(isWatch() ? 'Watch only' : accountName())}</span></div><div class="big" id="bal"><span class="balwait">Waiting for the node…</span></div><div class="unit">${testTag()}</div></div>
            <div class="serial" title="This wallet’s address">${esc(groups4(a0))}</div>
            <p class="motto" lang="la" title="Signed twice">Bis signatum.<svg viewBox="0 0 160 8" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="M0 4.6C24 2 58 6 100 3.3c25-1.6 45-1.2 60 0-15-.2-35-.3-60 1.3C58 7.3 24 3.4 0 4.6Z"/></svg></p>
            <div class="vault"><img src="ui/art/cista-2.webp" width="1120" height="896" decoding="async" alt="Engraving of a strongbox built like a small temple, with a round vault door and wheel. Beside it, tall stacks of coins step up like stairs, and large Nostra coins marked with the N lean in front"></div>
            <div class="shine" aria-hidden="true"></div>
          </article>
          </div>
          <div class="ov-acts">${isWatch() ? '' : `<a class="act main" href="#/send" aria-label="Send: pay an address"><i>${icon('send')}</i><b>Send</b><span>Pay an address</span></a>`}<a class="act" href="#/receive" aria-label="${isWatch() ? 'Show the address and its code' : 'Receive: your address and code'}"><i>${icon('recv')}</i><b>${isWatch() ? 'Show the address' : 'Receive'}</b><span>${isWatch() ? 'The address and its code' : 'Your address and code'}</span></a><button class="act" type="button" data-copy="${esc(a0)}" aria-label="Copy address ${esc(cut(a0, 6, 4))}"><i>${icon('copy')}</i><b>Copy address</b><span>${esc(cut(a0, 6, 4))}</span></button><button class="act" id="tap" type="button" aria-label="Get testnet N from the faucet" hidden><i>${icon('plus')}</i><b>Get testnet N</b><span>From the faucet</span></button></div><div id="tapsay"></div>
        </section>
        <aside class="stele" aria-label="At a glance">
          <figure class="stele-head"><img src="ui/art/sera.webp" loading="lazy" decoding="async" width="900" height="690" alt="Stone relief of two padlocks on one plinth: every payment carries two locks"><figcaption><b>Every payment is signed twice.</b> ML-DSA-65 and SLH-DSA-SHA2-128s: two kinds of post-quantum maths, so breaking one isn’t enough.</figcaption></figure>
          <ul class="k-tiles st-tiles">
            <li class="k-tile"><span class="k-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 7h16v11H4zM4 7l2-3h12l2 3M15 12.5h2"/></svg></span><b id="free">—</b><span>${isWatch() ? 'at this address' : 'ready to spend'}</span><div class="meter" aria-hidden="true"><i id="meter"></i></div><small id="wait"></small></li>
            <li class="k-tile"><span class="k-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"/></svg></span><b id="height">—</b><span>latest block</span><small id="netline"></small></li>
          </ul>
        </aside>
        <section class="ov-act"><div class="sec-h"><h2>Activity</h2><a class="more" href="#/history">All history</a></div><div id="acts"><p class="loading"><span class="spin"></span> Loading…</p></div></section>
      </div>`,

    async live() {
      drawNet();
      // Coming back to Overview: the last answer shows at once, the fresh one follows (no "Waiting" each visit).
      const was = cachedAccount();
      if (was && $('#bal') && !$('#bal').dataset.v) fill(was);
      fill(await loadAccount());
    },

    async run(onEnd) {
      onEnd(engrave($('.bank')));
      const tap = $('#tap');
      if (faucetHere()) tap.hidden = false; // never on a network without a faucet of its own, whatever the node offers
      // The faucet gives once a day per address. The wallet remembers when this address last claimed and counts down,
      // so nobody clicks into an error. (The server keeps the real rule; this only mirrors it.)
      const key = `nostra-faucet:${me()}`, DAY = 864e5, sub = tap.querySelector('span');
      const left = () => Number(localStorage.getItem(key) || 0) + DAY - Date.now();
      const show = () => {
        const ms = left();
        if (ms > 0) { const mins = Math.ceil(ms / 6e4), h = Math.floor(mins / 60), m = mins % 60; tap.disabled = true; tap.classList.add('waiting'); sub.textContent = `Next coins in ${h} h ${m} min`; }
        else { tap.disabled = false; tap.classList.remove('waiting'); sub.textContent = 'From the faucet'; }
      };
      show(); const tick = setInterval(() => tap.isConnected ? show() : clearInterval(tick), 30e3);
      const say = $('#tapsay');
      const ask = async () => {
        if (left() > 0) return;
        tap.disabled = true; sub.textContent = 'Asking the faucet…';
        try {
          const { amount: got, id: gift } = await node.faucet(me());
          rememberFaucet(gift); localStorage.setItem(key, String(Date.now())); say.innerHTML = '';
          toast(`${coins(got)} N are on their way.`, 'good');
        } catch (e) {
          const text = e?.message || 'The faucet didn’t answer properly.';
          // Only the faucet's own daily rule for this address starts the countdown ("This address already had…", or
          // "You already had…" from an older node). Every other answer (the faucet is empty or busy, the connection's
          // own limit, no network, a refused payment) sent nothing: it is said here, with a button to ask again.
          if (e?.status === 429 && /already had/i.test(text)) { localStorage.setItem(key, String(Date.now())); say.innerHTML = ''; toast('This address already had testnet coins today.', 'bad'); }
          // No answer in time doesn't mean no coins: the faucet may still be signing the gift.
          else if (e?.slow) tryAgain(say, { title: 'The faucet is slow right now', text: 'It didn’t answer within a minute. The coins may still be on their way: look at Activity below before asking again.', again: ask });
          else tryAgain(say, { title: 'No coins were sent', text, again: ask });
        }
        show();
      };
      tap.onclick = ask;
      if (!m) { drawMiner(); return; }
      const poll = async () => { try { ms = await m.state(); drawMiner(); } catch { /* app closed */ } };
      await poll();
      $('#mc-go').onclick = async () => {
        const b = $('#mc-go'); b.disabled = true;
        try {
          const opts = { address: me(), threads: state.settings?.threads || Math.max(1, Math.floor(ms.cores / 2)), algorithm: ms.algorithm };
          if (ms.on) disarm(); else arm(opts);
          ms = ms.on ? await m.stop() : await m.start(opts);
          toast(ms.on ? 'Mining started.' : 'Mining stopped.', 'good');
        } catch (e) { toast(e.message, 'bad'); }
        b.disabled = false; drawMiner(); dispatchEvent(new Event('mining'));
      };
      const t = setInterval(poll, 2000); onEnd(() => clearInterval(t));
    },
  };
}
