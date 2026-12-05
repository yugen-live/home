'use strict';
// security.js — the front door for the web app.
//
// Yūgen is a plain website now: there is no device key and nothing to pair, so
// what is left here is the protection a public site needs.
//
//   1. Malicious websites in the browser. A page on the internet can POST to
//      this server without reading the reply (CSRF). A request that changes
//      state must name this site in its Origin header.
//   2. Request budgets. Every address gets a token bucket per class of request,
//      so one client cannot spend the server on everyone else's behalf.
//   3. Abuse of the stream proxy as an open relay: targets are restricted to
//      http(s) public hosts that the app itself handed to the player, and
//      private/loopback/link-local addresses are refused.
//
// Everything else — accounts, sessions, profiles — lives in server.js and
// store.js.

const dns = require('dns');
const os = require('os');

let cachedAddresses = null;
let cachedAt = 0;

// Render/Fly/Railway put a proxy in front of Node. Only trust its forwarding
// header when the deployment explicitly says it is behind a trusted proxy.
const TRUST_PROXY = process.env.YUGEN_TRUST_PROXY === '1';

/** IPv4/IPv6 addresses that genuinely belong to this machine. */
function localAddresses() {
  if (cachedAddresses && Date.now() - cachedAt < 60 * 1000) return cachedAddresses;
  const out = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.address) out.add(String(iface.address).toLowerCase());
    }
  }
  // Public hostnames are an explicit allowlist. RENDER_EXTERNAL_HOSTNAME is
  // supplied by Render; a custom domain goes in YUGEN_ALLOWED_HOSTS.
  const extraHosts = [
    process.env.YUGEN_ALLOWED_HOSTS,
    process.env.YUGEN_PUBLIC_HOST,
    process.env.RENDER_EXTERNAL_HOSTNAME,
  ].filter(Boolean).join(',');
  for (const extra of extraHosts.split(',')) {
    let host = extra.trim().toLowerCase();
    if (!host) continue;
    try {
      host = new URL(host.includes('://') ? host : `https://${host}`).hostname;
    } catch { /* keep the raw value */ }
    if (host) out.add(host);
  }
  // A deliberately configured private tailnet hostname is treated like a local
  // interface for Host/Origin checks. No request-supplied forwarded host is
  // accepted, and the URL itself must still be an explicit HTTPS hostname.
  try {
    const remote = new URL(String(process.env.YUGEN_TAILSCALE_URL || ''));
    if (remote.protocol === 'https:' && /^[a-z0-9.-]+$/i.test(remote.hostname)) {
      out.add(remote.hostname.toLowerCase());
    }
  } catch { /* no remote HTTPS name configured */ }
  cachedAddresses = out;
  cachedAt = Date.now();
  return out;
}

const clientIp = (req) => {
  if (TRUST_PROXY) {
    const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '')
      .split(',')[0]
      .trim();
    if (forwarded) return forwarded.replace(/^::ffff:/, '');
  }
  return String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
};

function isLoopback(ip) {
  return ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.') || ip.startsWith('::ffff:127.');
}

function isPrivateIp(ip) {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true; // link-local + cloud metadata
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  const low = String(ip).toLowerCase();
  return (
    low === '::1' ||
    low.startsWith('fc') ||
    low.startsWith('fd') ||
    low.startsWith('fe80') ||
    low === '::'
  );
}

// ---------------------------------------------------------------------------
// same-origin check
//
// The site is public now, so "is this a name that belongs to this machine" is
// the wrong question — the answer has to hold for whatever domain the app is
// served from. What a public site still needs is CSRF protection: a POST from
// somebody else's page must not ride this site's cookies. The Origin header is
// the browser's own word on where a request came from, and it must name the
// host this request is addressed to. A request with no Origin at all (curl, a
// top-level form navigation) carries no borrowed authority to abuse.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let host = '';
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const expected = String(req.headers.host || '').trim().toLowerCase();
  return Boolean(expected) && host === expected;
}

// ---------------------------------------------------------------------------
// rate limiting (per client address, token bucket)

const buckets = new Map();

/**
 * Token bucket, one per (bucket, address).
 *
 * The `bucket` name matters more than it looks: a single map keyed by address
 * alone means a stricter caller *re-sizes* the allowance every other caller is
 * spending. The sign-in limiter (12 burst) sharing a bucket with the general API
 * limiter (90 burst) capped the whole device at 12 tokens the moment anyone
 * signed in — the app would answer 429 for the next twenty seconds with nothing
 * wrong. Separate names keep each budget its own.
 */
function allow(ip, { rpm, burst, bucket = 'default' }) {
  const now = Date.now();
  const key = `${bucket}:${ip}`;
  const state = buckets.get(key) || { tokens: burst, ts: now };
  state.tokens = Math.min(burst, state.tokens + ((now - state.ts) / 60000) * rpm);
  state.ts = now;
  if (state.tokens < 1) {
    buckets.set(key, state);
    return false;
  }
  state.tokens -= 1;
  buckets.set(key, state);
  return true;
}

/**
 * Forget every rate-limit bucket. Test-support only: a suite that hammers the
 * API deliberately should start the next case from a full bucket instead of
 * inheriting the debt of the previous one.
 */
function clearRateLimits() {
  buckets.clear();
}

// ---------------------------------------------------------------------------
// response headers

const CSP = [
  "default-src 'self'",
  // gstatic serves the Firebase auth SDK, loaded only when this server has a
  // Firebase project configured (see firebase.js and the sign-in screen).
  "script-src 'self' https://www.gstatic.com",
  "worker-src 'self' blob:", // hls.js spawns its demuxer worker from a blob URL
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self' https:",
  "frame-src https:",
  "font-src 'self' data:",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'self'",
].join('; ');

function securityHeaders(extra = {}) {
  return {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), usb=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// proxy target policy

const trustedProxyHosts = new Set();

/** Providers call this for every host they hand to the player. */
function trustProxyHost(url) {
  try {
    const host = new URL(url).host;
    if (host) trustedProxyHosts.add(host);
  } catch {
    /* not a URL — ignore */
  }
}

function isTrustedProxyHost(url) {
  try {
    return trustedProxyHosts.has(new URL(url).host);
  } catch {
    return false;
  }
}

/** Reject anything that is not a public http(s) host. */
async function proxyTargetAllowed(target) {
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return { ok: false, why: 'invalid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, why: `protocol ${parsed.protocol} is not allowed` };
  }
  const host = parsed.hostname;
  if (isPrivateIp(host) || host === 'localhost' || host.endsWith('.local')) {
    return { ok: false, why: 'private addresses are not proxied' };
  }
  if (!isTrustedProxyHost(target)) {
    return { ok: false, why: 'host was not handed out by this server' };
  }
  // Double-check the resolved address, in case a public name points inward.
  const resolved = await new Promise((resolve) => {
    dns.lookup(host, { all: true }, (err, addrs) => resolve(err ? [] : addrs.map((a) => a.address)));
  });
  if (resolved.some((ip) => isPrivateIp(ip))) {
    return { ok: false, why: 'resolves to a private address' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// the gate itself

/**
 * Decide whether a request may proceed.
 * Returns { ok: true } or { ok: false, status, message }.
 *
 * No key is checked any more: the site is open, and who somebody is remains a
 * question for the account session in server.js. What is left is the shape a
 * public site needs — a request budget per address, and an Origin that names
 * this host for anything state-changing.
 */
function authorize(req, url) {
  const ip = clientIp(req);

  if (url.pathname.startsWith('/api/') && !allow(ip, { rpm: 300, burst: 90, bucket: 'api' })) {
    return { ok: false, status: 429, message: 'Too many requests — slow down', retryAfter: 30 };
  }
  if (url.pathname === '/proxy' && !allow(ip, { rpm: 6000, burst: 400, bucket: 'proxy' })) {
    return { ok: false, status: 429, message: 'Too many stream requests — slow down' };
  }

  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req)) {
    return { ok: false, status: 403, message: 'Request origin is not this server' };
  }
  return { ok: true };
}

module.exports = {
  localAddresses,
  clientIp,
  isLoopback,
  isPrivateIp,
  securityHeaders,
  allow,
  clearRateLimits,
  trustProxyHost,
  isTrustedProxyHost,
  proxyTargetAllowed,
  authorize,
};
