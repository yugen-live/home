'use strict';
// hianime.js — the source ani-cli itself uses.
//
// ani-cli moved off anidb.app onto hianime.at, and this provider is a faithful
// port of its flow (ani-cli 5.x, SCRAPING section):
//
//   /search?keyword=<q>                       -> <h3 class="film-name"><a href="/<slug>-<id>">
//   /api/theme/episode/list/<animeId>         -> `ep-item` blocks: data-number + data-id
//   /api/theme/episode/servers?episodeId=<id> -> `server-item` blocks: data-type (sub|dub)
//                                                + data-server-name + data-hash
//   <base64 data-hash>                        -> the embed URL
//   <embed> -> window.__P="<base64>"          -> XOR "otaku-embed-v1" -> JSON
//   <JSON>.src                                -> the master m3u8
//
// That last step is why this source is the good one: unlike the mirrors that
// only ever hand back their own framed player, hianime yields a **direct
// playlist**. Zenith's own player drives it, so quality selection, resume and
// next-episode all work, and the subtitles come back as a real WebVTT file.
//
// Two realities of 2026 are handled past that flow, because the embeds the
// server list hands out stopped being one format:
//
//   * the ZokoAnime embed (ani-cli's own target) answers on plain HTTP but its
//     HTTPS front is intercepted on many networks (a middlebox answers the TLS
//     handshake, fetch fails with ERR_SSL_WRONG_VERSION_NUMBER). We try http://
//     as well — and hosts.js remembers what actually worked.
//   * the HD-1 / Vidstream embeds are the MegaPlay player, whose page ships no
//     inline blob at all: its script calls /stream/getSources and decrypts the
//     answer with a key published in its own client script. That unwrap lives in
//     lib/megaplay.js and is shared with the gogoanime provider.
//
// Every direct-stream attempt that fails still leaves us the embed URL itself —
// the same player run by its own site plays in the browser even when our
// server-side probe was refused — so resolve never ends in a dead end.

const { httpRequest, FetchError, decodeEntities } = require('../lib/fetchx');
const megaplay = require('../lib/megaplay');
const hosts = require('../lib/hosts');

// Endpoint overridable via providers/sources.json ("hianimeBase") — the
// escape hatch when ani-cli upstream moves hosts.
const BASE = require('./sources').sourceFor('hianimeBase', 'https://hianime.at');
const UA_REF = `${BASE}/`;
// The obfuscation key from ani-cli: the embed ships base64(json XOR "otaku-embed-v1").
const BLOB_KEY = Buffer.from('otaku-embed-v1', 'utf8');

function hostLabel(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

async function fetchText(url, referer, timeout = 12000) {
  let res;
  try {
    res = await httpRequest(url, { timeout, ...(referer ? { referer } : {}) });
  } catch (err) {
    throw new FetchError(`${hostLabel(url)} unreachable: ${err.message}`, { cause: err });
  }
  if (!res.ok) throw new FetchError(`${hostLabel(url)} HTTP ${res.status}`, { status: res.status });
  return res.text();
}

/** Undo the embed's obfuscation: base64 -> XOR with the rolling key -> JSON text. */
function deobfuscate(b64) {
  const bytes = Buffer.from(String(b64), 'base64');
  const out = Buffer.alloc(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] ^ BLOB_KEY[i % BLOB_KEY.length];
  return out.toString('utf8');
}

// ---------------------------------------------------------------------------
// catalogue

/** The numeric hianime id is the last dash-separated part of the slug. */
function numericId(animeId) {
  return String(animeId || '').split('-').pop();
}

/**
 * `/search?keyword=<q>` -> [{ id, title, poster, subCount, dubCount }].
 * The top-10 sidebar repeats the same card markup, so the page is cut at
 * `id="main-sidebar"` first — exactly what ani-cli does.
 */
async function search(q) {
  const html = await fetchText(`${BASE}/search?keyword=${encodeURIComponent(q)}`);
  const page = html.split('id="main-sidebar"')[0];
  if (/<title>\s*Just a moment/i.test(page)) {
    throw new FetchError(`${hostLabel(BASE)} blocked by Cloudflare`);
  }
  const results = [];
  const seen = new Set();
  // One card per result: the poster carries data-id and the detail block the name.
  const cardRe = /data-id="(\d+)"[\s\S]{0,600}?<h3 class="film-name">\s*<a href="[^"]*?\/([^"/]+)"\s*title="([^"]*)"/gi;
  let m;
  while ((m = cardRe.exec(page))) {
    const [, id, slug, rawTitle] = m;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const blockStart = Math.max(0, m.index - 1200);
    const block = page.slice(blockStart, m.index + 900);
    const img = block.match(/<img[^>]+src="([^"]+)"/i);
    const subCount = block.match(/tick-sub[^>]*>(?:<i[^>]*><\/i>)?\s*(\d+)/i);
    const dubCount = block.match(/tick-dub[^>]*>(?:<i[^>]*><\/i>)?\s*(\d+)/i);
    results.push({
      id: slug,
      animeId: id,
      title: decodeEntities(rawTitle) || slug,
      poster: img ? img[1] : '',
      subCount: subCount ? Number(subCount[1]) : null,
      dubCount: dubCount ? Number(dubCount[1]) : null,
    });
  }
  if (!results.length) throw new FetchError(`${hostLabel(BASE)} has no title for “${q}”`);
  return results.slice(0, 20);
}

/** `/api/theme/episode/list/<id>` -> [{ id, number }] (id is the hianime episode id). */
async function episodes(animeId) {
  const id = numericId(animeId);
  const html = await fetchText(`${BASE}/api/theme/episode/list/${encodeURIComponent(id)}`);
  const flat = html.replace(/\\/g, '').replace(/ep-item/g, '\nep-item');
  const out = [];
  const seen = new Set();
  const re = /data-number="([^"]*)".*?data-id="(\d+)"/g;
  let m;
  while ((m = re.exec(flat))) {
    const number = parseFloat(m[1]);
    if (!Number.isFinite(number)) continue;
    const epId = m[2];
    if (seen.has(number)) continue;
    seen.add(number);
    out.push({ id: epId, number });
  }
  if (!out.length) throw new FetchError(`${hostLabel(BASE)} listed no episodes for ${id}`);
  out.sort((a, b) => a.number - b.number);
  return out;
}

// ---------------------------------------------------------------------------
// playback

/** Server list for one episode -> [{ type, name, hash }] */
async function servers(episodeId) {
  const html = await fetchText(`${BASE}/api/theme/episode/servers?episodeId=${encodeURIComponent(episodeId)}`);
  const flat = html.replace(/\\"/g, '"').replace(/server-item/g, '\nserver-item');
  const out = [];
  for (const line of flat.split('\n')) {
    const type = line.match(/data-type="([^"]+)"/);
    const name = line.match(/data-server-name="([^"]+)"/);
    const hash = line.match(/data-hash="([^"]+)"/);
    if (!name || !hash) continue;
    out.push({ type: (type ? type[1] : '').toLowerCase(), name: name[1], hash: hash[1] });
  }
  return out;
}

/**
 * The embed page for one server hash.
 *
 * ZokoAnime's HTTPS front is intercepted on filtered networks while plain HTTP
 * still answers, so a TLS handshake failure is retried over http:// before the
 * server is given up on. `downgraded` marks the answer so the caller can prefer
 * an https result elsewhere in the same server list.
 */
async function fetchEmbedPage(embedUrl) {
  const attempts = [embedUrl];
  if (/^https:\/\//i.test(embedUrl)) attempts.push(embedUrl.replace(/^https:/i, 'http:'));
  let lastErr = null;
  for (const url of attempts) {
    try {
      const res = await httpRequest(url, { timeout: 12000, referer: `${BASE}/` });
      if (!res.ok) {
        lastErr = new FetchError(`${hostLabel(url)} HTTP ${res.status}`, { status: res.status });
        continue;
      }
      return { html: await res.text(), url, downgraded: url !== embedUrl };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new FetchError(`${hostLabel(embedUrl)} unreachable`);
}

/**
 * Does this embed page look like it can actually play something? A network
 * filter's block page answers HTTP 200 with a plausible body, so the fallback
 * pool is ranked by this: a page that carries a player outranks one that does
 * not, and a MegaPlay page outranks other players (its own scripts can still
 * reach its CDNs from the browser even when our server-side probe was refused).
 */
function playerRank(html, url) {
  const text = String(html || '');
  const playerish =
    /data-id="\d+"|getSources|megaplay-player|window\.__P|<video\b|jw-player|hls\.js/i.test(text);
  if (!playerish) return 1;
  return megaplay.isMegaplay(url) ? 3 : 2;
}

/**
 * Turn a server's `data-hash` into an embed URL, then into its playlist.
 *
 * Returns a stream object when a direct playlist was unwrapped, or
 * `{ embedFallback, html, reason }` when only the player *page* could be
 * salvaged (its own scripts may still play in the browser), or null when the
 * hash is not a URL at all. Throws when the embed page never answered.
 */
async function unwrapEmbed(hash) {
  let embedUrl;
  try {
    embedUrl = Buffer.from(String(hash), 'base64').toString('utf8').trim();
  } catch {
    return null;
  }
  if (!/^https?:\/\//i.test(embedUrl)) return null;

  const { html, url: pageUrl } = await fetchEmbedPage(embedUrl);
  const malId = (pageUrl.match(/\/mal\/(\d+)\//) || [])[1] || null;
  const asEmbed = (reason) => ({
    embedFallback: {
      url: pageUrl,
      referer: `${BASE}/`,
      embed: true,
      playerName: hostLabel(pageUrl),
      malId,
      unverified: true,
    },
    html,
    reason,
  });

  // The MegaPlay player (HD-1 / Vidstream-2) ships no inline blob; its script
  // pulls the source from getSources and decrypts it client-side.
  if (megaplay.isMegaplay(embedUrl)) {
    const direct = await megaplay.direct(embedUrl, html);
    if (direct) {
      return {
        url: direct.url,
        referer: direct.referer,
        playerName: hostLabel(embedUrl),
        malId,
        tracks: direct.tracks,
        intros: direct.intros,
        outro: direct.outro,
      };
    }
    return asEmbed('its CDN did not verify from this machine — framing the player instead');
  }

  const blob = html.match(/window\.__P="([^"]*)"/);
  if (!blob) return asEmbed('no direct stream — framing the player instead');
  let config;
  try {
    config = JSON.parse(deobfuscate(blob[1]));
  } catch {
    return asEmbed('unreadable player config — framing the player instead');
  }
  const url = config && config.src;
  if (!url || !/\.m3u8/i.test(url)) {
    return asEmbed('no playlist in the player config — framing the player instead');
  }

  // The stream host wants the embed site as its referer.
  const referer = embedUrl.replace(/^(https?:\/\/[^/]*).*/, '$1/');
  const subtitles = (config.subtitles || [])
    .filter((t) => t && t.src && !/thumbnails/i.test(t.kind || ''))
    .map((t) => ({ url: t.src, label: t.label || 'English', lang: t.lang || 'en', default: Boolean(t.default) }));

  return {
    url,
    referer,
    playerName: hostLabel(embedUrl),
    malId,
    tracks: subtitles,
    intros: config.skip && config.skip.intro ? config.skip.intro : null,
    outro: config.skip && config.skip.outro ? config.skip.outro : null,
  };
}

/** One episode id set — what the player gets back per attempt. */
function serverLabelsFor(list, want) {
  const same = list.filter((s) => s.type === want);
  // ani-cli only understands the ZokoAnime embed, so prefer it; anything else
  // is still attempted afterwards in case it happens to speak the same player.
  return [...same].sort((a, b) => (/^zokoanime$/i.test(a.name) ? -1 : 0) - (/^zokoanime$/i.test(b.name) ? -1 : 0));
}

/**
 * Resolve an episode to a direct playlist.
 * lang: 'sub' (Japanese audio + subtitles) | 'dub' (English audio).
 */
async function resolve(episodeId, lang = 'sub') {
  const want = lang === 'dub' || lang === 'eng' ? 'dub' : 'sub';
  const list = await servers(episodeId);
  if (!list.length) throw new FetchError('hianime listed no servers for this episode');

  const attempts = serverLabelsFor(list, want);
  const errors = [];
  let embedFallback = null; // { stream, rank }
  const considerEmbed = (stream, html) => {
    const rank = playerRank(html, stream.url);
    if (!embedFallback || rank > embedFallback.rank) embedFallback = { stream, rank };
  };
  const hashToUrl = (hash) => {
    try {
      return Buffer.from(String(hash), 'base64').toString('utf8').trim();
    } catch {
      return '';
    }
  };

  for (const server of attempts) {
    const embedUrl = hashToUrl(server.hash);
    if (!/^https?:\/\//i.test(embedUrl)) {
      errors.push(`${server.name}: unknown server entry`);
      continue;
    }
    try {
      const unwrapped = await unwrapEmbed(server.hash);
      if (!unwrapped) {
        errors.push(`${server.name}: unknown server entry`);
        continue;
      }
      if (unwrapped.embedFallback) {
        considerEmbed(unwrapped.embedFallback, unwrapped.html);
        errors.push(`${server.name}: ${unwrapped.reason}`);
        continue;
      }
      return { ...unwrapped, serverName: server.name };
    } catch (err) {
      // The page may still be reachable (or its block page answered): keep the
      // best page for the fallback pool before moving on.
      errors.push(`${server.name}: ${err.message}`);
      // The page may still have answered (or its block page did): keep the best
      // page for the fallback pool before moving on — but never re-fetch a host
      // the network itself just refused, which would only pile timeouts up.
      if (hosts.isBad(embedUrl)) continue;
      try {
        const { html, url: pageUrl } = await fetchEmbedPage(embedUrl);
        considerEmbed(
          {
            url: pageUrl,
            referer: `${BASE}/`,
            embed: true,
            playerName: hostLabel(pageUrl),
            malId: (pageUrl.match(/\/mal\/(\d+)\//) || [])[1] || null,
            unverified: true,
          },
          html
        );
      } catch {
        /* the page never answered; nothing to fall back to */
      }
    }
  }

  // Asked for a track this episode doesn't have — say which one it does.
  const kinds = [...new Set(list.map((s) => s.type).filter(Boolean))];
  const fail = (message) => {
    const err = new FetchError(message);
    if (embedFallback) err.embedFallback = embedFallback.stream;
    throw err;
  };
  if (!attempts.length) {
    fail(kindMessage(want, kinds) + ` (server list has only ${kinds.join(', ') || 'nothing'})`);
  }
  fail(`no playable stream (${errors.join(' | ')})`);
}

function kindMessage(want, kinds) {
  return want === 'dub'
    ? `No English dub for this episode${kinds.includes('sub') ? ' — subtitled track only' : ''}`
    : `No subtitled track for this episode${kinds.includes('dub') ? ' — English dub only' : ''}`;
}

/** Does this episode have an English dub? (drives the Dub button in the UI) */
async function dubAvailable(episodeId) {
  try {
    const list = await servers(episodeId);
    return list.some((s) => s.type === 'dub');
  } catch {
    return false;
  }
}

async function status() {
  try {
    const res = await httpRequest(`${BASE}/search?keyword=frieren`, { timeout: 9000, referer: UA_REF });
    if (!res.ok) return { ok: false, detail: `${hostLabel(BASE)} HTTP ${res.status}` };
    const html = await res.text();
    if (/<title>\s*Just a moment/i.test(html)) return { ok: false, detail: `${hostLabel(BASE)} blocked by Cloudflare` };
    if (!/class="film-name"/.test(html)) {
      return { ok: false, detail: `${hostLabel(BASE)} search is not returning titles` };
    }
    return { ok: true, detail: `online (ani-cli source)` };
  } catch (err) {
    return { ok: false, detail: `${hostLabel(BASE)}: ${err.message}` };
  }
}

module.exports = {
  name: 'hianime',
  label: 'ani-cli (hianime.at)',
  BASE,
  search,
  episodes,
  resolve,
  servers,
  dubAvailable,
  unwrapEmbed,
  deobfuscate,
  numericId,
  status,
};
