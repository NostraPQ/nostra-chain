// Limits how often someone can ask for something. Names, such as a visitor's IP address, are scrambled
// with a random key that's never saved, so they can't be read back. Nothing is written to disk.
import { createHmac, randomBytes } from 'node:crypto';
import { isIP, isIPv6 } from 'node:net';

const CLEAN_EVERY = 60_000; // milliseconds

export class Limits {
  constructor(now = Date.now, maxSeen = 200_000) {
    Object.assign(this, { now, maxSeen, secret: randomBytes(32), cleaned: 0 });
    this.seen = new Map(); // scrambled name -> { times, period }
  }

  // Counts one request. Returns a function that gives it back, or null if there were too many.
  take(name, most, period) {
    const now = this.now();
    this.clean(now);
    const key = createHmac('sha256', this.secret).update(name).digest('hex');
    const times = (this.seen.get(key)?.times ?? []).filter(time => now - time < period);
    if (times.length >= most) return null;
    // Full table: first drop the names whose times have all run out (at once, not after CLEAN_EVERY; before
    // 1.2.4 a full table refused every new visitor); refuse a new name only if it is still full, so nobody can flush their
    // own limit.
    if (!this.seen.has(key) && this.seen.size >= this.maxSeen) this.clean(now, true);
    if (!this.seen.has(key) && this.seen.size >= this.maxSeen) return null;
    const entry = { times: [...times, now], period };
    this.seen.set(key, entry);
    return () => {
      const { times: latest } = this.seen.get(key) ?? { times: [] };
      if (latest.includes(now)) latest.splice(latest.indexOf(now), 1);
    };
  }

  clean(now, force = false) {
    if (!force && now - this.cleaned < CLEAN_EVERY) return;
    this.cleaned = now;
    for (const [key, { times, period }] of this.seen) if (!times.some(time => now - time < period)) this.seen.delete(key);
  }
}

// The API only listens on this computer, so a visitor from outside comes through a web server on it, which adds their
// address at the end of X-Forwarded-For. Anything before that was written by the visitor and can't be trusted. The
// header counts only with `trustProxy` (--trust-proxy), set by an operator whose web server writes it: without such a
// server, a program or a page on this computer could write any address there and get a fresh limit every time.
// Without it, every request is this computer's.
export function visitor(request, trustProxy = false) {
  const ip = trustProxy ? request.headers['x-forwarded-for']?.split(',').at(-1).trim() : undefined;
  return `visitor ${isIP(ip) ? home(ip) : 'on this computer'}`;
}

// Homes get a whole block of IPv6 addresses (a /64 up to a /48), so only the first 56 bits count.
export function home(ip) {
  if (!isIPv6(ip)) return ip;
  // An IPv4 address written the IPv6 way (::ffff:1.2.3.4) is that IPv4 visitor, not one shared IPv6 home.
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  const [start, end] = ip.toLowerCase().split('::').map(part => part.split(':').filter(Boolean));
  const gap = end ? Array(Math.max(0, 8 - start.length - end.length)).fill('0') : [];
  const parts = [...start, ...gap, ...(end ?? [])].slice(0, 4).map(part => parseInt(part, 16));
  parts[3] &= 0xff00;
  return parts.join(':');
}
