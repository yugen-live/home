'use strict';
// anilist.js — per-episode artwork from AniList's GraphQL API.
//
// AniList carries real episode stills (its `streamingEpisodes.thumbnail`
// field, sourced from Crunchyroll) and can be queried directly by MAL id —
// one small request per title, cached hard. Kitsu's episode endpoint was
// checked first and publishes no thumbnails, so this is the only viable
// source. Everything here is best-effort: any failure yields an empty map
// and the UI falls back to the plain numbered grid.

const { withRetry } = require('../lib/fetchx');

const BASE = 'https://graphql.anilist.co';
const CACHE_TTL = 30 * 60 * 1000; // stills are stable — cache for half an hour

const cache = new Map(); // malId -> { ts, value }

const QUERY = `
query ($malId: Int) {
  Media(idMal: $malId, type: ANIME) {
    streamingEpisodes { title thumbnail }
  }
}`;

// The next episode's broadcast, for the "airs in 3 days" line. AniList is the
// only source here that answers this per MAL id: MyAnimeList publishes a weekly
// slot but not the countdown, and Jikan is the one backend that goes down with
// MAL. `nextAiringEpisode` is null for a finished show, which is exactly the
// signal the title page wants — no countdown rather than a wrong one.
const AIRING_QUERY = `
query ($malId: Int) {
  Media(idMal: $malId, type: ANIME) {
    status
    nextAiringEpisode { episode airingAt timeUntilAiring }
  }
}`;
const AIRING_TTL = 15 * 60 * 1000; // short: an airing countdown moves
const airingCache = new Map(); // malId -> { ts, value }

/** "Episode 12 - The Name" -> { num: 12, name: "The Name" } */
function parseEpisodeTitle(title) {
  const m = /Episode\s+(\d+)\s*-\s*(.+)/i.exec(String(title || ''));
  return m ? { num: Number(m[1]), name: m[2].trim() } : null;
}

/**
 * Per-episode data for a MAL id: `{ images: {"1": url}, titles: {"1": name} }`,
 * both keyed by episode number. Sources real stills and titles from AniList's
 * streaming metadata. Titles matter twice over: they power the "1 - (name)"
 * labels, and they cover MAL's episode-title endpoint when it is down.
 * Never throws.
 */
async function episodeData(malId) {
  const id = Number(String(malId).replace(/^jikan:/, ''));
  if (!Number.isFinite(id) || id <= 0) return { images: {}, titles: {} };
  const cached = cache.get(id);
  if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.value;
  try {
    const res = await withRetry(
      () =>
        fetch(BASE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query: QUERY, variables: { malId: id } }),
          signal: AbortSignal.timeout(12000),
        }),
      { attempts: 2 }
    );
    if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
    const json = await res.json();
    const media = json && json.data && json.data.Media;
    const images = {};
    const titles = {};
    for (const ep of (media && media.streamingEpisodes) || []) {
      if (!ep) continue;
      const parsed = parseEpisodeTitle(ep.title);
      if (!parsed) continue;
      if (ep.thumbnail && !(parsed.num in images)) images[parsed.num] = ep.thumbnail;
      if (parsed.name && !(parsed.num in titles)) titles[parsed.num] = parsed.name;
    }
    const value = { images, titles };
    cache.set(id, { ts: Date.now(), value });
    return value;
  } catch {
    // Negative cache too — a dead AniList must not turn every episode click
    // into a fresh 12-second stall.
    const value = { images: {}, titles: {} };
    cache.set(id, { ts: Date.now(), value });
    return value;
  }
}

/**
 * The genres of many series at once, keyed by MAL id.
 *
 * Used to build a taste profile (which genres does this viewer watch?), where
 * the obvious implementation — ask MyAnimeList about each series in turn — costs
 * one rate-limited request per show and inherits MAL's outages. AniList answers
 * fifty ids in one request and is a separate service, so a taste survives MAL
 * being down. Never throws: an empty map just means "no taste to speak of".
 */
async function genresForMalIds(malIds) {
  const ids = [...new Set((malIds || []).map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 50);
  if (!ids.length) return new Map();
  const key = ids.join(',');
  const cached = genreCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.value;
  const value = new Map();
  try {
    const res = await withRetry(
      () =>
        fetch(BASE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            query: GENRE_QUERY,
            variables: { ids },
          }),
          signal: AbortSignal.timeout(12000),
        }),
      { attempts: 2 }
    );
    if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
    const json = await res.json();
    const media = (json && json.data && json.data.Page && json.data.Page.media) || [];
    for (const m of media) {
      if (m && m.idMal != null) value.set(String(m.idMal), (m.genres || []).filter(Boolean));
    }
  } catch {
    // Fall through with whatever was collected (nothing, on a hard failure).
  }
  genreCache.set(key, { ts: Date.now(), value });
  return value;
}

const GENRE_QUERY = `
query ($ids: [Int]) {
  Page(perPage: 50) { media(idMal_in: $ids, type: ANIME) { idMal genres } }
}`;

const genreCache = new Map(); // joined mal ids -> { ts, value }

/**
 * "airs in 3 days" / "aired 2 hours ago" / "airs now" — for an epoch-ms time.
 *
 * Exported and pure so the wording is unit-tested rather than eyeballed, and so
 * the server can hand the client a finished sentence instead of a clock for it
 * to format (the client has no idea what timezone the shelf is being read in).
 */
function airingLabel(airingAtMs, now = Date.now()) {
  // An absent time is no sentence at all. `Number(null)` is 0, which would
  // otherwise render as a confident "aired 20,000 days ago".
  if (airingAtMs == null || airingAtMs === '') return null;
  const diff = Number(airingAtMs) - Number(now);
  if (!Number.isFinite(diff)) return null;
  const mins = Math.round(Math.abs(diff) / 60000);
  if (mins < 1) return diff >= 0 ? 'airs now' : 'aired just now';
  let unit;
  if (mins < 60) {
    unit = `${mins} minute${mins === 1 ? '' : 's'}`;
  } else {
    const hours = Math.round(mins / 60);
    if (hours < 24) unit = `${hours} hour${hours === 1 ? '' : 's'}`;
    else {
      const days = Math.round(hours / 24);
      unit = `${days} day${days === 1 ? '' : 's'}`;
    }
  }
  return diff >= 0 ? `airs in ${unit}` : `aired ${unit} ago`;
}

/**
 * The next episode this title will broadcast, or null when nothing is upcoming.
 *
 * `airingAt` is normalised to epoch *milliseconds* here, because AniList counts
 * in seconds and every caller downstream thinks in Date-able ms. Never throws: a
 * failed lookup is cached as "unknown" (null) so a dead AniList cannot turn the
 * title page into a stall.
 */
async function nextAiring(malId) {
  const id = Number(String(malId == null ? '' : malId).replace(/^jikan:/, ''));
  if (!Number.isFinite(id) || id <= 0) return null;
  const cached = airingCache.get(id);
  if (cached && Date.now() - cached.ts < AIRING_TTL) return cached.value;
  let value = null;
  try {
    const res = await withRetry(
      () =>
        fetch(BASE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query: AIRING_QUERY, variables: { malId: id } }),
          signal: AbortSignal.timeout(10000),
        }),
      { attempts: 2 }
    );
    if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
    const json = await res.json();
    const media = json && json.data && json.data.Media;
    const next = media && media.nextAiringEpisode;
    if (next && Number(next.airingAt)) {
      const airingAt = Number(next.airingAt) * 1000;
      value = {
        episode: Number(next.episode) || null,
        airingAt,
        timeUntilAiring: Number(next.timeUntilAiring) || null,
        status: media.status || null,
        label: airingLabel(airingAt),
      };
    }
  } catch {
    value = null;
  }
  airingCache.set(id, { ts: Date.now(), value });
  return value;
}

module.exports = { episodeData, genresForMalIds, nextAiring, airingLabel, AIRING_TTL };
