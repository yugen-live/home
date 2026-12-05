'use strict';
// hosts.js — remembers which stream hosts actually work from *this* network.
//
// Two very different failures look the same to a player: a CDN that is slow and
// a CDN that is unreachable. This module tells them apart, remembers the answer
// for a while, and lets the rest of the app skip hosts that cannot work instead
// of burning a timeout on every attempt.
//
// The interesting case is `intercepted`: some networks (ISP "safe browsing",
// school/office filters, security suites) answer for a hostname themselves — an
// HTTP block page on port 443, a DNS redirect, or a reset. When that happens the
// stream can never load, no matter which player we use, and the user deserves to
// be told that in plain language instead of seeing a black rectangle:
//
//   ERR_SSL_WRONG_VERSION_NUMBER / EPROTO   -> a middlebox answered, not the CDN
//   SEC_E_INVALID_TOKEN                     -> same thing, Windows TLS wording
//   getaddrinfo ENOTFOUND                   -> the resolver refuses the name
//   ECONNREFUSED / ECONNRESET / ENETUNREACH -> the route is blocked outright
//
// Everything here is best effort: a miss just means one wasted attempt.

const FAIL_TTL = 10 * 60 * 1000; // remember a bad host for ten minutes
const OK_TTL = 5 * 60 * 1000;

const state = new Map(); // host -> { status: 'ok'|'bad', reason, detail, ts }

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** Classify a fetch/TLS/DNS failure into something we can act on and explain. */
function classify(err) {
  const message = (err && err.message) || '';
  const code = (err && (err.code || (err.cause && err.cause.code))) || '';
  const all = `${code} ${message}`;

  if (/ERR_SSL_WRONG_VERSION_NUMBER|EPROTO|wrong version number|SEC_E_INVALID_TOKEN|SSL routines/i.test(all)) {
    return {
      reason: 'intercepted',
      detail: 'a filter on this network answers for it instead of the real server',
    };
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(all)) {
    return { reason: 'dns', detail: 'this network\'s DNS will not resolve it' };
  }
  if (/ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|EPIPE/i.test(all)) {
    return { reason: 'blocked', detail: 'the connection is refused or reset' };
  }
  if (/aborted|timeout|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|Headers Timeout/i.test(all)) {
    return { reason: 'timeout', detail: 'it did not answer in time' };
  }
  return { reason: 'error', detail: message || 'request failed' };
}

/** True when we have recently proven this host unusable. */
function isBad(url) {
  const host = hostOf(url);
  const entry = state.get(host);
  if (!entry || entry.status !== 'bad') return false;
  if (Date.now() - entry.ts > FAIL_TTL) {
    state.delete(host);
    return false;
  }
  return true;
}

function markBad(url, classification) {
  const host = hostOf(url);
  if (!host) return;
  state.set(host, {
    status: 'bad',
    reason: classification.reason,
    detail: classification.detail,
    ts: Date.now(),
  });
}

function markGood(url) {
  const host = hostOf(url);
  if (!host) return;
  state.set(host, { status: 'ok', reason: 'ok', detail: 'reachable', ts: Date.now() });
}

/** Record the outcome of a fetch: mark the host good, or bad with a reason. */
function noteResult(url, err) {
  if (err) {
    const c = classify(err);
    // timeouts are often just a slow CDN; still worth remembering briefly
    markBad(url, c);
    return c;
  }
  markGood(url);
  return { reason: 'ok', detail: 'reachable' };
}

/** Everything we currently consider unusable — for the UI/CLI to explain. */
function blockedHosts() {
  const now = Date.now();
  const out = [];
  for (const [host, entry] of state) {
    if (entry.status === 'bad' && now - entry.ts <= FAIL_TTL) {
      out.push({ host, reason: entry.reason, detail: entry.detail, ageSeconds: Math.round((now - entry.ts) / 1000) });
    }
  }
  return out.sort((a, b) => a.host.localeCompare(b.host));
}

/** True when at least one host was blocked by the *network*, not by the CDN. */
function networkLooksFiltered() {
  return blockedHosts().some((h) => h.reason === 'intercepted' || h.reason === 'dns' || h.reason === 'blocked');
}

function reset() {
  state.clear();
}

module.exports = {
  hostOf,
  classify,
  isBad,
  markBad,
  markGood,
  noteResult,
  blockedHosts,
  networkLooksFiltered,
  reset,
  FAIL_TTL,
};
