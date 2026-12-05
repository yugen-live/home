'use strict';
// fetchx — a small fetch helper tuned for scraping anime sites.
// Browser-like headers, timeouts, a tiny cookie jar, and helpers to decode
// HTML entities and detect Cloudflare-style JS challenges.

const dns = require('dns');
const hosts = require('./hosts');

// Some anime mirrors resolve to both A and AAAA records, and this machine (or
// the network it sits on) can't always reach the IPv6 one — which showed up as
// fast ETIMEDOUT failures on otherwise-fine hosts. Prefer IPv4 for every
// outbound request; IPv6 still gets used when there is no A record.
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  /* older Node — default order is fine */
}

const UA_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const DEFAULT_HEADERS = {
  'User-Agent': UA_CHROME,
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

class FetchError extends Error {
  constructor(message, { status = 0, url = '', cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'FetchError';
    this.status = status;
    this.url = url;
  }
}

// Thrown when a site answers with a "Just a moment…" Cloudflare challenge.
class ChallengeError extends FetchError {
  constructor(url) {
    super(`Blocked by an anti-bot challenge: ${url}`, { url });
    this.name = 'ChallengeError';
  }
}

class CookieJar {
  constructor() {
    this.cookies = new Map(); // host -> 'a=b; c=d'
  }
  _hostOf(url) {
    try {
      return new URL(url).host;
    } catch {
      return '';
    }
  }
  setFromResponse(url, res) {
    const host = this._hostOf(url);
    if (!host) return;
    let list = [];
    if (typeof res.headers.getSetCookie === 'function') {
      list = res.headers.getSetCookie();
    }
    for (const raw of list) {
      const pair = raw.split(';')[0];
      if (!pair || !pair.includes('=')) continue;
      const prev = this.cookies.get(host) || '';
      const merged = prev ? `${prev}; ${pair}` : pair;
      this.cookies.set(host, merged);
    }
  }
  headerFor(url) {
    const host = this._hostOf(url);
    if (!host) return undefined;
    const direct = this.cookies.get(host);
    // also share cookies across subdomains of the same registrable domain (best effort)
    let shared = null;
    for (const [h, c] of this.cookies) {
      if (h !== host && h.endsWith('.' + host)) shared = shared ? `${shared}; ${c}` : c;
    }
    if (direct && shared) return `${direct}; ${shared}`;
    return direct || shared || undefined;
  }
}

/** Network-level failures (DNS, connect, TLS, abort) — worth one more try. */
function isNetworkError(err) {
  return err instanceof FetchError && /^Network error fetching/.test(err.message);
}

/**
 * Retry a fetch-y async function on network errors only. HTTP responses (even
 * 4xx/5xx) are returned as-is — retrying those is the caller's business.
 */
async function withRetry(fn, { attempts = 3, delay = 350 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isNetworkError(err) || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, delay * (i + 1)));
    }
  }
  throw lastErr;
}

/**
 * GET/POST with browser headers, timeout and optional cookie jar.
 * Returns { status, headers, ok, url, text, json, arrayBuffer, buffer, setCookies }
 */
async function httpRequest(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeout = 15000,
    jar = null,
    referer = null,
    redirect = 'follow',
    maxBytes = 0, // 0 = unlimited
  } = opts;

  const h = { ...DEFAULT_HEADERS, ...headers };
  if (referer) h.Referer = referer;
  if (jar) {
    const cookie = jar.headerFor(url);
    if (cookie) h.Cookie = cookie;
  }
  if (body && !h['Content-Type']) h['Content-Type'] = 'application/json';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: h,
      body,
      redirect,
      signal: ctrl.signal,
    });
  } catch (err) {
    const code = err && err.cause && err.cause.code;
    // Remember *why* a host failed so later attempts can skip it fast and the
    // UI can explain a network filter instead of just saying "it broke".
    hosts.noteResult(url, err);
    const failure = new FetchError(`Network error fetching ${url}${code ? ` (${code})` : ''}`, {
      url,
      cause: err,
    });
    failure.hostReason = hosts.classify(err).reason;
    throw failure;
  } finally {
    clearTimeout(timer);
  }

  hosts.markGood(url);

  if (jar) jar.setFromResponse(url, res);

  const contentType = res.headers.get('content-type') || '';
  const text = async () => {
    const buf = await readBody(res, maxBytes);
    return buf.toString('utf8');
  };
  const json = async () => JSON.parse(await text());
  const buffer = async () => readBody(res, maxBytes);
  const arrayBuffer = async () => {
    const buf = await readBody(res, maxBytes);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  };

  const wrapped = {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    contentType,
    url: res.url || url,
    setCookies:
      typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [],
    text,
    json,
    buffer,
    arrayBuffer,
    raw: res,
  };
  return wrapped;
}

// Buffer-safe body reader with optional cap.
async function readBody(res, maxBytes = 0) {
  const reader = res.body ? res.body.getReader() : null;
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    total += value.length;
    if (maxBytes > 0 && total > maxBytes) {
      await reader.cancel();
      throw new FetchError(`Response exceeded ${maxBytes} bytes`, {
        status: res.status,
      });
    }
  }
  return Buffer.concat(chunks);
}

/** Check whether a page body is a Cloudflare / JS challenge. */
function isChallengeBody(text) {
  return (
    /just a moment/i.test(text) &&
    (text.includes('cf-chl') || text.includes('challenge-platform') || text.includes('cloudflare'))
  ) || (text.includes("window.location.replace") && text.includes("Loading..."));
}

/** Decode common HTML entities. */
function decodeEntities(s = '') {
  return s
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = {
  UA_CHROME,
  DEFAULT_HEADERS,
  FetchError,
  ChallengeError,
  CookieJar,
  httpRequest,
  withRetry,
  isNetworkError,
  isChallengeBody,
  decodeEntities,
};