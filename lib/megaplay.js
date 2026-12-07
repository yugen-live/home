'use strict';
// lib/megaplay.js — the MegaPlay player host, unwrapped.
//
// MegaPlay is the player behind BOTH hianime's HD-1 / Vidstream embeds and the
// gogoanime network's stream pages, so one module serves every provider that
// lands on it. Its page ships no inline source blob: the player script calls
//
//     GET <origin>/stream/getSources?id=<fileId>&s=<cdn>
//     headers: X-Requested-With: XMLHttpRequest, Referer: <origin>/
//
// and receives
//
//     { tracks: [{file, label, kind, default}], intro, outro, enc }
//
// where `enc` is an AES-256-CBC blob (base64url) holding {"file": "<master.m3u8>"}.
// The key and IV ship in the player's own public script (lib/newclient.min.js,
// SegmentDecrypt), so we can ask for the same answer the page gets and read the
// real playlist. The CDN selection rides on the `s` query parameter:
//
//     (none)  -> the default CDN      (often ISP-blocked or TLS-broken)
//     tcdn    -> the "top" CDN        (reachable on most networks)
//     bcdn    -> the "backup" CDN
//
// The variants live on different hosts, and which of them works differs per
// network — so every variant is tried until one yields a playlist that is real
// video, verifiable from this machine, right now. Two decoys exist and both are
// filtered here:
//
//   * some CDNs answer with an "ad playlist" — a valid HLS file whose segments
//     are banner images on an ad CDN — which plays as nothing (or as ads);
//   * some CDNs sit behind hosts this machine's network intercepts, which shows
//     up as a TLS failure, a block page, or an outright timeout.
//
// A stream is only returned when the CDN answered and passed both checks, so
// callers can fall back to framing the player page when nothing verifies — the
// page itself, driven by its own scripts in the user's browser, still plays.

const crypto = require('crypto');
const { httpRequest } = require('./fetchx');
const hosts = require('./hosts');

// Player constants as published by MegaPlay's own client script. Zero-padded to
// the 32 bytes AES-256 expects; the IV is the full 16.
const MP_KEY = 'i?LMTAx0Q6,:}50U';
const MP_IV = "W0;27ToaUpl_P%'c";
const MP_VARIANTS = ['', 'tcdn', 'bcdn'];
const DEFAULT_ORIGIN = 'https://megaplay.buzz';

// ---------------------------------------------------------------------------
// The fallback CDN.
//
// MegaPlay's stream CDNs are the first thing a network filter breaks — their
// TLS handshakes answer with garbage ("ERR_SSL_WRONG_VERSION_NUMBER") on any
// connection the middlebox does not like, which is why a stream the site's own
// page plays fine dies inside our player. MegaPlay's own client survives the
// same filter with a published escape hatch:
//
//     GET <origin>/lib/check_domain.json
//     -> { "fallback": "<host>", "failed": [...], ... }
//
// and its player script rewrites every failing playlist URL to
//
//     https://<fallback><same path>?...&domain=<original host>
//
// The fallback host serves the same bytes and hands the original host to the
// CDN inside the query string, so the whole playlist tree (variant playlists,
// segments, keys — all relative URLs) rides on the fallback too. We do exactly
// what their player does: consult the health file, remember the fallback for a
// while, and when the direct answer from a CDN fails, retry once through it.

function isMegaplay(url) {
  try {
    return /megaplay\./i.test(new URL(url).host);
  } catch {
    return false;
  }
}

/** Referer the player host wants: its own origin root, nothing else. */
function originReferer(playerUrl) {
  try {
    return `${new URL(playerUrl).origin}/`;
  } catch {
    return `${DEFAULT_ORIGIN}/`;
  }
}

function decryptToken(token) {
  const key = Buffer.alloc(32);
  Buffer.from(MP_KEY, 'utf8').copy(key, 0);
  const b64 = String(token).replace(/-/g, '+').replace(/_/g, '/');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(MP_IV, 'utf8'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(b64 + '===='.slice(b64.length % 4), 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString('utf8'));
}

/** Ad/tracker CDNs hand out image "segments" instead of video. */
function looksLikeAdPlaylist(text) {
  const media = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (!media.length) return true;
  const adish = media.filter((u) => /ad-site|tplv-|\.image\?|\.png(\?|$)|ibeimg\.com/i.test(u));
  return adish.length === media.length;
}

/** The player's internal file id, from the stream URL's path segment. */
function fileIdFromUrl(playerUrl) {
  try {
    const m = new URL(playerUrl).pathname.match(/\/stream\/[^/]+\/(\d+)\//i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** The same id, from the page markup (data-id is the file, data-realid the series). */
function fileIdFromHtml(html) {
  const m = String(html || '').match(/data-id="(\d+)"/);
  return m ? m[1] : null;
}

/**
 * Every file id this player page could mean, best first.
 *
 * The URL's path segment is only sometimes the file id: HiAnime's embeds come
 * in as /stream/mal/<malId>/<episode>/<lang> — the *MAL series* id, not the
 * file id — while the page's own data-id is always the file the player will
 * actually ask about. So the page id leads and the URL id is the fallback (it
 * is still the right answer on the gogoanime-style /stream/s-2/<id> pages,
 * where both agree).
 */
function fileIdCandidates(playerUrl, playerHtml) {
  const ids = [fileIdFromHtml(playerHtml), fileIdFromUrl(playerUrl)].filter(Boolean);
  return [...new Set(ids)];
}

function fileIdFor(playerUrl, playerHtml) {
  return fileIdCandidates(playerUrl, playerHtml)[0] || null;
}

// --- fallback-CDN health --------------------------------------------------

const fallbackCache = new Map(); // origin -> { domain, ts }
const FALLBACK_TTL = 10 * 60 * 1000;

/**
 * The fallback CDN host MegaPlay's own client would use right now, or null.
 * One request per origin per ten minutes, shared by every provider that lands
 * on this player.
 */
async function fallbackDomain(origin = DEFAULT_ORIGIN) {
  const hit = fallbackCache.get(origin);
  if (hit && Date.now() - hit.ts < FALLBACK_TTL) return hit.domain;
  let domain = null;
  try {
    const res = await httpRequest(`${origin}/lib/check_domain.json`, {
      timeout: 8000,
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const json = JSON.parse(await res.text());
      if (json && typeof json.fallback === 'string' && /^[a-z0-9.-]+$/i.test(json.fallback)) {
        domain = json.fallback;
      }
    }
  } catch {
    /* no health file, no rewrite — the direct attempt is all we have */
  }
  fallbackCache.set(origin, { domain, ts: Date.now() });
  return domain;
}

/** A playlist URL rebuilt on the fallback host, with the original host riding along. */
function rewriteToFallback(url, fallbackHost) {
  try {
    const u = new URL(url);
    u.protocol = 'https:';
    u.host = fallbackHost;
    u.searchParams.set('domain', url.match(/^https?:\/\/([^/]+)/i)[1]);
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * One getSources call, verbatim what the player's own XHR does.
 * Returns the parsed JSON ({ tracks, intro, outro, enc }) or throws.
 */
async function getSources(fileId, { variant = '', referer = `${DEFAULT_ORIGIN}/`, base = DEFAULT_ORIGIN, timeout = 10000 } = {}) {
  const api = `${base}/stream/getSources?id=${encodeURIComponent(fileId)}${variant ? `&s=${encodeURIComponent(variant)}` : ''}`;
  const res = await httpRequest(api, {
    timeout,
    referer,
    headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: '*/*' },
  });
  if (!res.ok) throw new Error(`getSources HTTP ${res.status}`);
  const json = JSON.parse(await res.text());
  if (!json || !json.enc) throw new Error('getSources returned no enc token');
  return json;
}

/** Map the API's caption tracks onto the shape the players/proxy understand. */
function captionTracks(json) {
  return (json.tracks || [])
    .filter((t) => t && t.file && !/thumbnails/i.test(t.kind || ''))
    .map((t) => ({ url: t.file, label: t.label || 'English', lang: t.lang || 'en', default: Boolean(t.default) }));
}

/**
 * Fetch a master playlist and prove it is real, reachable video. `via` is the
 * URL the caller should hand out (which may be a rewrite of `url`).
 */
async function verifyMaster(url, referer) {
  const master = await httpRequest(url, { timeout: 10000, headers: { Referer: referer } });
  if (!master.ok) throw new Error(`master HTTP ${master.status}`);
  const text = await master.text();
  if (!/^#EXTM3U/.test(text.trim())) throw new Error('not a playlist');
  const variantLine = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
  if (variantLine) {
    const mediaUrl = new URL(variantLine.trim(), url).toString();
    const media = await httpRequest(mediaUrl, { timeout: 10000, headers: { Referer: referer } });
    if (!media.ok) throw new Error(`variant HTTP ${media.status}`);
    if (looksLikeAdPlaylist(await media.text())) throw new Error('ad playlist'); // decoy of banner images
  }
}

/**
 * Ask the player host for its real playlist and return the first CDN variant
 * whose playlist is genuine video *and* reachable from here. When a CDN is
 * TLS-broken from this machine, the answer is retried once through MegaPlay's
 * own fallback CDN (see check_domain above) — the same escape hatch its player
 * uses in the browser. Returns null when nothing verifies — the caller is
 * expected to frame the player page instead.
 */
async function direct(playerUrl, playerHtml = '', opts = {}) {
  const fileIds = fileIdCandidates(playerUrl, playerHtml);
  if (!fileIds.length) return null;
  const referer = originReferer(playerUrl);
  // The AJAX endpoint lives on the player page's own origin (the public player
  // scripts are loaded from there), which in practice is always megaplay.buzz.
  let base = DEFAULT_ORIGIN;
  try {
    base = new URL(playerUrl).origin;
  } catch { /* keep default */ }
  const variants = Array.isArray(opts.variants) && opts.variants.length ? opts.variants : MP_VARIANTS;
  // Fallback host resolved lazily — only after a direct attempt has failed, so
  // a healthy network never pays for the health check.
  let fallback = null;
  let fallbackTried = false;

  for (const fileId of fileIds) {
    for (const variant of variants) {
      let json;
      try {
        json = await getSources(fileId, { variant, referer, base });
      } catch {
        continue;
      }

      let url;
      try {
        url = String(decryptToken(json.enc).file || '').replace(/\\\//g, '/');
      } catch {
        continue;
      }
      if (!url || !/\.m3u8/i.test(url)) continue;

      // Verify it is real video and that the CDN answers us right now — first
      // straight, then through the fallback CDN when the straight answer dies.
      // A host the network already refused is not retried straight, but its
      // fallback rewrite is a DIFFERENT host, so it still gets its turn — that
      // is the whole point of the escape hatch.
      const attempts = [];
      if (!hosts.isBad(url)) attempts.push({ url, viaFallback: false });
      if (!fallbackTried) {
        fallback = await fallbackDomain(base);
        fallbackTried = true;
      }
      if (fallback) {
        const rewritten = rewriteToFallback(url, fallback);
        if (rewritten && !hosts.isBad(rewritten)) attempts.push({ url: rewritten, viaFallback: true });
      }
      if (!attempts.length) continue;
      for (const attempt of attempts) {
        try {
          await verifyMaster(attempt.url, referer);
          return {
            url: attempt.url,
            referer,
            tracks: captionTracks(json),
            intros: json.intro && json.intro.end ? json.intro : null,
            outro: json.outro && json.outro.start ? json.outro : null,
            variant,
            viaFallback: attempt.viaFallback,
          };
        } catch (err) {
          // Remember why this CDN failed so later calls skip it fast and the UI
          // can explain a network filter instead of just saying "it broke".
          hosts.noteResult(attempt.url, err);
        }
      }
    }
  }
  return null;
}

module.exports = {
  isMegaplay,
  originReferer,
  decryptToken,
  looksLikeAdPlaylist,
  fileIdFromUrl,
  fileIdFromHtml,
  fileIdCandidates,
  fileIdFor,
  getSources,
  captionTracks,
  fallbackDomain,
  rewriteToFallback,
  verifyMaster,
  direct,
  MP_VARIANTS,
};
