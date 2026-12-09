// Charts for History's tabs: your balance, payments by day and fees; and the network's state.
import { coins } from '../../../core/money.js';
import { balanceSeries, byDay, feeSeries, totals } from '../../../core/history.js';
import { bars, line } from '../charts.js';
import { $, esc, icon, nf, secs, speed } from '../dom.js';
import { loadAccount, node, state, amount, onTest } from '../state.js';

const day = t => (Math.floor(t / 86400) === Math.floor(Date.now() / 86_400_000) ? 'Today' : new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })); // the day buckets are UTC days
const plural = (n, one, many = `${one}s`) => `${nf(n)} ${n === 1 ? one : many}`;

// A row of figures in one even grid: a label, the number, one quiet line. No orphans: the grid picks 6, 4, 3 or 2 across.
const stat = (k, v, sm, ic = '') => `<div class="hx-stat"><dt>${ic ? icon(ic) : ''}${k}</dt><dd class="hx-v">${v}</dd><dd class="hx-sm">${sm}</dd></div>`;
const statRow = (id, n) => `<dl class="hx-stats" data-n="${n}" id="${id}">${Array.from({ length: n }, () => '<div class="hx-stat is-wait"><dt>&nbsp;</dt><dd class="hx-v">&nbsp;</dd><dd class="hx-sm">&nbsp;</dd></div>').join('')}</dl>`;

// One chart card: a title, what the numbers are, the latest value on the right, then the plot.
const card = (id, title, what, size = '', extra = '') => `<section class="k-panel hx-card ${size}"><header class="hx-ch"><div><h3>${title}</h3><p>${what}</p></div><span class="hx-now" id="${id}-now">${extra}</span></header><div class="chart" id="${id}"></div></section>`;

export function chartsTab() {
  return {
    html: `<div class="hx">${statRow('totals', 4)}
      <div class="hx-charts">
        ${card('cbal', 'Balance over time', 'Coins in this wallet, after every block and payment', 'wide')}
        ${card('cday', 'Payments by day', 'The last 14 days', '', '<span class="legend"><span><i style="background:var(--c2)"></i>Received</span><span><i style="background:var(--c3)"></i>Sent</span></span>')}
        ${card('cfee', 'Fees paid', 'Running total, in N')}
      </div>
      <p class="hint hx-foot">Charts use the newest 50 payments and 50 mined blocks, which is what the node lists for one address.</p></div>`,
    async live() {
      const a = await loadAccount(); if (!$('#totals')) return;
      const t = totals(a), mined = a.mined?.count ?? 0;
      $('#totals').innerHTML = stat('Balance', amount(a.balance, 4), onTest() ? 'on the test network' : 'in this wallet', 'chart')
        + stat('Received', amount(t.received, 4), plural(t.inCount, 'payment'), 'in')
        + stat('Sent', amount(t.sent, 4), `${plural(t.outCount, 'payment')}, ${coins(t.fees, 4)} in fees`, 'out')
        + stat('Mined', nf(mined), mined === 1 ? 'block found by this address' : 'blocks found by this address', 'pick');
      line($('#cbal'), balanceSeries(a), { unit: 'N', h: 240, label: 'Balance over time', empty: 'Your balance shows here once coins arrive.' });
      const last = balanceSeries(a).at(-1); $('#cbal-now').innerHTML = last ? amount(a.balance, 2) : '';
      bars($('#cday'), byDay(a).map(d => ({ label: day(d.day), values: [d.in, d.out] })), { h: 200, names: ['Received', 'Sent'], unit: 'payments', label: 'Payments by day', empty: 'No payments in the last 14 days.' });
      const fees = feeSeries(a);
      if (fees.length > 2) line($('#cfee'), fees, { h: 200, unit: 'N paid in fees', label: 'Fees paid', tick: v => nf(v, 4) });
      else $('#cfee').innerHTML = `<p class="quiet ch-empty" style="min-height:200px"><span>${fees.length ? 'Only one fee so far. The line starts with the second.' : 'You haven’t paid any fees yet.'}</span></p>`;
      $('#cfee-now').innerHTML = t.fees ? `${amount(t.fees)} in all` : '';
    },
  };
}

const SPANS = { day: 'the last 24 hours', week: 'the last 7 days', all: 'since the network started' };
export function networkTab() {
  let span = 'day';
  const draw = async () => {
    const [c, s] = await Promise.all([node.charts(span), node.stats()]);
    if (!$('#nstats')) return;
    const pts = c.points.filter(p => p.blocks || p.difficulty), times = c.points.filter(p => p.blocks);
    $('#nstats').innerHTML = stat('Height', nf(state.status?.height ?? s.height), 'blocks so far', 'block')
      + stat('Difficulty', nf(Number(state.status?.difficulty ?? 0)), 'tries for a block', 'bolt')
      + stat('Block time', secs(s.blockTime), 'average of the last 90', 'clock')
      + stat('Network speed', `${speed(s.power)} H/s`, 'all miners together', 'chart')
      + stat('Miners', nf(s.day.miners), 'in the last 24 hours', 'pick')
      + stat('Payments', nf(s.day.payments), 'in the last 24 hours', 'hist');
    $('#nspan').textContent = `Over ${SPANS[span]}`;
    line($('#cdiff'), pts.map(p => ({ t: p.time, v: p.difficulty })), { unit: 'tries a block', h: 200, label: 'Difficulty' });
    line($('#ctime'), times.map(p => ({ t: p.time, v: p.blockTime })), { unit: 'a block', h: 200, label: 'Block times', format: v => secs(v), tick: v => (v >= 120 && v % 60 === 0 ? `${v / 60} min` : `${nf(v)} s`) });
    const label = t => new Date(t * 1000).toLocaleString('en-GB', span === 'day' ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' });
    bars($('#cminers'), c.points.map(p => ({ label: label(p.time), values: [p.miners] })), { h: 200, unit: 'miners', names: [], colours: ['--c2'], label: 'Miners', empty: 'There isn’t enough data yet.', last: c.points.length && Date.now() / 1000 - c.points.at(-1).time < 900 ? 'Now' : '' });
    const lastOf = (list, k) => list.length ? list.at(-1)[k] : null, d = lastOf(pts, 'difficulty'), bt = lastOf(times, 'blockTime'), mn = lastOf(c.points, 'miners');
    $('#cdiff-now').textContent = d == null ? '' : `${nf(d)} now`;
    $('#ctime-now').textContent = bt == null ? '' : `${secs(bt)} now`;
    $('#cminers-now').textContent = mn == null ? '' : `${nf(mn)} now`;
  };
  return {
    html: `<div class="hx">${statRow('nstats', 6)}
      <div class="hx-bar"><p class="hx-span" id="nspan" aria-live="polite">Over ${SPANS.day}</p><div class="seg" id="span" role="group" aria-label="Time range"><button type="button" data-s="day" aria-pressed="true">Day</button><button type="button" data-s="week" aria-pressed="false">Week</button><button type="button" data-s="all" aria-pressed="false">All</button></div></div>
      <div class="hx-charts three">
        ${card('cdiff', 'Difficulty', 'Average tries it takes to find a block')}
        ${card('ctime', 'Block times', 'Average time between blocks')}
        ${card('cminers', 'Miners', 'Addresses that found a block')}
      </div></div>`,
    run() {
      $('#span').onclick = e => {
        const b = e.target.closest('[data-s]'); if (!b || b.dataset.s === span) return;
        span = b.dataset.s; for (const x of $('#span').children) x.setAttribute('aria-pressed', x === b);
        draw().catch(() => {});
      };
    },
    async live() { await draw(); },
  };
}
