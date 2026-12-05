'use strict';
// server.js — the localhost (and LAN) HTTP server for the Yūgen web app.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const store = require('./store');
const providers = require('./providers');
const proxy = require('./proxy');
const security = require('./security');
const updater = require('./updater');
const offline = require('./offline');
const queue = require('./queue');
const { createDownloadsApi } = require('./downloads-api');
const party = require('./party');
const picks = require('./picks');
const stats = require('./stats');
const calendar = require('./calendar');
const filler = require('./filler');
const availability = require('./availability');
const privacy = require('./lib/privacy');
const firebase = require('./firebase');
const { FetchError } = require('./lib/fetchx');

// The no-source list lives beside data.json, so a mounted data volume carries
// it and a restart does not resurrect titles the sources already refused.
availability.configure(path.join(store.SHARED_DIR, 'availability.json'));

// How long the exact-timing lookup may hold up a play request before we give up
// and answer with the learned/estimated window instead. Skipping the opening is
// a nicety; starting the episode is not, so the play route barely waits — the
// player then asks once more (see the client's refresh) and gets the answer
// from the same in-flight request, which is why the budget differs per caller.
// Interface names that are NOT the Wi-Fi/Ethernet a phone shares: virtual
// switches and container networks. They are real, dialable addresses for the
// machine itself and useless to a phone, so they are kept (a virtual-only
// machine should still be able to pair) but ranked last and labelled for what
// they are, rather than being handed out as "your network".
const VIRTUAL_IFACE = /ve?thernet|hyper-?v|virtualbox|vmware|vmnet|docker|wsl|default switch|loopback|tap-|br-[0-9a-f]|veth|hamachi|radmin/i;
const VPN_IFACE = /tailscale|wireguard|zerotier|utun|tun\d|wg\d|tailnet|openvpn|nordlynx|proton/i;

/**
 * Addresses this machine answers on, as a phone on the same Wi-Fi would write
 * them. localhost is deliberately NOT included: a link handed to a phone that
 * says localhost points the phone at itself.
 *
 * Order is part of the answer, because the first entry is the one the QR code
 * and the pairing link advertise: the Wi-Fi/Ethernet a phone actually shares
 * comes first, then a private VPN (works when the phone is on it too), then
 * virtual adapters — which a phone on the same Wi-Fi can never reach.
 */
function networkUrls(port) {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addresses] of Object.entries(ifaces)) {
    for (const iface of addresses || []) {
      if (!iface.internal && (iface.family === 'IPv4' || iface.family === 4)) {
        const address = String(iface.address || '').trim();
        if (!address) continue;
        // 169.254.x.x is what a machine hands itself when DHCP never answered.
        // The machine can dial it; no phone ever can. It used to be a valid
        // candidate for the pairing link, so a shelf whose Wi-Fi was still
        // negotiating advertised an address that could not possibly open —
        // which reads as a broken link rather than as a network still waking
        // up. A missing candidate is the honest answer here.
        if (/^169\.254\./.test(address)) continue;
        const isVpn = VPN_IFACE.test(name) || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address);
        const virtual = !isVpn && VIRTUAL_IFACE.test(name);
        const kind = isVpn ? 'private-network' : 'lan';
        const host = address.includes(':') ? `[${address}]` : address;
        out.push({ url: `http://${host}:${port}`, kind, interface: name, virtual, rank: isVpn ? 1 : virtual ? 2 : 0 });
      }
    }
  }
  // Stable sort, so interfaces of equal standing keep the machine's own order.
  out.sort((a, b) => a.rank - b.rank);
  // If Tailscale's MagicDNS is enabled, its HTTPS identity-aware URL is more
  // reliable than a changing 100.x address. The administrator supplies the
  // exact host; no DNS names or forwarded headers are trusted implicitly.
  const magicDns = String(process.env.YUGEN_TAILSCALE_URL || '').trim().replace(/\/+$/, '');
  if (/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(magicDns)) {
    out.unshift({ url: magicDns, kind: 'private-network', interface: 'Tailscale HTTPS' });
  }
  return out;
}

function lanUrls(port) {
  return networkUrls(port).map((entry) => entry.url);
}

/**
 * Which account is this request acting as?
 *
 * A session token belongs to a person and survives on more than one device. No
 * session means the fallback shelf (the owner, or `local` before setup), which
 * is what the console and the cache warm-up use.
 */
/**
 * The session token a request presents: a header from the app, or `?s=` for the
 * few places that cannot set one (an <img> for an avatar). Accepts either a
 * parsed URL or the already-flattened query object, because both callers exist.
 */
function sessionTokenFrom(req, urlOrQuery) {
  const header = req.headers['x-yugen-session'];
  if (header) return String(header);
  if (!urlOrQuery) return '';
  if (typeof urlOrQuery.searchParams?.get === 'function') {
    return String(urlOrQuery.searchParams.get('s') || '');
  }
  return String(urlOrQuery.s || '');
}

/** The signed-in account for this request, or null. */
function currentAccount(req, url) {
  return store.sessionAccount(sessionTokenFrom(req, url));
}

function accountIdFrom(req, url) {
  const account = currentAccount(req, url);
  return account ? account.id : null;
}

/** A short, human label so "signed-in devices" can be told apart later. */
function deviceLabel(req) {
  return String(req.headers['user-agent'] || '').slice(0, 60);
}

/**
 * Issue a new session for this browser and retire the credential it presented.
 * Sessions on other devices remain valid; signing in on one device should only
 * replace that device's current session.
 */
function createAccountSession(req, url, accountId) {
  const previous = sessionTokenFrom(req, url);
  const session = store.createSession(accountId, deviceLabel(req));
  if (previous && previous !== session) store.destroySession(previous);
  return session;
}



// ---- avatars ---------------------------------------------------------------
//
// An avatar is a file, not a field in data.json: that file is rewritten whole on
// every save, and a few 200 KB images would ride along on every progress report.

// Pictures live with the shared shelf, not inside this app, because both apps
// show the same faces. A stick with no shared shelf falls back to a folder
// under this app, which is what it had before any of this.
const AVATAR_DIR = store.SHARED_DIR ? path.join(store.SHARED_DIR, 'avatars') : path.join(__dirname, 'avatars');
const AVATAR_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const AVATAR_MAX_BYTES = 300 * 1024;

function saveAvatar(accountId, dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || '').trim());
  if (!m) return { error: 'Send a PNG, JPEG or WebP image' };
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length) return { error: 'That image is empty' };
  if (buf.length > AVATAR_MAX_BYTES) return { error: 'That image is larger than 300 KB' };
  const ext = AVATAR_TYPES[m[1]];
  const id = String(accountId).replace(/[^a-f0-9]/gi, '');
  if (!id) return { error: 'No account' };
  try {
    fs.mkdirSync(AVATAR_DIR, { recursive: true });
    // One file per account, so replacing an avatar cannot leave the old one
    // (and its bytes) behind.
    for (const other of Object.values(AVATAR_TYPES)) {
      const stale = path.join(AVATAR_DIR, `${id}.${other}`);
      if (other !== ext && fs.existsSync(stale)) fs.unlinkSync(stale);
    }
    fs.writeFileSync(path.join(AVATAR_DIR, `${id}.${ext}`), buf);
  } catch (err) {
    // The stick may be gone; the profile still changes, the picture just waits.
    return { error: `Could not save the picture (${err.code || 'write failed'})` };
  }
  return { pfp: `/api/account/avatar/${id}?v=${Date.now().toString(36)}`, ext };
}

function findAvatarFile(accountId) {
  const id = String(accountId).replace(/[^a-f0-9]/gi, '');
  if (!id) return null;
  for (const [mime, ext] of Object.entries(AVATAR_TYPES)) {
    const file = path.join(AVATAR_DIR, `${id}.${ext}`);
    try {
      if (fs.existsSync(file)) return { file, mime };
    } catch { /* unreadable directory: treat as no avatar */ }
  }
  return null;
}

/**
 * Resolve one episode through the provider stack.
 *
 * Shared by watching and downloading on purpose: a download must resolve the
 * episode the way playing it does — same source order, same sub/dub choice,
 * same fallbacks — or a download could quietly be a different stream than the
 * one the viewer just watched.
 *
 * opts.fallback: when the preferred (pinned) source cannot serve THIS episode
 * — it lost the file to a takedown, is in maintenance, or is filtered — walk
 * the rest of the chain rather than erroring. Watching opts in; downloads pin
 * harder (an offline copy must be from a source that actually verified the
 * stream), so only the caller decides.
 *
 * The last-resort backup is the stick itself: an episode saved by the download
 * feature plays from disk when every online source has lost it. A fallback
 * answer from there is marked `offlineBackup` so the player can say so.
 */
async function resolvePlay(malId, ep, lang, { skip = [], fallback = true, adult = false } = {}) {
  try {
    const result = await providers.play(malId, ep, lang, { ...providerPreference(), skip, fallback, adult });
    // Anything we hand the player may pass through the stream proxy; nothing else.
    security.trustProxyHost(result.stream.url);
    if (result.stream.referer) security.trustProxyHost(result.stream.referer);
    for (const track of result.stream.tracks || []) security.trustProxyHost(track.url);
    availability.clear([malId, result.info && result.info.malId, result.info && result.info.id]);
    return result;
  } catch (err) {
    // Only a WATCH request may fall back to the stick — the downloader has its
    // own honest failure story. `skip` is honoured here too: a "try the next
    // source" click that has exhausted the online chain can still reach a
    // saved episode, but an explicit skip of the offline path means it.
    if (!fallback) {
      if (availability.isPermanentError(err)) availability.mark(malId, err.message);
      throw err;
    }
    const saved = store.getOffline(malId, ep);
    if (!saved || !offline.hasFiles(saved)) {
      if (availability.isPermanentError(err)) availability.mark(malId, err.message);
      throw err;
    }
    const result = await playFromOffline(malId, ep, lang, { skippedOffline: skip.includes('offline') });
    if (!result) {
      if (availability.isPermanentError(err)) availability.mark(malId, err.message);
      throw err;
    }
    return result;
  }
}

/**
 * Build the same payload shape the offline branch of /api/play returns, without
 * the shelf-side bookkeeping the route does for a first-class offline play.
 * Returns null when the saved episode is gone or the caller skipped it.
 */
async function playFromOffline(malId, ep, lang, { skippedOffline = false } = {}) {
  if (skippedOffline) return null;
  const saved = store.getOffline(malId, ep);
  if (!saved || !offline.hasFiles(saved)) return null;
  if (saved.lang && saved.lang !== lang && lang !== 'sub') return null; // wrong track, not a backup
  const meta = store.getOfflineTitle(malId) || {};
  const info = meta.info || {};
  const episodes = meta.episodes || [{ number: ep, id: `offline:${malId}:${ep}` }];
  const episode = episodes.find((e) => Number(e.number) === Number(ep)) || episodes[0];
  return {
    info,
    mapping: { provider: 'offline', providerLabel: 'Saved on this device', title: (meta.titles && meta.titles.primary) || saved.title || '', episodes, languages: meta.languages || { sub: true, dub: false } },
    episode,
    languages: meta.languages || { sub: true, dub: false },
    lang: saved.lang || lang,
    requestedLang: lang,
    langFallback: Boolean(saved.lang && saved.lang !== lang),
    stream: {
      url: `/offline/${encodeURIComponent(malId)}/${ep}/${saved.stream}`,
      local: true,
      referer: '',
      tracks: [],
    },
    providerName: 'offline',
    providerLabel: 'Saved on this device',
    viaFallback: true,
    offlineBackup: true,
  };
}

/**
 * Resolve one episode for DOWNLOADING (as opposed to watching).
 *
 * Shared by the Download button and the binge queue, so the two cannot drift:
 * the queue's episode has to land as the byte-identical folder the button would
 * have produced, or "already saved on this device" would disagree with what is
 * actually on the disk.
 *
 * The side effects are the point. `setEpisodeTotal` teaches the shelf how many
 * episodes the show has (so "up next" needs no provider call), and
 * `offlineMeta` is what lets a downloaded episode open with its real title, its
 * episode list and its names with the network unplugged.
 */
async function resolveForDownload(malId, ep, lang) {
  // Downloads pin harder: no chain fallback and no offline backup, because a
  // download must come from a source that actually verified the stream —
  // capturing the player page of a mirror would save nothing at all.
  const r = await resolvePlay(malId, ep, lang, { fallback: false });
  store.setEpisodeTotal(malId, (r.mapping.episodes || []).length);
  r.offlineMeta = {
    malId: String(malId),
    titles: {
      primary: providers.displayTitle(r.info, preferEnglishTitles()),
      alt: providers.altTitle(r.info, preferEnglishTitles()),
    },
    info: r.info,
    episodes: (r.mapping.episodes || []).map((e) => ({ number: e.number, id: e.id, lang: e.lang })),
    episodeTitles: r.info.episodeTitles || {},
    languages: r.languages,
    ts: Date.now(),
  };
  return r;
}

// The download domain's HTTP surface lives in downloads-api.js. It gets the
// resolver above (so a queued episode lands as the same folder a hand download
// would) and the server's own body/response helpers.
const downloads = createDownloadsApi({ resolveForDownload, readBody, sendJson, sendError });

const WEB_DIR = path.join(__dirname, 'web');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  // Downloaded media (offline.js).
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.m4s': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.aac': 'audio/aac',
  '.vtt': 'text/vtt; charset=utf-8',
  '.key': 'application/octet-stream',
  '.bin': 'application/octet-stream',
};

// Types worth compressing on the wire. Everything the app ships is text, so
// this is the difference between 500 KB and 150 KB on a cold load.
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt', '.ico']);

// index.html carries one placeholder per bundle; each is stamped with that
// file's own hash, so editing app.js never invalidates the stylesheet.
const ASSET_PLACEHOLDERS = {
  __V_CSS__: 'style.css',
  __V_JS__: 'app.js',
  // The three feature faces app.js delegates to; each gets its own hash so
  // editing one never invalidates the others' cached copies.
  __V_INSIGHTS__: 'insights.js',
  __V_DOWNLOADS__: 'downloads.js',
  __V_SUBS__: 'subtitles.js',
  __V_HLS__: 'hls.min.js',
  __V_ANIME__: 'anime-theme.css',
  __V_MOBILE__: 'mobile.css',
  __V_WELCOME__: 'welcome.css',
  __V_ICO__: 'favicon.ico',
  __V_FONT_QUICKSAND__: 'fonts/quicksand-latin.woff2',
  __V_FONT_QUICKSAND_X__: 'fonts/quicksand-latin-ext.woff2',
  __V_FONT_GSANS__: 'fonts/google-sans-latin.woff2',
  __V_FONT_GSANS_X__: 'fonts/google-sans-latin-ext.woff2',
  // Outfit and Sora used to be listed here as vendored fallbacks. A file that
  // is always present cannot fail to load, so the browser never fetched them
  // and they only added ~94 KB to the stick; the system faces are the fallback
  // now, and these two are gone from style.css as well.
};

/**
 * sha1 of one file's bytes, memoised against its size and mtime.
 *
 * The hash ends up in the URL of an `immutable` response, so it has to change
 * the moment the bytes do — a hash computed once at boot would leave every
 * browser holding a stale copy for a year.
 */  const assetHashes = new Map();
function assetHash(name) {
  const file = path.join(WEB_DIR, name);
  let stamp;
  try {
    const st = fs.statSync(file);
    stamp = `${st.size}:${st.mtimeMs}`;
  } catch {
    return '0';
  }
  const hit = assetHashes.get(name);
  if (hit && hit.stamp === stamp) return hit.hash;
  let hash = '0';
  try {
    hash = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
  } catch {
    hash = '0';
  }
  assetHashes.set(name, { stamp, hash });
  return hash;
}

// path -> { etag, raw, gz } — compressed once, reused for the life of the server.
const assetCache = new Map();

function compressedVariant(filePath, body) {
  const etag = `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
  const ext = path.extname(filePath);
  let gz = null;
  if (COMPRESSIBLE.has(ext) && body.length > 1024) {
    try {
      gz = zlib.gzipSync(body, { level: 6 });
      if (gz.length >= body.length) gz = null; // incompressible: send it raw
    } catch {
      gz = null;
    }
  }
  return { etag, raw: body, gz };
}

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  // API payloads are mostly repeated JSON keys and list rows — gzip cuts the
  // home payload ~5x, which matters on phones over Wi-Fi. Only bother for
  // responses big enough to be worth the compression cost.
  const accept = String((res.req && res.req.headers && res.req.headers['accept-encoding']) || '');
  let payload = body;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (/gzip/i.test(accept) && Buffer.byteLength(body) > 1024) {
    try {
      const gz = zlib.gzipSync(body, { level: 6 });
      if (gz.length < body.length) {
        payload = gz;
        headers['Content-Encoding'] = 'gzip';
        headers.Vary = 'Accept-Encoding';
      }
    } catch {
      // fall through to the plain body
    }
  }
  Object.assign(headers, extraHeaders || {});
  headers['Content-Length'] = Buffer.byteLength(payload);
  res.writeHead(status, security.securityHeaders(headers));
  res.end(payload);
}

function sendError(res, status, message, extra) {
  sendJson(res, status, { error: message, ...(extra || {}) });
}

/**
 * Failure details a client can act on (which sources were tried, what is blocked).
 *
 * Everything here reaches the browser, so the attempt log is written through
 * the privacy scrubber: the client only needs to know that N things were tried
 * and why they failed, never which upstreams they were.
 */
function failureDetail(err) {
  const extra = {};
  if (Array.isArray(err.errors)) extra.attempts = privacy.scrubList(err.errors);
  // Provider names the client can skip on its next attempt ("try the next
  // source" walks this list instead of guessing the order).
  if (Array.isArray(err.errors)) {
    extra.triedProviders = err.errors
      .map((line) => String(line).split(':')[0].trim())
      .filter((name) => name && providers.STREAM_PROVIDERS.some((p) => p.name === name));
  }
  // Hostnames are dropped and only the reason survives: the player needs to
  // tell a filtered network apart from a dead stream, and nothing more.
  if (Array.isArray(err.blockedHosts) && err.blockedHosts.length) {
    extra.blockedHosts = err.blockedHosts.map((h) => ({ reason: h.reason }));
  }
  if (err.filtered) extra.filtered = true;
  if (err.externalUrl) extra.externalUrl = err.externalUrl;
  return extra;
}

async function readBody(req, limit = 1 << 20) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    total += chunk.length;
    if (total > limit) throw new Error('body too large');
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

/**
 * Send one file from web/ with the caching and encoding a browser expects.
 *
 * Two things make repeat visits nearly free here: an ETag so an unchanged file
 * is answered with a bodyless 304, and — for the versioned entry points — an
 * immutable URL so the browser does not even ask. gzip is applied for text
 * types and cached, because the biggest asset here is 414 KB of JavaScript.
 */
function sendAsset(req, res, filePath, buf) {
  const ext = path.extname(filePath);
  const isHtml = ext === '.html';

  let cached;
  if (isHtml) {
    // Stamped per request: the shell is tiny, and its content depends on the
    // hashes of files that may have changed since it was last assembled.
    let html = buf.toString('utf8');
    for (const [token, name] of Object.entries(ASSET_PLACEHOLDERS)) {
      html = html.split(token).join(assetHash(name));
    }
    cached = compressedVariant(filePath, Buffer.from(html));
  } else {
    // CSS also carries the font hashes. Stamp them before caching, or the
    // browser requests the literal placeholder and downloads each font twice.
    let body = buf;
    let bodyTag = '';
    if (ext === '.css') {
      let css = buf.toString('utf8');
      for (const [token, name] of Object.entries(ASSET_PLACEHOLDERS)) {
        css = css.split(token).join(assetHash(name));
      }
      body = Buffer.from(css);
      bodyTag = crypto.createHash('sha1').update(body).digest('hex');
    }
    // Memoised against size + mtime, so an edited file is recompressed and gets
    // a new ETag instead of serving the previous build's bytes. CSS also keys
    // on its stamped body, so a font change invalidates it too.
    let stamp = String(buf.length);
    try {
      const st = fs.statSync(filePath);
      stamp = `${st.size}:${st.mtimeMs}`;
    } catch { /* keep the length as the stamp */ }
    const key = `${filePath}:${stamp}:${bodyTag}`;
    cached = assetCache.get(key);
    if (!cached) {
      cached = compressedVariant(filePath, body);
      assetCache.set(key, cached);
    }
  }

  // Only a request that carries a ?v= tag is content-addressed, and only those
  // may be cached forever. Anything else revalidates against the ETag, so an
  // updated file is always picked up.
  const versioned = /[?&]v=/.test(String(req.url || ''));

  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    ETag: cached.etag,
    Vary: 'Accept-Encoding',
    // index.html must always be revalidated so a new build is picked up.
    'Cache-Control':
      !isHtml && versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
  };

  if (req.headers['if-none-match'] === cached.etag) {
    res.writeHead(304, security.securityHeaders(headers));
    res.end();
    return;
  }

  const wantsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  if (wantsGzip && cached.gz) {
    res.writeHead(200, security.securityHeaders({
      ...headers,
      'Content-Encoding': 'gzip',
      'Content-Length': cached.gz.length,
    }));
    res.end(req.method === 'HEAD' ? undefined : cached.gz);
    return;
  }

  res.writeHead(200, security.securityHeaders({ ...headers, 'Content-Length': cached.raw.length }));
  res.end(req.method === 'HEAD' ? undefined : cached.raw);
}

function serveStatic(req, res, pathname) {
  let rel = pathname.replace(/^\/+/, '');
  if (!rel) rel = 'index.html';
  const filePath = path.normalize(path.join(WEB_DIR, rel));
  if (!filePath.startsWith(WEB_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      // SPA fallback: unknown paths serve index.html (hash router anyway)
      fs.readFile(path.join(WEB_DIR, 'index.html'), (err2, html) => {
        if (err2) {
          res.writeHead(404, security.securityHeaders({ 'Content-Type': 'text/plain' }));
          res.end('Not found');
        } else {
          sendAsset(req, res, path.join(WEB_DIR, 'index.html'), html);
        }
      });
      return;
    }
    sendAsset(req, res, filePath, buf);
  });
}

/**
 * Serve a downloaded episode's files from disk.
 *
 * Range support is not optional here. A playlist's segments are fetched whole,
 * but a progressive download is a single .mp4 that the browser seeks inside —
 * without byte ranges, scrubbing a saved episode would restart it from zero.
 */
async function serveOffline(req, res, pathname) {
  const m = pathname.match(/^\/offline\/([^/]+)\/(\d+)\/(.+)$/);
  if (!m) {
    res.writeHead(404, security.securityHeaders({ 'Content-Type': 'text/plain' }));
    res.end('Not found');
    return;
  }
  const [, malId, ep, name] = m;
  const file = offline.fileFor(malId, ep, name);
  if (!file) {
    res.writeHead(404, security.securityHeaders({ 'Content-Type': 'text/plain' }));
    res.end('Not downloaded');
    return;
  }
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    res.writeHead(404, security.securityHeaders({ 'Content-Type': 'text/plain' }));
    res.end('Not found');
    return;
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = security.securityHeaders({
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  });
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  if (range) {
    start = range[1] ? parseInt(range[1], 10) : 0;
    end = range[2] ? Math.min(parseInt(range[2], 10), stat.size - 1) : stat.size - 1;
    if (!Number.isFinite(start) || start > end || start >= stat.size) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    status = 206;
  }
  headers['Content-Length'] = end - start + 1;
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

function createServer({ port, host = '0.0.0.0', onLog = () => {} } = {}) {
  // Update watcher: app manifest + upstream ani-cli release check. Purely
  // informational — nothing is ever downloaded or replaced automatically.
  updater.startUpdater({ onLog });
  // The binge queue resolves its episodes through the same function the
  // Download button uses, so a queued episode is byte-identical to a hand
  // download. configure() also starts the worker; it is safe to call again if
  // this server is created twice in one process (tests do).
  queue.configure({ resolve: (malId, ep, lang) => resolveForDownload(malId, ep, lang) });
  const server = http.createServer(async (req, res) => {
    const start = Date.now();
    const parsed = new URL(req.url, 'http://localhost');
    const p = parsed.pathname || '/';
    const q = Object.fromEntries(parsed.searchParams.entries());

    const done = (status) =>
      onLog({
        method: req.method,
        path: p,
        status,
        ms: Date.now() - start,
        ip: (req.socket.remoteAddress || '').replace(/^::ffff:/, ''),
      });

    try {
      // Downloaded media is behind the same key as everything else: it is the
      // viewer's library, and this server can be reached from the whole LAN.
      const guarded = p === '/proxy' || p.startsWith('/api/') || p.startsWith('/offline/');
      if (guarded) {
        const verdict = security.authorize(req, parsed);
        if (!verdict.ok) {
          onLog({ method: req.method, path: p, status: verdict.status, ms: Date.now() - start, note: verdict.message });
          // A 429 that does not say how long is a dead end for the pairing
          // screen, which is the one caller that cannot work around it.
          const headers = verdict.retryAfter ? { 'Retry-After': String(verdict.retryAfter) } : {};
          sendJson(res, verdict.status, { error: verdict.message, code: verdict.status, retryAfter: verdict.retryAfter }, headers);
          return;
        }
      }

      if (p === '/proxy') {
        const target = typeof q.url === 'string' ? q.url : '';
        const referer = typeof q.ref === 'string' ? q.ref : '';
        await proxy.handleProxy(req, res, { target, referer });
        done(res.statusCode);
        return;
      }

      if (p.startsWith('/offline/')) {
        await serveOffline(req, res, p);
        done(res.statusCode);
        return;
      }

      if (p.startsWith('/api/')) {
        // Every store call this request makes now reads and writes the signed-in
        // account's shelf, including across awaits (see store.withAccount).
        await store.withAccount(accountIdFrom(req, parsed), () => handleApi(req, res, p, q));
        done(res.statusCode);
        return;
      }

      serveStatic(req, res, p);
      done(200);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = err instanceof FetchError ? err.status || 502 : 500;
      // Never hand a browser our stack traces or filesystem paths: known
      // failures keep their message, everything else is a plain 500.
      const message = err instanceof FetchError ? privacy.scrub(err.message) : 'Internal error';
      if (!(err instanceof FetchError)) console.error('[yugen]', err && (err.stack || err.message));
      sendError(res, status >= 500 ? 502 : status, message, failureDetail(err));
      done(status);
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve({ server, port: server.address().port });
    });
  });
}

// ---------------------------------------------------------------------------
// API routes

// Routes that must answer even when the caller's session has expired: they are
// how a client discovers the situation or fixes it. Everything else refuses.
const SESSION_OPEN_PATHS = new Set([
  '/api/health',
  '/api/update-status',
  '/api/account/session',
  '/api/account/setup',
  '/api/account/signin',
  '/api/auth/config',
  '/api/auth/firebase',
  '/api/account/signout',
  '/api/account/guest',
  '/api/account/guest/enter',
  '/api/account/guest/leave',
  '/api/status',
  '/api/security',
]);

async function handleApi(req, res, p, q) {
  if (p === '/api/health') return sendJson(res, 200, { ok: true, app: 'yugen' });
  // ---- updates: app version manifest + upstream ani-cli release channel
  if (p === '/api/update-status') return sendJson(res, 200, updater.updateStatus());

  // ---- accounts -----------------------------------------------------------
  //
  // One gate, and it answers one question: who is using this browser? An
  // account owns the watch history, My list, songs and settings, so two people
  // sharing a screen do not overwrite each other's place.
  const viewer = currentAccount(req, q);

  // A session that was presented but no longer resolves is NOT the same as no
  // session at all. Falling back to the device shelf here would quietly hand one
  // person's history to a browser that had just been signed out (or whose
  // account was removed), so it is refused and the client shows the sign-in
  // screen.
  if (!viewer && sessionTokenFrom(req, q) && !SESSION_OPEN_PATHS.has(p)) {
    return sendError(res, 401, 'Your session has ended — sign in again');
  }

  if (p === '/api/account/session') {
    return sendJson(res, 200, {
      needsSetup: !store.hasAccounts(),
      signedIn: Boolean(viewer),
      account: store.publicAccount(viewer),
      // The sign-in screen offers the accounts that exist. Nothing secret is in
      // this list (id, name, avatar) — a password is still required to use one.
      accounts: store.listAccounts(),
      // Guests live only while this process does — but while it does, they sit
      // on the wall as first-class faces, so the picker offers them regardless
      // of who is asking.
      guests: store.listGuestAccounts(),
      // The profiles inside the signed-in account, so the chip menu can offer
      // them without a second request on every page load.
      profiles: viewer ? store.listProfiles(viewer) : [],
      firebase: firebase.publicConfig(),
    });
  }

  // ---- sign-in providers ---------------------------------------------------
  //
  // What a browser needs to open Firebase's own sign-in UI. These values are
  // public by design (they ship to every web client); the server keeps only
  // enough to verify the tokens that come back.
  if (p === '/api/auth/config') {
    return sendJson(res, 200, { firebase: firebase.publicConfig() });
  }

  // A signed-in Firebase user, verified here, becomes a Yūgen session.
  //
  // The token is checked on this server (signature, project, expiry), never
  // trusted because a browser sent it. First use creates the local account and
  // adopts the pre-account shelf; later use returns the same shelf and its
  // profiles, resuming the one this household used last — which is what makes
  // signing in on a phone land where the TV left off.
  if (p === '/api/auth/firebase' && req.method === 'POST') {
    if (!security.allow(security.clientIp(req), { rpm: 20, burst: 10, bucket: 'firebase' })) {
      return sendError(res, 429, 'Too many sign-in attempts — wait a minute');
    }
    const body = await readBody(req);
    let claims;
    try {
      claims = await firebase.verifyIdToken(body.idToken);
    } catch (err) {
      return sendError(res, err.status || 401, err.message);
    }
    const linked = store.linkFirebaseUser(claims);
    const owner = store.householdOwner(linked.account);
    const target = store.resumeProfile(owner);
    const session = createAccountSession(req, q, target.id);
    store.withAccount(target.id, () => store.setSettings({ lastAccountId: target.id }));
    store.setLastProfile(owner.id, target.id);
    return sendJson(res, 200, {
      session,
      account: store.publicAccount(target),
      profiles: store.listProfiles(owner),
      created: linked.created,
    });
  }

  // ---- profiles (sub-accounts) ---------------------------------------------
  //
  // A profile is a shelf inside one account: no password of its own and no way
  // in except switching to it from a signed-in session. That is what makes them
  // safe to add — one login sharing several histories, not a second login.
  if (p === '/api/account/profiles' && req.method === 'GET') {
    if (!viewer) return sendError(res, 401, 'Sign in first');
    const owner = store.householdOwner(viewer);
    return sendJson(res, 200, {
      profiles: store.listProfiles(viewer),
      me: viewer.id,
      canAdd: Boolean(owner && !viewer.guest),
      max: store.MAX_PROFILES,
    });
  }

  if (p === '/api/account/profiles' && req.method === 'POST') {
    if (!viewer) return sendError(res, 401, 'Sign in first');
    if (viewer.guest) return sendError(res, 403, 'A guest profile cannot hold profiles');
    if (!security.allow(security.clientIp(req), { rpm: 12, burst: 6, bucket: 'profile-add' })) {
      return sendError(res, 429, 'Too many profiles added — wait a minute');
    }
    const body = await readBody(req);
    let profile;
    try {
      profile = store.addProfile(viewer, { username: body.username, pfp: body.pfp });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
    return sendJson(res, 200, { profile, profiles: store.listProfiles(viewer) });
  }

  // Switch into another profile of the same account. No password: the caller
  // already holds a session for the household, and the server checks the
  // household before minting anything.
  if (p === '/api/account/profiles/switch' && req.method === 'POST') {
    if (!viewer) return sendError(res, 401, 'Sign in first');
    const body = await readBody(req);
    const id = String(body.id || '');
    if (!store.inHousehold(viewer, id)) return sendError(res, 403, 'That profile is not part of this account');
    const owner = store.householdOwner(viewer);
    const session = createAccountSession(req, q, id);
    store.setLastProfile(owner.id, id);
    store.withAccount(id, () => store.setSettings({ lastAccountId: id }));
    return sendJson(res, 200, {
      session,
      account: store.publicAccount(store.getAccount(id)),
      profiles: store.listProfiles(owner),
    });
  }

  const profileMatch = p.match(/^\/api\/account\/profiles\/([^/]+)$/);
  if (profileMatch && req.method === 'DELETE') {
    if (!viewer) return sendError(res, 401, 'Sign in first');
    const owner = store.householdOwner(viewer);
    if (!owner || viewer.id !== owner.id) {
      return sendError(res, 403, 'Only the account holder can remove a profile');
    }
    const result = store.removeProfile(viewer, profileMatch[1]);
    if (result.error) return sendError(res, 400, result.error);
    return sendJson(res, 200, { ok: true, profiles: store.listProfiles(viewer) });
  }

  // A guest profile: memory-only, no password, erased when the process ends.
  // POST here, keep the session token that comes back (and only in memory —
  // the client does not persist it), and watch under a name that no file on
  // this stick will ever remember.
  if (p === '/api/account/guest' && req.method === 'POST') {
    const ip = security.clientIp(req);
    if (!security.allow(ip, { rpm: 10, burst: 6, bucket: 'guest' })) {
      return sendError(res, 429, 'Too many guest profiles created — wait a minute');
    }
    let account;
    try {
      account = store.createGuestAccount();
    } catch (err) {
      return sendError(res, 400, err.message);
    }
    const session = createAccountSession(req, q, account.id);
    return sendJson(res, 200, { session, account, guests: store.listGuestAccounts() });
  }

  // Enter a guest that is already on the wall. No password — the guest IS the
  // passwordless profile — but the guest must still be alive in this process,
  // so a stale tile (the app restarted since) is answered as gone.
  if (p === '/api/account/guest/enter' && req.method === 'POST') {
    const ip = security.clientIp(req);
    if (!security.allow(ip, { rpm: 30, burst: 12, bucket: 'guest-enter' })) {
      return sendError(res, 429, 'Too many attempts — wait a minute');
    }
    const body = await readBody(req);
    const account = store.enterGuestAccount(body.id || body.guestId);
    if (!account) return sendError(res, 404, 'That guest is gone — the app closed since');
    const session = createAccountSession(req, q, account.id);
    return sendJson(res, 200, { session, account, guests: store.listGuestAccounts() });
  }

  // End a guest for good: the account, its shelf and its sessions die now,
  // rather than waiting for the process to. Any tab watching as that guest is
  // signed out on its next move.
  if (p === '/api/account/guest/leave' && req.method === 'POST') {
    const body = await readBody(req);
    const guestId = String(body.id || body.guestId || '');
    const presented = currentAccount(req, q);
    if (!guestId && presented && presented.guest) {
      // "End guest session" from the guest's own chip menu.
      store.deleteGuestAccount(presented.id);
      return sendJson(res, 200, { ok: true, guests: store.listGuestAccounts() });
    }
    if (!guestId) return sendError(res, 400, 'guest id required');
    // Ending someone else's guest from the picker: the caller must hold a
    // session OF that guest (a tab that was it) — or be a signed-in real
    // account, which manages the household's guests.
    if (!viewer) return sendError(res, 401, 'Sign in first to end another guest');
    store.deleteGuestAccount(guestId);
    return sendJson(res, 200, { ok: true, guests: store.listGuestAccounts() });
  }

  // Create an account. On a fresh shelf this is *setup*: the first account takes
  // over the library that is already there, which is why it is a claim rather
  // than starting from empty. Once accounts exist, the same route adds another
  // person. The picker is where a shared household meets the app, and the
  // phone that just typed the six-digit key holds a signed-out tab on purpose —
  // so a *username-claiming* signup stays open from there, rate-limited. The
  // rule the old signed-in-only guard enforced still holds where it matters:
  // nobody can adopt or touch an existing account without its password.
  if (p === '/api/account/setup' && req.method === 'POST') {
    const first = !store.hasAccounts();
    // A signed-in caller is spending its own session's allowance; an unsigned
    // one (the picker's Create a profile) draws from the stricter signup bucket.
    if (!first && !viewer && !security.allow(security.clientIp(req), { rpm: 6, burst: 4, bucket: 'signup' })) {
      return sendError(res, 429, 'Too many new profiles from this device — wait a minute');
    }
    const body = await readBody(req);
    let account;
    try {
      account = store.createAccount({
        username: body.username,
        password: body.password,
        pfp: body.pfp,
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
    if (first) store.adoptLocalShelf(account.id);
    const session = createAccountSession(req, q, account.id);
    return sendJson(res, 200, {
      session,
      account: store.publicAccount(store.getAccount(account.id)),
      // The account's profiles come back with the session, so the account
      // chip can offer them without a second request.
      profiles: store.listProfiles(store.getAccount(account.id)),
      adopted: first,
      accounts: store.listAccounts(),
    });
  }

  if (p === '/api/account/signin' && req.method === 'POST') {
    // Guessing a password is expensive on purpose: scrypt is slow, and a person
    // is not going to type twenty passwords a minute. The device key still
    // gates the route, so this only has to stop a *paired* device brute-forcing.
    const ip = security.clientIp(req);
    if (!security.allow(ip, { rpm: 30, burst: 12, bucket: 'signin' })) {
      return sendError(res, 429, 'Too many sign-in attempts — wait a minute and try again');
    }
    const body = await readBody(req);
    const account = store.findAccountByName(body.username);
    // A profile whose password has been switched off opens from its name alone
    // (the sign-in page offers it by name); one that still carries a
    // password is checked exactly as before. One message for every failure, so
    // saying "no such user" out loud cannot tell a stranger which names exist.
    const locked = Boolean(account && account.password);
    if (!account || (locked && !store.verifyPassword(body.password, account.password))) {
      return sendError(res, 401, 'That username and password do not match an account on this device');
    }
    const session = createAccountSession(req, q, account.id);
    store.withAccount(account.id, () => store.setSettings({ lastAccountId: account.id }));
    return sendJson(res, 200, {
      session,
      account: store.publicAccount(account),
      profiles: store.listProfiles(account),
    });
  }

  if (p === '/api/account/signout' && req.method === 'POST') {
    const presented = sessionTokenFrom(req, q);
    store.destroySession(presented);
    return sendJson(res, 200, { ok: true });
  }

  // Edit the profile: username, avatar, password. Everything is optional, so
  // this is one route rather than three.
  if (p === '/api/account' && req.method === 'PATCH') {
    if (!viewer) return sendError(res, 401, 'Sign in first');
    const body = await readBody(req);
    if (!body.username && !body.password && body.pfp == null && body.passwordEnabled == null) {
      return sendError(res, 400, 'Nothing to change');
    }
    // The account being edited is always the signed-in one — never an id from
    // the body, which would let anyone rename anybody.
    const before = viewer.username;
    const hadPassword = Boolean(viewer.password);
    const result = store.updateAccount(viewer.id, body);
    if (result.error) return sendError(res, 400, result.error);
    // Setting, changing OR removing a password must not leave other devices
    // signed in on the old credential, but the person doing it should not be
    // signed out of the device in their hand.
    if (body.password || (body.passwordEnabled === false && hadPassword)) {
      store.destroyOtherSessions(viewer.id, sessionTokenFrom(req, q));
    }
    if (result.account.username !== before) store.withAccount(viewer.id, () => store.save());
    return sendJson(res, 200, { account: result.account, accounts: store.listAccounts() });
  }

  // Avatar upload. A data URL in, one small file out: keeping the image in
  // data.json would bloat the file every save writes, on a USB stick.
  if (p === '/api/account/avatar' && req.method === 'POST') {
    if (!viewer) return sendError(res, 401, 'Sign in first');
    const body = await readBody(req, 2 << 20);
    const saved = saveAvatar(viewer.id, body.data);
    if (saved.error) return sendError(res, 400, saved.error);
    const result = store.updateAccount(viewer.id, { pfp: saved.pfp });
    if (result.error) return sendError(res, 400, result.error);
    return sendJson(res, 200, { account: result.account, accounts: store.listAccounts() });
  }
  const avatarMatch = p.match(/^\/api\/account\/avatar\/([^/]+)$/);
  if (avatarMatch && req.method === 'GET') {
    const found = findAvatarFile(avatarMatch[1]);
    if (!found) return sendError(res, 404, 'No avatar');
    if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
    res.writeHead(200, security.securityHeaders({
      'Content-Type': found.mime,
      'Cache-Control': 'private, max-age=600',
      'Content-Length': fs.statSync(found.file).size,
    }));
    res.end(fs.readFileSync(found.file));
    return;
  }

  // ---- watch parties ------------------------------------------------------
  //
  // One leader drives, everybody else follows the room's state. The state lives
  // in party.js against the *server's* clock, so a phone with a skewed clock
  // still lands in sync.
  if (p === '/api/party' && req.method === 'POST') {
    const body = await readBody(req);
    const created = party.create({
      account: viewer,
      name: body.name,
      memberId: body.memberId,
      state: body.state || {},
    });
    return sendJson(res, 200, {
      ...party.snapshot(created.room),
      memberId: created.memberId,
      isLeader: true,
    });
  }
  const partyMatch = p.match(/^\/api\/party\/([A-Za-z0-9]+)$/);
  if (partyMatch && req.method === 'GET') {
    const room = party.roomFor(partyMatch[1]);
    if (!room) return sendError(res, 404, 'That watch party has ended');
    return sendJson(res, 200, { ...party.snapshot(room), memberId: String(q.member || '') });
  }
  const partyJoin = p.match(/^\/api\/party\/([A-Za-z0-9]+)\/join$/);
  if (partyJoin && req.method === 'POST') {
    const body = await readBody(req);
    const joined = party.join(partyJoin[1], { account: viewer, name: body.name, memberId: body.memberId });
    if (joined.error) return sendError(res, 404, joined.error);
    return sendJson(res, 200, { ...party.snapshot(joined.room), memberId: joined.memberId, isLeader: joined.isLeader });
  }
  const partyLeave = p.match(/^\/api\/party\/([A-Za-z0-9]+)\/leave$/);
  if (partyLeave && req.method === 'POST') {
    const body = await readBody(req);
    const ok2 = party.leave(partyLeave[1], body.memberId);
    if (!ok2) return sendError(res, 404, 'That watch party has ended');
    return sendJson(res, 200, { ok: true });
  }
  const partyState = p.match(/^\/api\/party\/([A-Za-z0-9]+)\/state$/);
  if (partyState && req.method === 'POST') {
    const body = await readBody(req);
    const applied = party.setState(partyState[1], body.memberId, body);
    if (applied.error) return sendError(res, 409, applied.error);
    return sendJson(res, 200, applied);
  }
  const partyLeader = p.match(/^\/api\/party\/([A-Za-z0-9]+)\/leader$/);
  if (partyLeader && req.method === 'POST') {
    const body = await readBody(req);
    const out = party.setLeader(partyLeader[1], body.memberId, body.targetId);
    if (out.error) return sendError(res, 409, out.error);
    return sendJson(res, 200, out);
  }
  const partyEvents = p.match(/^\/api\/party\/([A-Za-z0-9]+)\/events$/);
  if (partyEvents && req.method === 'GET') {
    const code = partyEvents[1].toUpperCase();
    const room = party.roomFor(code);
    if (!room) return sendError(res, 404, 'That watch party has ended');
    if (!party.membersSeen(code, q.member)) return sendError(res, 403, 'You are not in this watch party');
    res.writeHead(
      200,
      security.securityHeaders({
        'Content-Type': 'text/event-stream',
        // `no-transform` matters: a buffering proxy in front of this would hold
        // the events until the party was over.
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
    );
    // This response is deliberately left open. Note for anyone tuning timeouts:
    // the heartbeat in party.attach keeps it from ever looking idle.
    res.setTimeout(0);
    res.write('retry: 3000\n\n');
    const snap = party.snapshot(room);
    res.write(`event: state\ndata: ${JSON.stringify(snap.state)}\n\n`);
    res.write(`event: members\ndata: ${JSON.stringify({ members: snap.members, leaderId: snap.leaderId })}\n\n`);
    const detach = party.attach(code, q.member, res);
    req.on('close', () => { if (detach) detach(); });
    return;
  }

  // ---- studios / artists -------------------------------------------------
  //
  // "Search an anime artist" is, for almost everybody, a studio name: you know
  // MAPPA made Chainsaw Man, not which animator drew which cut. So this answers
  // with studios and production houses, and each one has a page listing what it
  // made — AniList's own filmography index, best-rated first.
  if (p === '/api/studios') {
    const query = String(q.q || '').trim();
    if (query.length < 2) return sendJson(res, 200, { studios: [] });
    try {
      return sendJson(res, 200, { studios: await providers.studios.search(query, 6) });
    } catch (err) {
      // A studio lookup is a nicety attached to a search box, never a dead end:
      // the dropdown keeps working with whatever else the query found.
      return sendJson(res, 200, { studios: [], error: err.message });
    }
  }
  const studioMatch = p.match(/^\/api\/studio\/(\d+)$/);
  if (studioMatch) {
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    try {
      const result = await providers.studios.works(studioMatch[1], page);
      return sendJson(res, 200, { ...result, items: availability.filter(result.items) });
    } catch (err) {
      return sendError(res, 502, `Could not load that studio's work — ${err.message}`);
    }
  }

  // ---- search / suggestions
  if (p === '/api/search') {
    const query = String(q.q || '').trim();
    if (query.length < 2) return sendJson(res, 200, { items: [] });
    try {
      // The private shelf is part of the catalogue only for the one account it
      // is keyed to. Everyone else gets an explicitly filtered answer even if
      // a catalogue ignored its own safe-search flag.
      const privateShelf = store.isHiddenShelfAccount(viewer);
      const items = await providers.searchTitles(query, { adult: privateShelf });
      const visible = availability.filter(
        privateShelf ? items : items.filter((it) => !providers.isAdultTitle(it))
      );
      // Deliberately no browser HTTP cache: the same URL can answer with the
      // private shelf for one account and without it for another. The server
      // cache is partitioned by that flag, and the client cache is keyed by the
      // signed-in account, so neither can leak a title across profiles.
      return sendJson(res, 200, { items: visible });
    } catch (err) {
      // no matches (or both metadata backends are moody) — not a server error
      return sendJson(res, 200, { items: [], error: err.message });
    }
  }

  // ---- anime detail + playable episodes (info always returned even when
  //      stream providers are down — episodes arrive with a helpful error)
  const animeMatch = p.match(/^\/api\/anime\/([^/]+)(?:\/episodes)?$/);
  if (animeMatch) {
    // A hash link normally carries a raw colon (`hanime:slug`), but browsers,
    // copied links and API clients may percent-encode it. Decode before the id
    // is used as a store key or handed to a provider.
    let malId = animeMatch[1];
    try {
      malId = decodeURIComponent(malId);
    } catch {
      return sendError(res, 400, 'invalid title id');
    }
    const providerOpts = providerPreference();
    const privateShelf = store.isHiddenShelfAccount(viewer);
    const info = await providers.getAnime(malId, { adult: privateShelf });
    if (!privateShelf && providers.isAdultTitle(info)) return sendError(res, 404, 'No such anime');
    // Hanime has its own metadata and one episode per title. AniList/AniZip and
    // the filler list have nothing to add here, and asking them anyway made a
    // Hanime title page wait on a 3-second timeout for data that cannot exist.
    const isHanime = Boolean(info.hanimeSlug);
    // Episode names, in priority order: MAL's own titles (the catalogue this
    // app is named after), then AniZip's whole-entry index, then AniList's
    // streaming titles. Each source covers what the previous one missed, and
    // the order is the accuracy decision, so it goes through one function
    // (mergeEpisodeTitles) rather than a spread at each call site. Keyed "1",
    // "2", … in the entry's own numbering.
    //
    // Enrichment is independent of the stream mapping, so it starts here and is
    // awaited after the mapping. The two used to run one after the other, which
    // made a cold title page wait for both in full.
    let episodeTitles = info.episodeTitles || {};
    let episodeImages = isHanime ? info.episodeImages || {} : {};
    let fillerTags = null;
    let nextAiring = null;
    let enrichment = Promise.resolve();
    if (!isHanime) {
      const ENRICH_BUDGET = 900;
      const enrich = (promise, fallback) => Promise.race([
        promise.catch(() => fallback),
        new Promise((resolve) => setTimeout(() => resolve(fallback), ENRICH_BUDGET)),
      ]);
      const anilist = require('./providers/anilist');
      const anizip = require('./providers/anizip');
      enrichment = Promise.all([
        enrich(
          Promise.all([
            anilist.episodeData(malId),
            anizip.episodeTitles(malId, { max: info.episodes || 0 }),
          ]).then(([anilistData, anizipTitles]) => ({
            images: (anilistData && anilistData.images) || {},
            titles: anizip.mergeEpisodeTitles([
              episodeTitles,
              anizipTitles,
              anilistData && anilistData.titles,
            ]),
          })),
          null
        ),
        enrich(
          filler.tags(malId)
            ? Promise.resolve(filler.tags(malId))
            : filler.ensure(malId, info.titleEnglish || info.title).then((sought) => (
                sought && !sought.none ? sought : null
              )),
          null
        ),
        enrich(providers.nextAiring(malId), null),
      ]).then(([meta, tags, airing]) => {
        if (meta) {
          episodeImages = meta.images;
          episodeTitles = meta.titles;
        }
        fillerTags = tags;
        nextAiring = airing;
      }).catch(() => {});
    }
    let episodes = [];
    let languages = { sub: true, dub: false };
    let source = null;
    let sourceError = null;
    try {
      const mapping = await providers.getMapping(info, providerOpts);
      episodes = mapping.episodes;
      languages = mapping.languages || languages;
      // "Playable" is the whole answer the title page needs; the mapping's own
      // provider label stays server-side (see lib/privacy.js).
      source = { provider: mapping.provider, label: 'Playable', title: mapping.title };
      availability.clear([malId, info.malId, info.id]);
    } catch (err) {
      sourceError = privacy.scrub(err.message);
      // Only a permanent "no such series / no episodes" answer is learned.
      // A mirror having a bad minute must not erase a title from every shelf.
      if (availability.isPermanentError(err)) availability.mark([malId, info.malId, info.id], err.message);
    }
    const rawSeasons = Array.isArray(info.seasons) && info.seasons.length
      ? info.seasons
      : [{
          id: malId,
          malId,
          title: providers.displayTitle(info),
          titleEnglish: providers.displayTitle(info),
          relation: 'Current',
          current: true,
          year: info.year || null,
        }];
    // Normalize the franchise graph into a stable order. Prequels always come
    // first, the opened title is the selected season, and sequels follow it.
    // The number belongs to the API payload so every client renders the same
    // season numbering instead of guessing from display names.
    const seasons = [...rawSeasons]
      .sort((a, b) => {
        const rank = (s) => s.current ? 1 : s.relation === 'Prequel' ? 0 : 2;
        // Keep Jikan's order within a relation group; it is the catalogue's
        // franchise order and is more reliable than alphabetising titles.
        return rank(a) - rank(b);
      })
      .map((season, index) => ({ ...season, seasonNumber: index + 1 }));
    // Wait for the enrichment that started before the mapping. A miss has
    // already resolved to its fallback by now; a full hit assigns here.
    await enrichment;

    return sendJson(res, 200, {
      info: { ...info, seasons },
      episodes,
      episodeTitles,
      episodeImages,
      languages,
      source,
      sourceError,
      // When the next episode airs, for a currently-airing title. Fetched above
      // under the same short budget as the other enrichment: a slow AniList
      // loses the race and warms its cache, and the next visit has the
      // countdown rather than this one paying for it. Null for a finished show.
      nextAiring,
      // Which episodes are filler, if the stick has learned them yet.
      filler: fillerTags ? { filler: fillerTags.filler || [], mixed: fillerTags.mixed || [] } : null,
      // Watch state, so the title page can mark finished episodes and say where
      // you left off — and which episodes are already saved on this device.
      history: store.getHistoryEntry(malId),
      offline: offline.savedEpisodesFor(malId),
      titles: { primary: providers.displayTitle(info), alt: providers.altTitle(info) },
    });
  }

  // ---- play: resolve a stream for malId + episode
  if (p === '/api/play' && req.method === 'POST') {
    const body = await readBody(req);
    const malId = String(body.id || body.malId || '');
    const ep = Number(body.ep);
    const lang = body.lang === 'dub' ? 'dub' : 'sub';
    if (!malId || !ep) return sendError(res, 400, 'malId and ep required');

    // A saved episode plays from disk, with no network at all — that is the
    // point of the download. Everything the player needs (title, episode list,
    // names, poster) rides along in the stashed metadata, and the stream URL is
    // a same-origin path to the copied playlist, so it is not proxied.
    const saved = store.getOffline(malId, ep);
    if (saved && saved.lang === lang && offline.hasFiles(saved)) {
      const meta = store.getOfflineTitle(malId) || {};
      const episode = (meta.episodes || []).find((e) => Number(e.number) === Number(ep)) || {
        number: ep,
        id: `offline:${malId}:${ep}`,
      };
      store.recordWatch({
        malId,
        title: (meta.titles && meta.titles.primary) || saved.title || '',
        poster: saved.poster || (meta.info && meta.info.poster) || '',
        ep,
        episodeId: String(episode.id),
      });
      return sendJson(res, 200, {
        info: meta.info || {},
        titles: meta.titles || { primary: saved.title, alt: '' },
        episodes: meta.episodes || [episode],
        episodeImages: meta.episodeImages || {},
        episodeTitles: meta.episodeTitles || {},
        languages: meta.languages || { sub: true, dub: false },
        episode,
        lang: saved.lang,
        requestedLang: lang,
        provider: 'offline',
        providerLabel: 'Saved on this device',
        stream: {
          url: `/offline/${encodeURIComponent(malId)}/${ep}/${saved.stream}`,
          local: true,
          referer: '',
          // The caption renditions captured alongside the video. They are served
          // from this same origin — like the media — so the player attaches them
          // directly instead of sending them through the proxy, which would
          // (correctly) refuse a loopback target.
          tracks: (saved.subtitles || []).map((s) => ({
            url: `/offline/${encodeURIComponent(malId)}/${ep}/${s.uri}`,
            label: s.name || s.lang || 'Subtitles',
            lang: s.lang || 'en',
            local: true,
          })),
        },
        offline: saved,
        offlineEps: offline.savedEpisodesFor(malId),
        history: store.getHistoryEntry(malId),
      });
    }

    // Somebody is about to watch something online: the queue and the stream
    // share one network, and a stalled episode is a worse outcome than a slower
    // download. The queue waits a little, then picks up where it left off.
    queue.hold();
    const skip = Array.isArray(body.skip) ? body.skip.map(String) : [];
    const privateShelf = store.isHiddenShelfAccount(viewer);
    let result;
    try {
      result = await resolvePlay(malId, ep, lang, { skip, adult: privateShelf });
    } catch (err) {
      // A Hanime stream can be blocked by the network between this server and
      // its CDN. Carry the page URL so the player can offer the one fallback
      // that still works when the proxy cannot reach the segments.
      if (privateShelf && providers.hanime.isHanimeId(malId)) {
        err.externalUrl = providers.hanime.externalUrl(malId);
      }
      throw err;
    }
    if (!privateShelf && providers.isAdultTitle(result.info)) return sendError(res, 404, 'No such anime');
    const isHanime = Boolean(result.info.hanimeSlug);
    // Watch requests fall back down the source chain (and to a saved episode)
    // when the preferred source cannot serve this episode — the payload says
    // so, and the player tells the viewer which source actually answered.
    result.viaFallback = Boolean(result.viaFallback) || Boolean(result.offlineBackup);
    // record watch history
    store.recordWatch({
      malId,
      title: providers.displayTitle(result.info, preferEnglishTitles()),
      poster: result.info.poster,
      ep,
      episodeId: String(result.episode.id),
    });
    // How many episodes this title has, so "first unwatched" is answerable
    // without asking a provider again.
    store.setEpisodeTotal(malId, (result.mapping.episodes || []).length);
    // Per-episode stills + names for the player's preview image and header.
    // Same short race and the same priority order as the episodes route; both
    // caches are usually warm from the title-page visit, which makes this
    // instant in practice.
    let episodeImages = isHanime ? result.info.episodeImages || {} : {};
    let episodeTitles = result.info.episodeTitles || {};
    if (!isHanime) {
      try {
        const anilist = require('./providers/anilist');
        const anizip = require('./providers/anizip');
        const data = await Promise.race([
          Promise.all([
            anilist.episodeData(malId),
            anizip.episodeTitles(malId, { max: result.info.episodes || 0 }),
          ]),
          new Promise((r) => setTimeout(() => r(null), 3000)),
        ]);
        if (data) {
          const [anilistData, anizipTitles] = data;
          episodeImages = (anilistData && anilistData.images) || {};
          episodeTitles = anizip.mergeEpisodeTitles([
            episodeTitles,
            anizipTitles,
            anilistData && anilistData.titles,
          ]);
        }
      } catch {
        episodeImages = {};
      }
    }
    return sendJson(res, 200, {
      info: result.info,
      titles: {
        primary: providers.displayTitle(result.info, preferEnglishTitles()),
        alt: providers.altTitle(result.info, preferEnglishTitles()),
      },
      episodes: result.mapping.episodes,
      episodeImages,
      // Episode names, so the player's header and its dropdown are labelled on
      // the first paint instead of waiting on a second request. The client can
      // still recover from an empty map, but it should not have to.
      episodeTitles,
      languages: result.languages,
      episode: result.episode,
      lang: result.lang,
      requestedLang: result.requestedLang,
      langFallback: Boolean(result.langFallback || (result.stream && result.stream.langFallback)),
      provider: result.providerName,
      providerLabel: privacy.scrub(result.providerLabel),
      viaFallback: result.viaFallback,
      requestedProvider: result.requestedProvider || undefined,
      offlineBackup: Boolean(result.offlineBackup),
      stream: result.stream,
      unverified: Boolean(result.stream && result.stream.unverified),
      attempts: result.attempts || undefined,
      history: store.getHistoryEntry(malId),
      offline: store.getOffline(malId, ep) || null,
      offlineEps: offline.savedEpisodesFor(malId),
      // Filler/mixed tags, from the cache only — the player must never wait on
      // the network to start an episode. A miss is warmed for the next page.
      filler: (() => {
        if (isHanime) return null;
        const tags = filler.tags(malId);
        if (!tags && !filler.cached(malId)) {
          filler.ensure(malId, result.info.titleEnglish || result.info.title).catch(() => {});
        }
        return tags ? { filler: tags.filler || [], mixed: tags.mixed || [] } : null;
      })(),
    });
  }

  // ---- genres / discover / popular
  if (p === '/api/genres') {
    return sendJson(res, 200, { genres: await providers.genres() });
  }
  if (p === '/api/discover') {
    const genreId = parseInt(q.genre, 10);
    if (!genreId) return sendError(res, 400, 'genre id required');
    const page = parseInt(q.page, 10) || 1;
    const result = await providers.discover(genreId, page);
    return sendJson(res, 200, { ...result, items: availability.filter(result.items) }, {
      'Cache-Control': 'private, max-age=120',
    });
  }
  if (p === '/api/popular') {
    return sendJson(res, 200, { items: availability.filter(await providers.popular()) });
  }

  // ---- films: one catalogue row per page, films only (MAL type=movie)
  if (p === '/api/movies') {
    const page = Math.max(1, Math.min(20, parseInt(q.page, 10) || 1));
    const result = await providers.movies(page);
    return sendJson(res, 200, { ...result, items: availability.filter(result.items) }, {
      'Cache-Control': 'private, max-age=120',
    });
  }

  // ---- music: opening / ending themes
  //
  // With `?q=` this is a search. Without it, the shelf answers for itself: the
  // themes of the series in this viewer's history and My list, falling back to
  // the popular feed so a fresh install still has something to play. Themes are
  // the one thing here that cannot be guessed from an episode list, so the
  // landing shelf is built from what the viewer already watches.
  if (p === '/api/music') {
    const query = String(q.q || '').trim();
    if (query) {
      const tracks = (await providers.themes.search(query, 5)).slice(0, 40);
      // Hand every theme URL to the proxy policy. The stream proxy is not an
      // open relay — it only fetches hosts this server handed to a player in
      // the first place (security.trustProxyHost) — so a theme's video link has
      // to be registered here, exactly like a resolved stream's would be.
      for (const t of tracks) security.trustProxyHost(t.video && t.video.url);
      return sendJson(res, 200, { tracks, mode: 'search', query });
    }

    const seen = new Set();
    const names = [];
    const add = (name, malId) => {
      const n = String(name || '').trim();
      if (!n || seen.has(n.toLowerCase())) return;
      seen.add(n.toLowerCase());
      names.push({ name: n, malId: malId == null ? null : malId });
    };
    for (const h of store.listHistory()) add(h.title, h.malId);
    for (const f of store.listFavorites()) add(f.title, f.malId);
    const fromShelf = names.length > 0;
    // A shelf of one or two shows makes a thin tab, so top it up with the
    // popular catalogue — its rows are romaji, which is what AnimeThemes wants.
    if (names.length < 6) {
      const popular = await providers.popular().catch(() => []);
      for (const it of popular) add(it.title, it.malId != null ? it.malId : it.id);
    }

    // Themes are fetched one series at a time, so the tab pages over the shelf
    // rather than asking for all of it at once: a viewer with forty series
    // watched should not wait on forty upstream lookups to open Music. It used
    // to take a fixed first eight series and never mention the rest, which is
    // not paging — it is a silent cap, and there was no way to ask for more.
    // `offset` is a series offset; `next` is null once there is nothing left.
    const PAGE_SHOWS = 8;
    const offset = Math.max(0, Math.min(Number(q.offset) || 0, names.length));
    const page = names.slice(offset, offset + PAGE_SHOWS);
    const tracks = page.length ? (await providers.themes.themesForAll(page)).slice(0, 80) : [];
    for (const t of tracks) security.trustProxyHost(t.video && t.video.url);
    const shown = offset + page.length;
    return sendJson(res, 200, {
      tracks,
      mode: fromShelf ? 'shelf' : 'popular',
      total: names.length,
      shown,
      nextOffset: shown < names.length ? shown : null,
    });
  }

  // ---- picks for you: theme songs by the genres this viewer watches
  //
  // Its own endpoint rather than part of /api/music, because it is the one part
  // of the Music tab that costs real metadata work: the tab's own rows must
  // never wait on a suggestion. A failure here is an empty shelf, not an error
  // page — recommendations are a nicety.
  if (p === '/api/music/picks') {
    try {
      const out = await picks.picks({ history: store.listHistory(), favorites: store.listFavorites() });
      for (const row of out.rows) for (const t of row.tracks) security.trustProxyHost(t.video && t.video.url);
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, 200, { rows: [], taste: [], error: err.message });
    }
  }

  // ---- saved songs: the Music tab's likes
  //
  // The client posts the whole track, so themes.sanitizeTrack() is the boundary
  // (length caps, and a video URL that must be an AnimeThemes file — otherwise
  // "save this song" would be a way to aim the stream proxy at any host).
  if (p === '/api/music/saved' && req.method === 'GET') {
    return sendJson(res, 200, { songs: store.listSongs() });
  }
  if (p === '/api/music/saved' && req.method === 'POST') {
    const body = await readBody(req);
    const track = providers.themes.sanitizeTrack(body.track || body);
    if (!track) return sendError(res, 400, 'a valid track is required');
    security.trustProxyHost(track.video.url);
    return sendJson(res, 200, store.toggleSong(track));
  }

  // ---- playlists
  if (p === '/api/music/playlists' && req.method === 'GET') {
    return sendJson(res, 200, { playlists: store.listPlaylists() });
  }
  if (p === '/api/music/playlists' && req.method === 'POST') {
    const body = await readBody(req);
    // Optional `track` makes "New playlist…" from a track's menu one request
    // instead of create-then-add, which is what a user thinks they did.
    let track = null;
    if (body.track) track = providers.themes.sanitizeTrack(body.track.track || body.track);
    try {
      const created = store.createPlaylist(body.name);
      if (track) {
        security.trustProxyHost(track.video.url);
        store.togglePlaylistTrack(created.playlist.id, track);
      }
      return sendJson(res, 200, {
        playlists: store.listPlaylists(),
        playlist: store.getPlaylist(created.playlist.id),
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
  const playlistMatch = p.match(/^\/api\/music\/playlists\/([^/]+)$/);
  if (playlistMatch && req.method === 'PATCH') {
    const body = await readBody(req);
    const r = store.renamePlaylist(playlistMatch[1], body.name);
    if (!r) return sendError(res, 404, 'no such playlist');
    return sendJson(res, 200, { playlists: r.playlists, playlist: r.playlist });
  }
  if (playlistMatch && req.method === 'DELETE') {
    return sendJson(res, 200, store.deletePlaylist(playlistMatch[1]));
  }
  const playlistTracksMatch = p.match(/^\/api\/music\/playlists\/([^/]+)\/tracks$/);
  if (playlistTracksMatch && req.method === 'POST') {
    const body = await readBody(req);
    const track = providers.themes.sanitizeTrack(body.track || body);
    if (!track) return sendError(res, 400, 'a valid track is required');
    security.trustProxyHost(track.video.url);
    const r = store.togglePlaylistTrack(playlistTracksMatch[1], track);
    if (!r) return sendError(res, 404, 'no such playlist');
    return sendJson(res, 200, r);
  }
  if (p === '/api/recommendations') {
    const limit = Math.max(1, Math.min(24, parseInt(q.limit, 10) || 12));
    const history = store.listHistory();
    const favorites = store.listFavorites();
    const items = availability.filter(await providers.recommendations({ history, favorites, limit }));
    return sendJson(res, 200, {
      items,
      mode: history.length || favorites.length ? 'taste' : 'cold-start',
      private: true,
    });
  }

  // ---- home: everything the landing page needs, in one request
  if (p === '/api/home') {
    // Two tabs opening Home together should pay for one upstream sweep, not
    // two. Keyed by viewer because history and saved shelves are personal.
    const homeKey = viewer ? `acct:${viewer.id}` : 'local';
    const pending = homeInflight.get(homeKey);
    if (pending) return sendJson(res, 200, await pending);
    const work = homePayload(viewer);
    homeInflight.set(homeKey, work);
    try {
      return sendJson(res, 200, await work);
    } finally {
      if (homeInflight.get(homeKey) === work) homeInflight.delete(homeKey);
    }
  }

  // ---- continue watching, on its own
  //
  // Browse shows the same shelf Home does, and it must not pay for the whole
  // home payload (popular, airing and five genre rows, all upstream) to get
  // there. This is a pure disk read with no network at all, so it is safe to
  // call on any page. The "in progress" rule lives here next to homePayload's
  // copy of it and matches it deliberately: started, not finished.
  if (p === '/api/continue') {
    const limit = Math.max(1, Math.min(40, parseInt(q.limit, 10) || 14));
    const items = store
      .listHistory()
      .filter((h) => h.position > 30 && (!h.duration || h.position < h.duration - 20))
      .slice(0, limit)
      .map((h) => ({ ...h, ...store.upNext(h) }));
    return sendJson(res, 200, { items });
  }

  // ---- stats: what this shelf has actually watched
  //
  // Arithmetic over the local history — one disk read and no upstream call, so
  // it answers as fast as the file loads. Genres are the only enrichment and
  // they come from the already-batched AniList lookup, which is best-effort: a
  // genre outage empties that one card, never the page.
  //
  // `tz` is the client's own getTimezoneOffset(), because a "day" and a
  // "streak" belong to the viewer's clock, not the server's.
  if (p === '/api/stats' && req.method === 'GET') {
    const tz = clampTz(q.tz);
    const history = store.listHistory();
    const malIds = history.map((h) => h.malId).filter((v) => v != null);
    const genres = malIds.length
      ? await require('./providers/anilist').genresForMalIds(malIds).catch(() => new Map())
      : new Map();
    return sendJson(res, 200, stats.compute(history, { tz, genres }));
  }

  // ---- calendar: the airing week, grouped by broadcast day
  //
  // The same feed the Home "New episodes" row uses, given a shape. `providers`
  // already caches it, so this is usually free.
  if (p === '/api/calendar' && req.method === 'GET') {
    const tz = clampTz(q.tz);
    const items = availability.filter(await providers.airing().catch(() => []));
    return sendJson(res, 200, calendar.group(items, { tz }));
  }

  // ---- status
  if (p === '/api/status') {
    // Never force a fresh probe on a page load: the cached answer comes back in
    // a millisecond and a stale one is refreshed in the background. `?refresh=1`
    // (what the console and the UI's follow-up poll use) asks for a live check.
    const statuses = await providers.providerStatus(q.refresh === '1');
    // The probes run in parallel, so the cache's key order is just whichever
    // backend replied first. Report them in try-order instead — ani-cli's
    // source leads — along with the label each one should be shown under, so
    // the UI never has to keep its own copy of either.
    const ordered = {};
    for (const { name } of providers.statusMeta()) if (statuses[name]) ordered[name] = statuses[name];
    // Anything a provider reports that we do not know about still gets shown.
    for (const name of Object.keys(statuses)) if (!(name in ordered)) ordered[name] = statuses[name];
    // The board is a health readout, not a directory listing: backends are
    // reported as Stream 1..N and Catalogue, with their names and hostnames
    // scrubbed out of the detail line (see lib/privacy.js).
    return sendJson(res, 200, {
      providers: privacy.neutralStatuses(ordered),
      sources: privacy.neutralSources(providers.statusMeta()),
      networkFiltered: providers.networkLooksFiltered(),
    });
  }

  // ---- security posture, for the console and the UI's status line
  if (p === '/api/security') {
    return sendJson(res, 200, {
      tokenRequired: false,
      lanAddresses: [...security.localAddresses()].filter((a) => !a.startsWith('127.') && a !== 'localhost'),
      blockedHosts: providers.blockedHosts(),
      networkFiltered: providers.networkLooksFiltered(),
    });
  }

  // ---- settings
  if (p === '/api/settings' && req.method === 'GET') {
    return sendJson(res, 200, store.getSettings());
  }
  if (p === '/api/settings' && req.method === 'POST') {
    const body = await readBody(req);
    store.setSettings(body);
    return sendJson(res, 200, store.getSettings());
  }

  // ---- favorites
  if (p === '/api/favorites' && req.method === 'GET') {
    return sendJson(res, 200, { favorites: store.listFavorites() });
  }
  if (p === '/api/favorites/toggle' && req.method === 'POST') {
    const body = await readBody(req);
    const malId = String(body.id || body.malId || '');
    if (!malId) return sendError(res, 400, 'title id required');
    return sendJson(res, 200, store.toggleFavorite({
      malId,
      title: body.title || '',
      poster: body.poster || '',
    }));
  }
  const favDel = p.match(/^\/api\/favorites\/([^/]+)$/);
  if (favDel && req.method === 'DELETE') {
    return sendJson(res, 200, { favorites: store.removeFavorite(favDel[1]) });
  }

  // ---- the viewer's own titled lists (beside My list)
  if (p === '/api/lists' && req.method === 'GET') {
    return sendJson(res, 200, { lists: store.listLists() });
  }
  if (p === '/api/lists' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, store.createList(body.name));
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
  const listMatch = p.match(/^\/api\/lists\/([^/]+)$/);
  if (listMatch && req.method === 'DELETE') {
    return sendJson(res, 200, store.deleteList(listMatch[1]));
  }
  if (listMatch && req.method === 'POST') {
    const body = await readBody(req);
    const renamed = store.renameList(listMatch[1], body.name);
    return renamed ? sendJson(res, 200, renamed) : sendError(res, 404, 'No such list');
  }
  const listItemMatch = p.match(/^\/api\/lists\/([^/]+)\/items$/);
  if (listItemMatch && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const r = store.toggleListItem(listItemMatch[1], { malId: body.id || body.malId, title: body.title, poster: body.poster });
      return r ? sendJson(res, 200, r) : sendError(res, 404, 'No such list');
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  // ---- history
  if (p === '/api/history' && req.method === 'GET') {
    return sendJson(res, 200, { history: store.listHistory() });
  }
  if (p === '/api/history' && req.method === 'POST') {
    const body = await readBody(req);
    const malId = String(body.id || body.malId || '');
    if (!malId) return sendError(res, 400, 'title id required');
    const entry = store.recordWatch({
      malId,
      title: body.title,
      poster: body.poster,
      ep: body.ep,
      episodeId: body.episodeId,
      lang: body.lang,
    });
    return sendJson(res, 200, { history: store.listHistory(), entry });
  }
  if (p === '/api/history/progress' && req.method === 'POST') {
    const body = await readBody(req);
    const malId = String(body.id || body.malId || '');
    if (!malId) return sendError(res, 400, 'title id required');
    const position = typeof body.position === 'number' ? body.position : undefined;
    const duration = typeof body.duration === 'number' ? body.duration : undefined;
    store.updateProgress(malId, {
      ep: body.ep,
      episodeId: body.episodeId,
      position,
      duration,
      // The track actually playing, so the stats page can split sub from dub.
      // Additive: an older client sends none, and the shelf records none.
      lang: body.lang,
    });
    // Finishing an episode is a fact about the library, not just a number: it
    // puts the checkmark on the tile and lets Next skip to what you have not
    // seen. It is marked when the credits are practically over — or the moment
    // the player reports the episode ended — and a later seek back into the
    // episode never takes the mark away.
    const ratio = position != null && duration ? position / duration : 0;
    let watched = null;
    if (body.finished === true || (ratio >= 0.9 && duration > 120)) {
      const entry = store.markWatched(malId, body.ep, { watched: true, episodeId: body.episodeId });
      watched = entry ? entry.watched : null;
    }
    return sendJson(res, 200, { ok: true, watched });
  }
  // Which episodes are finished, toggled by hand from the player. Auto-marking
  // covers the common case; this is the correction for the times it is wrong
  // (started the wrong episode, fell asleep, rewatched an arc).
  if (p === '/api/history/watched' && req.method === 'POST') {
    const body = await readBody(req);
    const malId = String(body.id || body.malId || '');
    if (!malId) return sendError(res, 400, 'title id required');
    const entry = store.markWatched(malId, body.ep, {
      watched: body.watched !== false,
      episodeId: body.episodeId,
    });
    if (!entry) return sendError(res, 404, 'nothing watched for this title yet');
    return sendJson(res, 200, { watched: entry.watched, history: store.listHistory() });
  }
  // Undo a finish: step the saved episode back to the one that was just
  // finished and take its mark back, so "Continue" restores it instead of
  // skipping it as watched.
  if (p === '/api/history/undo' && req.method === 'POST') {
    const body = await readBody(req);
    const malId = String(body.id || body.malId || '');
    if (!malId) return sendError(res, 400, 'title id required');
    const result = store.undoProgress(malId);
    if (!result) return sendError(res, 404, 'nothing watched for this title yet');
    return sendJson(res, 200, { history: store.listHistory(), entry: result.entry, ep: result.ep, removed: result.removed });
  }
  if (p === '/api/history' && req.method === 'DELETE') {
    store.clearHistory();
    return sendJson(res, 200, { history: [] });
  }
  const histDel = p.match(/^\/api\/history\/([^/]+)$/);
  if (histDel && req.method === 'DELETE') {
    return sendJson(res, 200, { history: store.deleteHistoryEntry(histDel[1]) });
  }

  // Downloads and the download queue answer for themselves (downloads-api.js):
  // they share one resolver and one folder layout, so they are routed together
  // and server.js does not grow a case per episode of the stick's library.
  if (downloads.owns(p)) return downloads.handle(req, res, p);

  return sendError(res, 404, `Unknown API: ${p}`);
}

// ---------------------------------------------------------------------------
// home page aggregation

// Genres shown as their own "top rated" row on the home page.
const HOME_GENRES = ['Action', 'Romance', 'Fantasy', 'Comedy', 'Sci-Fi'];
const HOME_GENRE_TTL = 15 * 60 * 1000;
let homeGenreCache = { ts: 0, rows: null };
// Coalesces simultaneous Home requests for the same viewer.
const homeInflight = new Map();

/** Resolve the curated genre names to ids, then fetch each genre's top titles. */
async function homeGenreRows() {
  // Stale-while-revalidate: any previously-built rows answer instantly and a
  // refresh runs in the background. Without this, one flaky upstream window
  // would make every home visit refetch five genre rows at ~2s each.
  if (homeGenreCache.rows) {
    if (Date.now() - homeGenreCache.ts >= HOME_GENRE_TTL) {
      refreshHomeGenreRows();
    }
    return homeGenreCache.rows;
  }
  await refreshHomeGenreRows();
  return homeGenreCache.rows || [];
}

let homeGenreRefreshing = false;
function refreshHomeGenreRows() {
  if (homeGenreRefreshing) return Promise.resolve();
  homeGenreRefreshing = true;
  return (async () => {
    try {
      let list = [];
      try {
        list = (await providers.genres()) || [];
      } catch {
        list = [];
      }
      const picked = HOME_GENRES.map((name) =>
        list.find((g) => String(g.name).toLowerCase() === name.toLowerCase())
      ).filter(Boolean);
      const chosen = picked.length ? picked : list.slice(0, HOME_GENRES.length);

      const rows = await Promise.all(
        chosen.map(async (g) => {
          try {
            const r = await providers.discover(g.id, 1);
            const items = (r.items || []).slice(0, 24);
            return items.length ? { id: g.id, name: g.name, items } : null;
          } catch {
            return null;
          }
        })
      );
      const out = rows.filter(Boolean);
      if (out.length) homeGenreCache = { ts: Date.now(), rows: out };
    } finally {
      homeGenreRefreshing = false;
    }
  })();
}

/** One payload for the whole landing page: keep watching, saved, popular, genres. */
async function homePayload(viewer) {
  const history = store.listHistory();
  const favorites = store.listFavorites();
  // Hanime's catalogue exists for exactly one profile. Asking for its row only
  // there keeps the index download (and the row itself) off every other Home,
  // so the private shelf cannot leak through a payload meant for someone else.
  const privateShelf = store.isHiddenShelfAccount(viewer);

  // Popular and the genre rows are independent upstream calls, fetched
  // together so the landing page is one round trip into the server.
  const [popular, airing, genres, hiddenShelf] = await Promise.all([
    providers.popular().catch(() => []),
    providers.airing().catch(() => []),
    homeGenreRows(),
    privateShelf ? providers.hanime.popular(18).catch(() => []) : Promise.resolve([]),
  ]);

  // "Continue watching" = started but not finished (or finished but unwatched tail).
  const continuing = history.filter(
    (h) => h.position > 30 && (!h.duration || h.position < h.duration - 20)
  );
  const recent = history.filter((h) => !continuing.includes(h)).slice(0, 14);

  // Where you can actually go next, which the position alone cannot answer: a
  // finished episode points at the first episode you have not seen, and a
  // finished *show* says so instead of offering an episode that does not exist.
  const withNext = (h) => ({ ...h, ...store.upNext(h) });

  // A title that has no source is removed at the edge of every shared list,
  // not from the cache behind it: if a mirror recovers, the title is allowed
  // back without waiting for a cache expiry. Rows that become empty disappear.
  const clean = (list) => availability.filter(list);
  const cleanGenres = (genres || [])
    .map((g) => ({ ...g, items: clean(g.items) }))
    .filter((g) => g.items.length);

  return {
    continuing: continuing.slice(0, 14).map(withNext),
    recent: recent.map(withNext),
    saved: favorites.slice(0, 14),
    popular: clean(popular).slice(0, 24),
    airing: clean(airing).slice(0, 24),
    genres: cleanGenres,
    // Only present for the private shelf; every other profile gets no key at
    // all rather than an empty row to explain.
    ...(privateShelf ? { hiddenShelf: clean(hiddenShelf) } : {}),
  };
}

function preferEnglishTitles() {
  const s = store.getSettings();
  return s.preferEnglish !== false;
}

/**
 * A client's timezone offset in minutes, kept to the range a real one occupies.
 *
 * The offset is what makes "today" and a local midnight correct on a stick that
 * may be carried anywhere; an unset or nonsense value simply means UTC rather
 * than an error, because a stats page is not worth failing over a clock.
 */
function clampTz(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  // getTimezoneOffset() is at most ±14 hours in practice; 16 allows for the
  // odd historical zone without letting a client move a day arbitrarily.
  return Math.max(-16 * 60, Math.min(16 * 60, Math.round(n)));
}

function providerPreference() {
  const pref = store.getSettings().provider;
  if (pref && providers.STREAM_PROVIDERS.some((p) => p.name === pref)) {
    return { only: pref };
  }
  return {};
}

module.exports = { createServer, WEB_DIR, networkUrls };