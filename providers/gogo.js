'use strict';
// gogo.js — provider for the gogoanime network.
//
// Two live builds are served from the same codebase, and this provider uses
// whichever one answers:
//
//   gogoanime.or.at — the full catalogue (Naruto, One Piece, seasonal shows) and
//                     a search that actually matches. Preferred.
//   gogoanime.fi    — the trimmed mirror that was the only one left standing
//                     earlier; it keeps working as a fallback.
//
// Both expose the same surface:
//
//   /?s=<q>                                  -> <article class="bs"> result cards
//   /series/<slug>/  (or.at: /anime/<slug>/) -> every episode as
//                                               /<slug>-episode-<n>/ (or
//                                               /<slug>-dub-episode-<n>/)
//   /<slug>-episode-<n>/                     -> player iframes, plus a base64
//                                               mirror list of alternate servers
//
// Playback reaches the network's player host (megaplay.buzz). Depending on the
// mirror that is one or two hops away — or.at serves `newplayer.php?…
// &category=<sub|dub>`, which itself frames
// `/stream/s-2/<id>/<sub|dub>`; .fi frames the stream URL directly. Both carry
// the audio track in the URL, so a requested dub is a genuinely different
// stream rather than a label, and this provider rewrites the track segment
// before asking.
//
// Where the player host exposes its own source, we unwrap it into a direct
// playlist (ours to control: quality menu, resume). Where the CDN refuses us
// (they fingerprint TLS and lock segments to their own origin) the verified
// player page is handed over as an embed instead — never a dead end.

const { httpRequest, FetchError, decodeEntities } = require('../lib/fetchx');
const hosts = require('../lib/hosts');

// Preference order: the full-catalogue mirror first. Both builds answer HTTP 200
// even for slugs they do not have (they serve the homepage instead), so the
// order is fixed rather than "whatever answered last" — otherwise one stray
// response from the trimmed mirror would pin every later lookup to a catalogue
// that lacks half the shows.
// Mirror list extendable via providers/sources.json ("gogoMirrors") — extra
// mirrors are tried before the baked-in ones.
const MIRRORS = require('./sources').mirrorList('gogoMirrors', ['https://gogoanime.or.at', 'https://gogoanime.fi']);
let activeMirror = null; // last mirror that served a page (reported in status)

// ---------------------------------------------------------------------------
// Player-host unwrapping (megaplay).
//
// The player host ships no inline source: its script calls
// /stream/getSources?id=<fileId>&s=<cdn> and decrypts the answer with a key
// published in its own client script. The whole flow — decryption, the CDN
// variant walk, the ad-playlist filter, the reachability check — lives in
// lib/megaplay.js and is shared with the hianime provider, whose HD-1 /
// Vidstream embeds are the same player.

const megaplay = require('../lib/megaplay');

const isMegaplay = megaplay.isMegaplay;
const looksLikeAdPlaylist = megaplay.looksLikeAdPlaylist;

/**
 * Ask the player host for its real playlist and return the first CDN variant
 * whose playlist is genuine video *and* reachable from here.
 */
async function megaplayDirect(playerUrl, playerHtml) {
  return megaplay.direct(playerUrl, playerHtml);
}

function hostLabel(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

// ---------------------------------------------------------------------------
// mirror-aware fetching

async function fetchFrom(base, path, referer = `${base}/`) {
  const url = path.startsWith('http') ? path : `${base}${path}`;
  let res;
  try {
    res = await httpRequest(url, { timeout: 12000, referer });
  } catch (err) {
    throw new FetchError(`${hostLabel(url)} unreachable: ${err.message}`, { cause: err });
  }
  if (!res.ok) throw new FetchError(`${hostLabel(url)} HTTP ${res.status} for ${path}`, { status: res.status });
  return res.text();
}

/**
 * Fetch a path from the first mirror that really serves it.
 *
 * `verify` is what makes the fallback meaningful: a mirror that answers 200 with
 * its homepage for a slug it does not have is rejected, so the next mirror gets
 * a turn instead of the caller silently reading the wrong page.
 */
async function getPage(path, { referer, verify } = {}) {
  const errors = [];
  for (const base of MIRRORS) {
    try {
      const html = await fetchFrom(base, path, referer || `${base}/`);
      if (verify && !verify(html, base)) {
        errors.push(`${hostLabel(base)}: does not serve ${path}`);
        continue;
      }
      activeMirror = base;
      return { html, base };
    } catch (err) {
      errors.push(`${hostLabel(base)}: ${err.message}`);
    }
  }
  const err = new FetchError(`no gogoanime mirror served ${path} (${errors.join(' | ')})`);
  err.errors = errors;
  throw err;
}

/** The slug a series path addresses, whatever prefix the mirror uses. */
function slugOf(seriesPath) {
  return String(seriesPath)
    .replace(/^\/(?:series|anime)\//, '')
    .replace(/\/$/, '')
    .split('/')[0];
}

/** Does this page really belong to `slug`? */
function isSeriesPage(html, slug) {
  if (!slug) return true;
  return new RegExp(`/${slug}-(?:dub-)?episode-\\d`, 'i').test(html) || html.includes(`/${slug}/`);
}

// ---------------------------------------------------------------------------
// catalogue

/** `?s=<q>` -> [{ id: '/series/<slug>/', title, poster }] */
async function search(q) {
  const { html, base } = await getPage(`/?s=${encodeURIComponent(q)}`, {
    verify: (h) => /<article[^>]*class="[^"]*\bbs\b/i.test(h) || /listupd|Search '/i.test(h),
  });
  const results = parseSearchCards(html, base);
  if (results.length === 0) {
    // Distinguish "the site blocked us" from "this title isn't in their
    // catalogue". A search that actually ran still renders its heading
    // (`Search 'x'`) plus a `Not Found` block — that is an honest miss, and the
    // caller should try its next query instead of declaring the mirror down.
    if (/Checking your browser|Just a moment|Directory Index|kw-click/i.test(html)) {
      throw new FetchError(`${hostLabel(base)} blocked`);
    }
    if (/listupd|<h1>\s*<span>\s*Search/i.test(html)) {
      throw new FetchError(`${hostLabel(base)} has no title for “${q}”`);
    }
    throw new FetchError(`${hostLabel(base)}: search returned no cards`);
  }
  return results.slice(0, 20);
}

/** Result cards on a search/listing page -> [{ id, title, poster }] */
function parseSearchCards(html, base) {
  const results = [];
  const seen = new Set();
  const cardRe = /<article[^>]*class="[^"]*\bbs\b[^"]*"[\s\S]*?<\/article>/gi;
  let m;
  while ((m = cardRe.exec(html))) {
    const block = m[0];
    const link = block.match(/href="(https?:\/\/[^"]*\/(?:series|anime)\/[^"]+?)"/i);
    if (!link) continue;
    const url = link[1];
    if (seen.has(url)) continue;
    const titleAttr = block.match(/title="([^"]+)"/i);
    const headline = block.match(/itemprop="headline"[^>]*>([^<]+)</i);
    const img = block.match(/<img[^>]+src="([^"]+)"/i);
    const title = decodeEntities((titleAttr ? titleAttr[1] : '') || (headline ? headline[1] : ''));
    if (!title) continue;
    seen.add(url);
    results.push({
      id: url.startsWith(base) ? url.slice(base.length) : url,
      title,
      poster: img ? img[1] : '',
    });
  }
  return results;
}

/** `Frieren: Beyond Journey's End` -> `frieren-beyond-journeys-end` */
function slugify(title) {
  return String(title || '')
    .normalize('NFKD')
    .replace(/[\u2018\u2019\u02bc]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

/**
 * Try to reach a series page straight from a title, for titles the site's search
 * does not index but does host. Slug guesses are cheap (one request each) and a
 * hit is confirmed by the page actually listing episodes of that series.
 */
async function probeTitle(title) {
  const base = slugify(title);
  if (!base) return null;
  const variants = [base];
  const noSeason = base
    .replace(/-\d+(?:st|nd|rd|th)?-season$/, '')
    .replace(/-season-\d+$/, '')
    .replace(/-part-\d+$/, '');
  if (noSeason && noSeason !== base) variants.push(noSeason);
  const head = base.split('-').slice(0, 4).join('-');
  if (head && !variants.includes(head)) variants.push(head);

  for (const slug of variants) {
    // The two builds disagree on the path prefix: /series/ on gogoanime.fi,
    // /anime/ on gogoanime.or.at.
    for (const prefix of ['/anime/', '/series/']) {
      const path = `${prefix}${slug}/`;
      let page;
      try {
        // A slug we guessed that the mirror does not host comes back as the
        // homepage, so only a page that really lists this series counts.
        page = await getPage(path, { verify: (h) => isSeriesPage(h, slug) });
      } catch {
        continue;
      }
      const { html, base: mirror } = page;
      const heading = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
      const name = heading ? decodeEntities(heading[1].replace(/<[^>]+>/g, '')).trim() : '';
      if (!name) continue;
      const img = html.match(/<img[^>]+src="([^"]+)"[^>]*alt=/i) || html.match(/<img[^>]+src="([^"]+)"/i);
      return { id: path, title: name, poster: img ? img[1] : '', mirror };
    }
  }
  return null;
}

/**
 * `/series/<slug>/` -> episode entries.
 *
 * One entry per episode number. `lang` is only set when the mirror lists a
 * separate page for each audio track (then both are kept, so playback can pick
 * the requested one without touching the player). Mirrors that serve one page
 * per episode leave `lang` unset — the track is chosen on the player instead.
 */
async function episodes(seriesPath) {
  // These pages carry a "recently updated" rail listing episodes of *other*
  // shows, so the listing is scoped to this series' own slug. Without that a
  // Frieren page happily reports One Piece Heroines as episode 1.
  const slug = slugOf(seriesPath);
  const { html, base } = await getPage(seriesPath, { verify: (h) => isSeriesPage(h, slug) });
  const all = [];
  const re = /href="(https?:\/\/[^"]*?-episode-(\d+)[^"?]*?)(?:[?"])/gi;
  let m;
  while ((m = re.exec(html))) {
    const url = m[1];
    const number = parseInt(m[2], 10);
    if (!number || Number.isNaN(number)) continue;
    const id = url.startsWith(base) ? url.slice(base.length) : url;
    all.push({ id, url, number });
  }
  const own = all.filter((e) => e.id.startsWith(`/${slug}-`));
  // If slug scoping matched nothing the page must name its episodes differently;
  // keep the whole list rather than claiming the series has no episodes.
  const source = own.length ? own : all;

  const byNumber = new Map();
  for (const entry of source) {
    const isDub = /dubbed|-dub-episode-/i.test(entry.url);
    const slot = byNumber.get(entry.number) || {};
    if (isDub) {
      if (!slot.dub) slot.dub = entry.id;
    } else if (!slot.sub) {
      slot.sub = entry.id;
    }
    byNumber.set(entry.number, slot);
  }

  const out = [];
  for (const [number, slot] of [...byNumber.entries()].sort((a, b) => a[0] - b[0])) {
    if (slot.sub && slot.dub) {
      out.push({ id: slot.sub, number, lang: 'sub' });
      out.push({ id: slot.dub, number, lang: 'dub' });
    } else {
      out.push({ id: slot.sub || slot.dub, number });
    }
  }
  if (out.length === 0) throw new FetchError('gogoanime series page listed no episodes');
  return out;
}

/**
 * Languages a series offers -> ['sub'] or ['sub','dub'].
 *
 * Subtitles are always offered: every episode page carries a subtitled track
 * (the player takes the track as a URL segment). A dub is only claimed when the
 * listing actually holds dubbed episodes.
 */
async function languages(seriesPath) {
  const slug = slugOf(seriesPath);
  const { html } = await getPage(seriesPath, { verify: (h) => isSeriesPage(h, slug) });
  // Look at this series' own episode links only, so a dubbed show in the
  // sidebar cannot claim a dub for this title. The slug may itself end in "-dub"
  // (or.at names the dubbed listing that way), which is a dub all by itself.
  const base = slug.replace(/-(?:dub|dubbed)$/i, '');
  let dub = /-dub$|-dubbed$/i.test(slug);
  if (!dub && base) {
    const re = new RegExp(`href="([^"]*?${escapeRegex(base)}[^"]*?-episode-\\d[^"]*?)"`, 'gi');
    let m;
    while ((m = re.exec(html))) {
      if (/dubbed|-dub-episode-/i.test(m[1])) {
        dub = true;
        break;
      }
    }
  }
  return dub ? ['sub', 'dub'] : ['sub'];
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// playback

/** Every player candidate on an episode page: direct iframes + base64 mirrors. */
function playerCandidates(html) {
  const urls = [];
  const push = (u) => {
    const url = decodeEntities(String(u || '').trim());
    if (!url || urls.includes(url)) return;
    urls.push(url);
  };
  const iframeRe = /<iframe[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = iframeRe.exec(html))) push(m[1]);
  const optRe = /<option[^>]*value="([^"]+)"[^>]*data-index="\d+"[^>]*>/gi;
  while ((m = optRe.exec(html))) {
    try {
      const decoded = Buffer.from(m[1], 'base64').toString('utf8');
      const inner = decoded.match(/src=["']([^"']+)["']/i);
      if (inner) push(inner[1]);
    } catch {
      /* not a base64 mirror entry */
    }
  }
  return urls;
}

/** Ask a player URL for a specific audio track. */
function trackUrl(url, lang) {
  const want = lang === 'dub' ? 'dub' : 'sub';
  let out = String(url);
  // gogoanime.or.at's own player takes the track as a query parameter.
  if (/[?&]category=(sub|dub)/i.test(out)) out = out.replace(/([?&]category=)(sub|dub)/i, `$1${want}`);
  // The stream URL itself carries it as a path segment: /stream/s-2/<id>/sub
  if (/\/stream\/[^/]+\/[^/]+\/(sub|dub)/i.test(out)) out = out.replace(/\/(sub|dub)(\?|$)/i, `/${want}$2`);
  return out;
}

/** Is this URL asking for the English dub track? */
function isDubTrack(url) {
  return /[?&]category=dub(?![a-z])/i.test(url) || /\/stream\/[^/]+\/[^/]+\/dub(?![a-z])/i.test(url);
}

/**
 * Verify a player URL answers with something that can actually play.
 *
 * These hosts rotate between several player domains carrying the same software,
 * and an unavailable file comes back as a friendly "not found" page with
 * HTTP 200 — so the answer is judged by what it *contains*: either a player
 * itself, or a page that frames one. That accepts the sibling domains without
 * letting an error page through.
 */
const PLAYER_MARKERS = /megaplay-player|data-id="\d+"|getSources|<video|jw-player|hls\.js|player\.min\.js|id="player"/i;
const FRAMES_PLAYER = /<iframe[^>]+src=["'][^"']*(?:player|stream|embed|\/s-)/i;

async function verifyPlayer(url, referer) {
  if (hosts.isBad(url)) throw new FetchError('skipped: this network blocks that host');
  const res = await httpRequest(url, { timeout: 10000, referer });
  if (!res.ok) return null;
  const html = await res.text();
  if (!PLAYER_MARKERS.test(html) && !FRAMES_PLAYER.test(html)) return null;
  return html;
}

/**
 * The real player inside an intermediate player page.
 *
 * gogoanime.or.at puts its own `newplayer.php` in the iframe, and *that* page
 * frames the actual stream host. One extra hop is all we follow, but skipping it
 * would leave us framing a page that itself is unverified.
 */
function nestedPlayerUrl(html, pageUrl, base) {
  if (isMegaplay(pageUrl)) return null;
  const re = /<iframe[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const raw = decodeEntities(m[1]).trim();
    if (!raw) continue;
    let abs;
    try {
      abs = new URL(raw, pageUrl).toString();
    } catch {
      continue;
    }
    if (isMegaplay(abs) || /\/stream\/s?-?\d*\//i.test(abs)) return abs;
  }
  return null;
}

/**
 * Resolve an episode to something playable.
 * Returns a raw m3u8 when the page exposes one, otherwise the player page as an
 * embed (`embed: true`) — the client frames those instead of feeding hls.js.
 */
async function resolve(episodePath, lang = 'sub') {
  const wantDub = lang === 'dub' || lang === 'eng';
  // An episode page is identified by its own slug, and an unknown slug returns
  // the homepage — so require the page to mention the episode it was asked for.
  const epSlug = slugOf(episodePath);
  const { html, base } = await getPage(episodePath, {
    verify: (h) => h.includes(`/${epSlug}`),
  });
  const pageUrl = `${base}${episodePath}`;
  const candidates = playerCandidates(html);
  if (candidates.length === 0) throw new FetchError('no player found on this episode page');

  const errors = [];
  let embedFallback = null;
  let dubMissing = false;

  /**
   * Try one player URL (already pointed at the right track).
   *
   * Returns a direct stream when the player host will hand over its source, and
   * otherwise remembers the player *page* itself. That page is not a
   * consolation prize: it is the same player run by its own site, so it plays in
   * the browser even when our own CDN probe is refused (these hosts fingerprint
   * TLS and lock their segments to their own origin). Dropping it whenever the
   * unwrap failed was why episodes with a working player still reported "no
   * playable source".
   */
  async function tryPlayer(playerUrl, playerHtml, refererUrl) {
    if (isMegaplay(playerUrl)) {
      const direct = await megaplayDirect(playerUrl, playerHtml);
      if (direct) {
        return {
          url: direct.url,
          referer: direct.referer,
          tracks: direct.tracks,
          intros: direct.intros,
          outro: direct.outro,
          playerName: hostLabel(playerUrl),
          recoveredFrom: 'player host',
        };
      }
    }
    // Prefer a real stream URL as the page to frame; an intermediate player page
    // is only kept if nothing better turns up. When the player page itself
    // declared its source (a direct m3u8 we could not verify from here), that
    // URL is stashed on the fallback too — the browser-side player may still be
    // able to play it even when our server-side probe was refused.
    const isStreamUrl = /\/stream\/[^/]+\/[^/]+\//i.test(playerUrl);
    const haveStreamUrl = embedFallback && /\/stream\//i.test(embedFallback.url);
    if (!embedFallback || (isStreamUrl && !haveStreamUrl)) {
      embedFallback = {
        url: playerUrl,
        referer: refererUrl || pageUrl,
        embed: true,
        playerName: hostLabel(playerUrl),
        unverified: true,
        directUrl: extractM3u8(playerHtml) || undefined,
      };
    }
    return null;
  }

  for (const raw of candidates.slice(0, 6)) {
    const url = raw.startsWith('http') ? raw : new URL(raw, base).toString();
    const variants = wantDub ? [trackUrl(url, 'dub'), url] : [trackUrl(url, 'sub'), url];
    for (const candidate of variants) {
      if (wantDub && !isDubTrack(candidate)) dubMissing = true;
      let page;
      try {
        page = await verifyPlayer(candidate, pageUrl);
      } catch (err) {
        const c = hosts.noteResult(candidate, err);
        errors.push(`${hostLabel(candidate)}: ${c.detail}`);
        continue;
      }
      if (!page) {
        errors.push(`${hostLabel(candidate)}: no player`);
        continue;
      }
      // Follow one hop of framing when the page is an intermediate player.
      const nested = nestedPlayerUrl(page, candidate, base);
      let playerUrl = candidate;
      let playerHtml = page;
      let playerRef = candidate;
      if (nested) {
        playerUrl = wantDub ? trackUrl(nested, 'dub') : trackUrl(nested, 'sub');
        try {
          playerHtml = await verifyPlayer(playerUrl, candidate);
        } catch (err) {
          errors.push(`${hostLabel(playerUrl)}: ${err.message}`);
          continue;
        }
        if (!playerHtml) {
          errors.push(`${hostLabel(playerUrl)}: no player`);
          continue;
        }
        playerRef = candidate;
      }
      try {
        const direct = await tryPlayer(playerUrl, playerHtml, playerRef);
        if (direct) return direct;
      } catch (err) {
        const c = hosts.noteResult(playerUrl, err);
        errors.push(`${hostLabel(playerUrl)}: ${c.detail}`);
      }
    }
  }

  if (embedFallback) {
    if (dubMissing && wantDub) embedFallback.langFallback = 'sub';
    const err = new FetchError(
      `No verified stream from ${hostLabel(base)} (${errors.join(' | ') || 'players did not expose a reachable stream'})`
    );
    err.embedFallback = embedFallback;
    throw err;
  }
  throw new FetchError(`no playable player (${errors.join(' | ')})`);
}

function extractM3u8(html) {
  const patterns = [
    /file\s*:\s*'([^']+\.m3u8[^']*)'/,
    /file\s*:\s*"([^"]+\.m3u8[^"]*)"/,
    /["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/,
    /(?:source|url)\s*[:=]\s*["']([^"']+\.m3u8[^"']*)["']/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return m[1].replace(/\\\//g, '/');
  }
  return null;
}

/**
 * Health probe. A mirror only counts as usable when its *search* returns cards —
 * a homepage check would call the trimmed mirror healthy while it cannot find
 * the title you asked for.
 */
async function status() {
  const notes = [];
  for (const base of MIRRORS) {
    try {
      const res = await httpRequest(`${base}/?s=frieren`, { timeout: 9000, referer: `${base}/` });
      if (!res.ok) {
        notes.push(`${hostLabel(base)} search HTTP ${res.status}`);
        continue;
      }
      const html = await res.text();
      if (/Checking your browser|Just a moment|Directory Index|kw-click/i.test(html)) {
        notes.push(`${hostLabel(base)} blocked`);
        continue;
      }
      if (!/<article[^>]*class="[^"]*\bbs\b/.test(html)) {
        notes.push(`${hostLabel(base)} search is not returning titles`);
        continue;
      }
      activeMirror = base;
      const hasDub = /-dub-episode-\d|dubbed-episode-\d/i.test(html);
      return { ok: true, detail: `online (${hostLabel(base)}${hasDub ? ', sub + dub' : ''})` };
    } catch (err) {
      notes.push(`${hostLabel(base)}: ${err.message}`);
    }
  }
  return { ok: false, detail: notes[0] || 'unreachable' };
}

module.exports = {
  name: 'gogo',
  label: 'gogoanime',
  MIRRORS,
  get activeMirror() {
    return activeMirror;
  },
  search,
  probeTitle,
  slugify,
  episodes,
  languages,
  resolve,
  playerCandidates,
  nestedPlayerUrl,
  trackUrl,
  isDubTrack,
  extractM3u8,
  megaplayDirect,
  looksLikeAdPlaylist,
  status,
};
