'use strict';
// proxy.js — the bridge between the browser and the stream CDN.
//
// The browser never talks to upstream hosts directly. Every request goes to
// /proxy?url=<encoded>&ref=<referer> so we can attach browser headers
// (User-Agent, Referer) the CDNs expect. HLS playlists are rewritten so that
// variant/segment/key URLs also route through the proxy (relative URLs are
// resolved against the playlist's own URL first).

const { UA_CHROME } = require('./lib/fetchx');
const security = require('./security');

const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const PROXY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

function isPlaylistContentType(ct) {
  return /mpegurl|m3u8/i.test(ct || '');
}

/**
 * Point one playlist entry back at us.
 *
 * One thing has to ride along on every rewritten URL:
 *
 *   `ref` — the *original* referer (the site the player came from), not the
 *           parent playlist. These CDNs gate on the site referer: asking for a
 *           child with `Referer: …/master.m3u8` is answered 403, which is how a
 *           playlist that loads perfectly still never produces a frame.
 *
 * `base` is still used to resolve relative URLs; it just no longer becomes the
 * child's referer.
 */
function rewriteUri(uri, base, { key = '', referer = '' } = {}) {
  if (!uri) return uri;
  const absolute = new URL(uri, base).toString();
  // A child of a stream we are already serving is part of that stream, so it
  // joins the proxy allowlist (segments, keys, sub-playlists and so on).
  security.trustProxyHost(absolute);
  const parts = [`url=${encodeURIComponent(absolute)}`];
  const ref = referer || base;
  if (ref) parts.push(`ref=${encodeURIComponent(ref)}`);
  if (key) parts.push(`k=${encodeURIComponent(key)}`);
  return `/proxy?${parts.join('&')}`;
}

/** Rewrite every URI-bearing directive + bare URL lines inside a playlist. */
function rewritePlaylist(playlist, playlistUrl, { key = '', referer = '' } = {}) {
  const opts = { key, referer: referer || playlistUrl };
  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('#')) {
        if (trimmed.startsWith('#EXT-X-') && /URI="[^"]*"/.test(trimmed)) {
          return trimmed.replace(/URI="([^"]*)"/g, (_, uri) => `URI="${rewriteUri(uri, playlistUrl, opts)}"`);
        }
        return line;
      }
      if (!trimmed) return line;
      try {
        return rewriteUri(trimmed, playlistUrl, opts);
      } catch {
        return line;
      }
    })
    .join('\n');
}

/**
 * Handle a /proxy request. `target` must be an http(s) URL.
 * `referer` defaults to the target's origin page if not supplied.
 */
async function handleProxy(req, res, { target, referer = '' }) {
  let parsed;
  try {
    parsed = new URL(target);
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('bad scheme');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain', ...PROXY_HEADERS });
    res.end('Invalid proxy target');
    return;
  }

  // Not an open relay: only hosts this server handed to a player may be fetched,
  // and never an address on the local network.
  const policy = await security.proxyTargetAllowed(target);
  if (!policy.ok) {
    res.writeHead(403, { 'Content-Type': 'text/plain', ...PROXY_HEADERS });
    res.end(`Proxy refused: ${policy.why}`);
    return;
  }

  const headers = {
    'User-Agent': UA_CHROME,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
  };
  if (referer) headers.Referer = referer;
  else headers.Referer = parsed.origin + '/';
  const range = req.headers.range;
  if (range) headers.Range = range;

  let up;
  try {
    up = await fetch(target, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(60000),
    });
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', ...PROXY_HEADERS });
      res.end(`Upstream error: ${err.message}`);
    } else {
      res.destroy();
    }
    return;
  }

  if (up.status === 403 || up.status === 429 || up.status === 404) {
    res.writeHead(up.status, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', ...PROXY_HEADERS });
    res.end(`Upstream ${up.status}`);
    return;
  }

  const ct = up.headers.get('content-type') || '';
  const looksLikePlaylist = isPlaylistContentType(ct) || target.includes('.m3u8');

  if (looksLikePlaylist) {
    // Sniff: it must actually start with #EXTM3U to be a playlist.
    const reader = up.body ? up.body.getReader() : null;
    if (!reader) {
      res.writeHead(502);
      res.end('No upstream body');
      return;
    }
    const first = await reader.read();
    if (first.done) {
      res.writeHead(204);
      res.end();
      return;
    }
    const headBuf = Buffer.from(first.value);
    if (!headBuf.slice(0, 7).toString().includes('#EXT')) {
      // not a playlist after all — stream it
      streamBufferAndRest(res, up, headBuf, reader, range);
      return;
    }
    const chunks = [headBuf];
    let total = headBuf.length;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      total += value.length;
      if (total > MAX_PLAYLIST_BYTES) {
        res.writeHead(502);
        res.end('Playlist too large');
        reader.cancel().catch(() => {});
        return;
      }
    }
    const playlist = Buffer.concat(chunks).toString('utf8');
    // Children inherit exactly the Referer this request used — whatever it
    // took to get the playlist is what it takes to get its parts.
    const rewritten = rewritePlaylist(playlist, target, { referer: headers.Referer });
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(rewritten),
      ...PROXY_HEADERS,
    });
    res.end(rewritten);
    return;
  }

  // Media / generic passthrough
  const reader = up.body ? up.body.getReader() : null;
  if (!reader) {
    res.writeHead(502);
    res.end('No upstream body');
    return;
  }
  const first = await reader.read();
  if (first.done) {
    res.writeHead(up.status || 200, {
      'Content-Type': ct || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Length': '0',
      ...PROXY_HEADERS,
    });
    res.end();
    return;
  }
  const headBuf = Buffer.from(first.value);
  streamBufferAndRest(res, up, headBuf, reader, range);
}

function streamBufferAndRest(res, up, headBuf, reader, range) {
  const headers = {
    'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
    ...PROXY_HEADERS,
  };
  if (range && up.status === 206) {
    const cr = up.headers.get('content-range');
    if (cr) headers['Content-Range'] = cr;
    const cl = up.headers.get('content-length');
    if (cl) headers['Content-Length'] = cl;
  }
  const status = up.status === 206 ? 206 : 200;
  res.writeHead(status, headers);
  res.write(headBuf);
  res.flushHeaders && res.flushHeaders();

  let closed = false;
  res.on('close', () => {
    closed = true;
    reader.cancel().catch(() => {});
  });
  (async () => {
    try {
      for (;;) {
        if (closed) return;
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise((r) => res.once('drain', r));
        }
      }
      if (!closed) res.end();
    } catch {
      if (!closed) res.destroy();
    }
  })();
}

/**
 * Fetch one upstream resource through the SAME doorway playback uses — the
 * allowlist policy, the browser-identical headers, one bounded retry.
 *
 * The downloader used to reach upstream on its own behalf: its requests
 * carried the right headers but skipped the proxy's rules, so a host the
 * player could touch could still refuse the downloader (or vice versa), and
 * the two paths drifted one fix at a time. Routing captures through here
 * means a stream that plays is, by construction, a stream that saves.
 *
 * The browser-facing private-address guard is skipped on this path: the
 * downloader's targets come from the server's own resolver, not from a
 * request the user typed, so a source legitimately served from inside the
 * network (a fixture, a NAS-hosted mirror) still saves.
 */
async function proxyFetch(url, { referer = '', timeout = 30000, attempts = 2 } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('bad scheme');
  } catch {
    throw new Error('Invalid download target');
  }
  security.trustProxyHost(url);
  const policy = await security.proxyTargetAllowed(url);
  if (!policy.ok && !/private address/i.test(policy.why)) {
    throw new Error(`Download refused: ${policy.why}`);
  }

  const headers = {
    'User-Agent': UA_CHROME,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: referer || parsed.origin + '/',
  };

  let lastErr = null;
  for (let i = 0; i < Math.max(1, attempts); i++) {
    try {
      const up = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeout) });
      // One polite retry on a rate limit or a hiccup; never on a real refusal.
      if ((up.status === 429 || up.status >= 500) && i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 900 * (i + 1)));
        continue;
      }
      return up;
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 900 * (i + 1)));
    }
  }
  throw lastErr || new Error('Upstream unreachable');
}

module.exports = { handleProxy, rewritePlaylist, proxyFetch };