'use strict';
// anineko.js — provider for anineko.to, a modern index of the big anime
// libraries (naruto, one piece, seasonal shows — the long tail the smaller
// mirrors miss).
//
//   /browser?keyword=<q>          -> HTML result cards, one per title
//   /watch/<slug>                 -> every episode as /watch/<slug>/ep-<n>
//   /watch/<slug>/ep-<n>          -> language tabs (hsub / sub / dub) and the
//                                    per-language server list, each server an
//                                    embed URL in `data-video`
//
// Unlike anidb, the dub is a first-class thing here: the episode page lists a
// separate DUB tab with its own servers, so Zenith can offer a real English
// dub audio track instead of guessing.
//
// Every embed host is verified before it is handed to the player. Several of
// these hosts are region/network dependent, and a dead one must never stop the
// source layer from falling through to the next provider.

const { httpRequest, FetchError, decodeEntities } = require('../lib/fetchx');
const hosts = require('../lib/hosts');

const HOSTS = ['https://anineko.to'];
const PRIMARY = HOSTS[0];
const UA_REF = `${PRIMARY}/`;

function hostLabel(base) {
  return base.replace(/^https?:\/\//, '');
}

/** Host shell of a full URL (queries, paths and all). */
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

/**
 * The site sits in front of its own database. When that database goes away
 * every route answers HTTP 200 with a Phalcon/PDO stack trace, so a status-code
 * check alone calls the site "up" while every search returns nothing. Detect it
 * once here and the whole provider fails fast and honestly.
 */
function backendDown(html) {
  if (!html || html.length > 6000) return false;
  return /SQLSTATE\[|PDO->__construct|Connection refused|Fatal error:|Whoops, looks like something went wrong/i.test(
    html
  );
}

const DOWN_DETAIL = 'anineko.to backend is down (its database is refusing connections)';

async function fetchPage(url, referer = UA_REF) {
  let res;
  try {
    res = await httpRequest(url, { timeout: 12000, referer });
  } catch (err) {
    throw new FetchError(`${hostOf(url)} unreachable: ${err.message}`, { cause: err });
  }
  if (!res.ok) throw new FetchError(`${hostOf(url)} HTTP ${res.status}`, { status: res.status });
  const html = await res.text();
  if (backendDown(html)) throw new FetchError(DOWN_DETAIL);
  return html;
}

async function firstHost(fn, what) {
  const errors = [];
  let last = null;
  for (const base of HOSTS) {
    try {
      return await fn(base);
    } catch (err) {
      last = err;
      errors.push(err.message);
    }
  }
  // A resolve failure carries `embedFallback`: a player page that answered and
  // is the only thing we can hand the client. Rethrowing the original error
  // keeps it, so the provider chain can fall back to framing that page instead
  // of reporting "no source" and leaving the user with a dead end.
  if (last && last.embedFallback) throw last;
  const err = new FetchError(`${what} failed: ${errors.join(' | ') || 'no host'}`);
  err.errors = errors;
  throw err;
}

// ---------------------------------------------------------------------------
// catalogue

/** `/browser?keyword=<q>` -> [{ id: '/watch/<slug>', title, poster }] */
function search(q) {
  return firstHost(async (base) => {
    const html = await fetchPage(`${base}/browser?keyword=${encodeURIComponent(q)}`);
    const results = [];
    const seen = new Set();
    const cardRe = /<article[^>]*class="[^"]*nv-anime-card[^"]*"[\s\S]*?<\/article>/gi;
    let m;
    while ((m = cardRe.exec(html))) {
      const block = m[0];
      const link = block.match(/href="(\/watch\/[^"?#]+)"/i);
      if (!link) continue;
      const id = link[1].replace(/\/$/, '');
      if (seen.has(id)) continue;
      const img = block.match(/<img[^>]+src="([^"]+)"/i);
      const alt = block.match(/<img[^>]+alt="([^"]*)"/i);
      const heading = block.match(/<h3[^>]*>[\s\S]*?>([^<]{2,})</i);
      const title = decodeEntities(
        (alt ? alt[1] : '') || (heading ? heading[1] : '') || id.split('/').pop().replace(/-/g, ' ')
      );
      if (!title) continue;
      seen.add(id);
      results.push({ id, title, poster: img ? img[1] : '' });
    }
    if (results.length === 0) {
      throw new FetchError(`${hostLabel(base)}: search returned no titles`);
    }
    return results.slice(0, 20);
  }, 'anineko search');
}

/** `/watch/<slug>` -> [{ id: '/watch/<slug>/ep-<n>', number, lang: 'sub' }] */
function episodes(animePath) {
  return firstHost(async (base) => {
    const html = await fetchPage(`${base}${animePath}`);
    const out = [];
    const seen = new Set();
    const re = /href="(\/watch\/[^"?#]+\/ep-(\d+))"/gi;
    let m;
    while ((m = re.exec(html))) {
      const id = m[1];
      const number = parseInt(m[2], 10);
      if (!number || seen.has(number)) continue;
      seen.add(number);
      out.push({ id, number, lang: 'sub' });
    }
    if (out.length === 0) {
      // single-episode page reached directly
      const one = animePath.match(/\/ep-(\d+)$/);
      if (one) return [{ id: animePath, number: parseInt(one[1], 10), lang: 'sub' }];
      throw new FetchError(`${hostLabel(base)}: series page listed no episodes`);
    }
    out.sort((a, b) => a.number - b.number);
    return out;
  }, 'anineko episodes');
}

/** Language tabs present on one episode page -> ['hsub','sub','dub'] */
function languages(episodeId) {
  return firstHost(async (base) => {
    const html = await fetchPage(`${base}${episodeId}`);
    return parseLanguages(html);
  }, 'anineko languages');
}

function parseLanguages(html) {
  const langs = [];
  const re = /<button[^>]*class="[^"]*nv-server-tab[^"]*"[^>]*data-id="([^"]+)"/gi;
  let m;
  while ((m = re.exec(html))) {
    const id = m[1].toLowerCase();
    if (!langs.includes(id)) langs.push(id);
  }
  return langs;
}

/**
 * Does this title ship an English dub at all? Accepts either a series path
 * (`/watch/naruto`) or an episode path (`/watch/naruto/ep-1`) and checks the
 * first episode, where the language tabs live.
 */
async function dubAvailable(path) {
  try {
    const seriesPath = String(path).replace(/\/ep-\d+\/?$/, '');
    const langs = await languages(`${seriesPath}/ep-1`);
    return langs.includes('dub');
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// playback

/**
 * Episode page -> playable source.
 * lang: 'sub' (Japanese audio + subtitles) | 'dub' (English audio).
 * Prefers a raw m3u8 (Zenith's own player) and falls back to the host's embed
 * player, which is verified to answer before it is returned.
 */
function resolve(episodeId, lang = 'sub') {
  return firstHost(async (base) => {
    const html = await fetchPage(`${base}${episodeId}`);
    const langs = parseLanguages(html);
    const wantDub = lang === 'dub' || lang === 'eng';
    const accepted = wantDub ? ['dub'] : ['sub', 'hsub'];
    const available = accepted.filter((l) => langs.includes(l));
    const pool = available.length ? available : langs.filter((l) => !wantDub === (l !== 'dub'));

    // map tab_<n> -> language id so each server button knows its track
    const tabLang = {};
    const tabRe = /<button[^>]*class="([^"]*)"[^>]*data-id="([^"]+)"[^>]*>/gi;
    let tm;
    while ((tm = tabRe.exec(html))) {
      const tab = tm[1].match(/\btab_(\d+)\b/);
      if (tab && /nv-server-tab/.test(tm[1])) tabLang[`tab_${tab[1]}`] = tm[2].toLowerCase();
    }

    const servers = [];
    const srvRe = /<button[^>]*class="[^"]*server-video[^"]*"[^>]*data-video="([^"]+)"[^>]*data-tab="([^"]+)"/gi;
    let sm;
    while ((sm = srvRe.exec(html))) {
      servers.push({ url: decodeEntities(sm[1]), lang: tabLang[sm[2]] || '' });
    }
    // some themes put data-tab before data-video
    const srvRe2 = /<button[^>]*class="[^"]*server-video[^"]*"[^>]*data-tab="([^"]+)"[^>]*data-video="([^"]+)"/gi;
    while ((sm = srvRe2.exec(html))) {
      const entry = { url: decodeEntities(sm[2]), lang: tabLang[sm[1]] || '' };
      if (!servers.some((s) => s.url === entry.url)) servers.push(entry);
    }

    const ordered = pool.length
      ? servers.filter((s) => pool.includes(s.lang) || !s.lang)
      : servers;
    if (ordered.length === 0) {
      throw new FetchError(
        wantDub
          ? `No English dub servers for this episode (available: ${langs.join(', ') || 'sub only'})`
          : 'No subtitle servers listed for this episode'
      );
    }

    // Each server is checked for a *real* stream: several hosts hand out an
    // m3u8 whose segments belong to a CDN that refuses anyone but their own
    // player ("domain forbidden"), and others are blocked by the local network.
    // Only a stream we could actually pull is offered as a direct play; a
    // player page that answered is kept as a last-resort embed instead.
    const errors = [];
    let embedFallback = null;
    const candidates = ordered.slice(0, 6);

    // Ask every server for its page at once. Doing this one at a time was the
    // bulk of a ~30-second wait: each dead or origin-locked host cost a fetch
    // plus a three-request stream check before the next one was even tried.
    const pages = await Promise.all(
      candidates.map(async (server) => {
        const label = hostOf(server.url);
        if (hosts.isBad(server.url)) {
          return { server, label, error: `${label}: blocked on this network` };
        }
        try {
          const res = await httpRequest(server.url, { timeout: 5000, referer: `${base}${episodeId}` });
          if (!res.ok) return { server, label, error: `${label} HTTP ${res.status}` };
          return { server, label, page: await res.text() };
        } catch (err) {
          const c = hosts.noteResult(server.url, err);
          return { server, label, error: `${label}: ${c.detail}` };
        }
      })
    );

    const directCandidates = [];
    for (const entry of pages) {
      if (entry.error) {
        errors.push(entry.error);
        continue;
      }
      if (!embedFallback) {
        embedFallback = {
          url: entry.server.url,
          referer: `${base}${episodeId}`,
          embed: true,
          playerName: entry.label,
          unverified: true,
        };
      }
      const direct = extractM3u8(entry.page);
      if (direct && !hosts.isBad(direct)) directCandidates.push({ ...entry, direct });
    }

    // Verify the promising ones concurrently — but never let a slow CDN hold the
    // page hostage. If none proves playable within the deadline we take the
    // player page we already have and let its own player do the work.
    if (directCandidates.length) {
      const checks = await Promise.race([
        Promise.all(
          directCandidates.map(async (entry) => ({
            entry,
            check: await streamPlayable(entry.direct, entry.server.url),
          }))
        ),
        new Promise((resolve) => setTimeout(() => resolve(null), 1200)),
      ]);
      if (checks) {
        for (const { entry, check } of checks) {
          if (check.ok) {
            return { url: entry.direct, referer: entry.server.url, playerName: entry.label, recoveredFrom: 'player host' };
          }
          errors.push(`${entry.label}: ${check.why}`);
        }
      } else {
        errors.push('stream check timed out — using the player page instead');
      }
    }

    if (embedFallback) {
      const err = new FetchError(
        `No stream aniNeko could hand us plays from this network (${errors.join(' | ')})`
      );
      err.embedFallback = embedFallback;
      throw err;
    }
    throw new FetchError(`every server for this episode failed (${errors.join(' | ')})`);
  }, 'anineko resolve');
}

/**
 * Follow a playlist far enough to prove a segment really downloads: master ->
 * first variant -> ranged request for the first segment.
 */
async function streamPlayable(m3u8Url, referer) {
  try {
    const master = await httpRequest(m3u8Url, { timeout: 10000, referer });
    if (!master.ok) return { ok: false, why: `playlist HTTP ${master.status}` };
    let text = await master.text();
    if (!/^#EXTM3U/.test(text.trim())) return { ok: false, why: 'not a playlist' };

    let mediaUrl = m3u8Url;
    const variant = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
    if (!variant) return { ok: false, why: 'empty playlist' };
    mediaUrl = new URL(variant.trim(), m3u8Url).toString();
    const media = await httpRequest(mediaUrl, { timeout: 10000, referer });
    if (!media.ok) return { ok: false, why: `variant HTTP ${media.status}` };
    text = await media.text();

    const seg = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
    if (!seg) return { ok: false, why: 'no segments' };
    const segUrl = new URL(seg.trim(), mediaUrl).toString();
    const probe = await httpRequest(segUrl, {
      timeout: 10000,
      referer,
      headers: { Range: 'bytes=0-2047' },
    });
    if (!probe.ok) {
      const body = (await probe.text()).slice(0, 80).replace(/\s+/g, ' ');
      hosts.markBad(segUrl, { reason: 'cdn', detail: `segments refused (${body || probe.status})` });
      return { ok: false, why: `segments refused (${body || `HTTP ${probe.status}`})` };
    }
    const buf = await probe.buffer();
    if (!buf.length) return { ok: false, why: 'empty segment' };
    // Banner/ad playlists hand out images instead of video chunks.
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { ok: false, why: 'playlist is an ad reel, not video' };
    }
    hosts.markGood(segUrl);
    return { ok: true };
  } catch (err) {
    const c = hosts.noteResult(m3u8Url, err);
    return { ok: false, why: c.detail };
  }
}

function extractM3u8(html) {
  const patterns = [
    /file\s*:\s*'([^']+\.m3u8[^']*)'/,
    /file\s*:\s*"([^"]+\.m3u8[^"]*)"/,
    /["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/,
    /(?:source|url|src)\s*[:=]\s*["']([^"']+\.m3u8[^"']*)["']/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return m[1].replace(/\\\//g, '/');
  }
  return null;
}

async function status() {
  try {
    const res = await httpRequest(`${PRIMARY}/browser?keyword=frieren`, {
      timeout: 8000,
      referer: UA_REF,
    });
    if (!res.ok) return { ok: false, detail: `anineko.to HTTP ${res.status}` };
    const html = await res.text();
    if (backendDown(html)) return { ok: false, detail: DOWN_DETAIL };
    if (!/\/watch\//.test(html)) return { ok: false, detail: 'anineko.to search returned nothing' };
    return { ok: true, detail: 'online (anineko.to)' };
  } catch (err) {
    return { ok: false, detail: `anineko.to: ${err.message}` };
  }
}

module.exports = {
  name: 'anineko',
  label: 'aniNeko',
  BASE: PRIMARY,
  HOSTS,
  search,
  episodes,
  languages,
  dubAvailable,
  resolve,
  streamPlayable,
  parseLanguages,
  status,
};
