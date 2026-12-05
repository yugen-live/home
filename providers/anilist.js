'use strict';
// anilist.js — per-episode artwork from AniList's GraphQL API.
//
// AniList carries real episode stills (its `streamingEpisodes.thumbnail`
// field, sourced from Crunchyroll) and can be queried directly by MAL id —
// one small request per title, cached hard. Kitsu's episode endpoint was
// checked first and publishes no thumbnails, so this is the only viable
// source. Everything here is best-effort: any failure yields an empty map
// and the UI falls back to the plain numbered grid.

const { withRetry, decodeEntities } = require('../lib/fetchx');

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

// ---------------------------------------------------------------------------
// catalogue
//
// AniList is a full metadata index, not just the artwork and airing clock the
// rest of this file used it for. Leading with it is deliberate: MAL (through
// Jikan) has periodic outages and Kitsu's search is thin, and a catalogue that
// answers "nothing matched" when one of those is having a bad day is how titles
// go missing. Every function here is best-effort and cached, and the providers
// layer keeps Jikan and Kitsu behind it.

const FORMAT_TYPES = {
  TV: 'TV',
  TV_SHORT: 'TV',
  MOVIE: 'MOVIE',
  SPECIAL: 'SPECIAL',
  OVA: 'OVA',
  ONA: 'ONA',
  MUSIC: 'MUSIC',
};

const STATUS_LABELS = {
  RELEASING: 'Currently Airing',
  FINISHED: 'Finished Airing',
  NOT_YET_RELEASED: 'Not yet aired',
  CANCELLED: 'Cancelled',
  HIATUS: 'On Hiatus',
};

const WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Plain text from AniList's HTML-ish description. */
function plainText(value) {
  return decodeEntities(
    String(value || '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
  );
}

const pad = (n) => String(n).padStart(2, '0');

/** The broadcast day/time in Japan, which is what MAL's field states too. */
function broadcastOf(airingAtSeconds) {
  const ms = Number(airingAtSeconds) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const jst = new Date(ms + 9 * 60 * 60 * 1000);
  return {
    day: WEEK[jst.getUTCDay()],
    time: `${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`,
  };
}

/** AniList media -> the record shape search cards, feeds and title pages read. */
function mapMedia(m) {
  if (!m) return null;
  const malId = m.idMal != null && Number.isFinite(Number(m.idMal)) ? Number(m.idMal) : null;
  const next = m.nextAiringEpisode;
  const airingAt = next && Number(next.airingAt) ? Number(next.airingAt) : null;
  const broadcast = airingAt ? broadcastOf(airingAt) : null;
  const title = (m.title && (m.title.romaji || m.title.english || m.title.native)) || '';
  return {
    // The id form every title page already uses for MyAnimeList. An entry with
    // no MAL twin gets an AniList id, which getAnime resolves directly.
    id: malId != null ? `jikan:${malId}` : `al:${m.id}`,
    anilistId: m.id,
    malId,
    title: plainText(title),
    titleEnglish: plainText((m.title && m.title.english) || '') || undefined,
    titleJapanese: plainText((m.title && m.title.native) || '') || undefined,
    poster: (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || '',
    score: m.averageScore != null && Number.isFinite(Number(m.averageScore))
      ? Math.round(Number(m.averageScore)) / 10
      : null,
    year: m.seasonYear || null,
    episodes: m.episodes != null ? m.episodes : null,
    type: FORMAT_TYPES[String(m.format || '').toUpperCase()] || null,
    status: STATUS_LABELS[String(m.status || '').toUpperCase()] || m.status || null,
    isAdult: Boolean(m.isAdult),
    genres: (m.genres || []).filter(Boolean),
    synopsis: plainText(m.description || '').slice(0, 600),
    ...(broadcast ? { broadcastDay: broadcast.day, broadcastTime: broadcast.time } : {}),
    ...(next && Number(next.episode)
      ? { airingEpisode: Number(next.episode), airingAt: airingAt ? airingAt * 1000 : null }
      : {}),
  };
}

const MEDIA_FIELDS = `
  id
  idMal
  title { romaji english native }
  coverImage { extraLarge large }
  bannerImage
  averageScore
  seasonYear
  episodes
  duration
  format
  status
  genres
  description(asHtml: false)
  isAdult
`;

const SEARCH_QUERY = `
query ($search: String, $perPage: Int) {
  Page(perPage: $perPage) {
    media(search: $search, type: ANIME, isAdult: false, sort: SEARCH_MATCH) {
      ${MEDIA_FIELDS}
    }
  }
}`;

// Only the private shelf asks this one: AniList keeps adult titles in a
// separate partition, so a normal search cannot accidentally return them.
const ADULT_SEARCH_QUERY = `
query ($search: String, $perPage: Int) {
  Page(perPage: $perPage) {
    media(search: $search, type: ANIME, isAdult: true, sort: SEARCH_MATCH) {
      ${MEDIA_FIELDS}
    }
  }
}`;

const POPULAR_QUERY = `
query ($perPage: Int) {
  Page(perPage: $perPage) {
    media(type: ANIME, isAdult: false, sort: POPULARITY_DESC) {
      ${MEDIA_FIELDS}
    }
  }
}`;

const AIRING_FEED_QUERY = `
query ($perPage: Int) {
  Page(perPage: $perPage) {
    media(type: ANIME, status: RELEASING, isAdult: false, sort: POPULARITY_DESC) {
      ${MEDIA_FIELDS}
      nextAiringEpisode { episode airingAt }
    }
  }
}`;

const MOVIES_QUERY = `
query ($page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage currentPage }
    media(type: ANIME, format: MOVIE, isAdult: false, sort: POPULARITY_DESC) {
      ${MEDIA_FIELDS}
    }
  }
}`;

const DISCOVER_QUERY = `
query ($genre: String, $page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage currentPage }
    media(type: ANIME, genre: $genre, isAdult: false, sort: SCORE_DESC, averageScore_greater: 70) {
      ${MEDIA_FIELDS}
    }
  }
}`;

const ANIME_QUERY = `
query ($id: Int, $malId: Int) {
  Media(id: $id, idMal: $malId, type: ANIME) {
    ${MEDIA_FIELDS}
    trailer { id site }
    studios(isMain: true) { nodes { name } }
    relations {
      edges {
        relationType
        node { id idMal title { romaji english } coverImage { large extraLarge } format seasonYear }
      }
    }
    streamingEpisodes { title thumbnail }
  }
}`;

const catalogueCache = new Map(); // key -> { ts, value }

async function gql(query, variables = {}) {
  const res = await withRetry(
    () =>
      fetch(BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(12000),
      }),
    { attempts: 2 }
  );
  if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors && !json.data) {
    throw new Error((json.errors[0] && json.errors[0].message) || 'AniList rejected the query');
  }
  return json.data;
}

async function cachedCatalogue(key, ttl, producer) {
  const hit = catalogueCache.get(key);
  if (hit && Date.now() - hit.ts < ttl) return hit.value;
  const value = await producer();
  catalogueCache.set(key, { ts: Date.now(), value });
  return value;
}

async function search(q, limit = 12, { adultOnly = false } = {}) {
  const query = String(q || '').trim();
  if (!query) return [];
  return cachedCatalogue(`search:${adultOnly ? 'adult' : 'safe'}:${query.toLowerCase()}`, 5 * 60 * 1000, async () => {
    const data = await gql(adultOnly ? ADULT_SEARCH_QUERY : SEARCH_QUERY, {
      search: query,
      perPage: Math.max(1, Math.min(50, limit)),
    });
    return ((data && data.Page && data.Page.media) || []).filter(Boolean).map(mapMedia);
  });
}

async function popular(limit = 20) {
  return cachedCatalogue(`popular:${limit}`, 60 * 60 * 1000, async () => {
    const data = await gql(POPULAR_QUERY, { perPage: Math.max(1, Math.min(50, limit)) });
    return ((data && data.Page && data.Page.media) || []).filter(Boolean).map(mapMedia);
  });
}

async function airing(limit = 20) {
  return cachedCatalogue(`airing:${limit}`, 10 * 60 * 1000, async () => {
    const data = await gql(AIRING_FEED_QUERY, { perPage: Math.max(1, Math.min(50, limit)) });
    return ((data && data.Page && data.Page.media) || []).filter(Boolean).map(mapMedia);
  });
}

async function movies(page = 1, limit = 24) {
  const p = Math.max(1, Math.min(20, Number(page) || 1));
  const perPage = Math.max(1, Math.min(50, limit));
  return cachedCatalogue(`movies:${p}:${perPage}`, 60 * 60 * 1000, async () => {
    const data = await gql(MOVIES_QUERY, { page: p, perPage });
    const conn = (data && data.Page) || {};
    return {
      items: ((conn.media || []).filter(Boolean)).map(mapMedia),
      hasNext: Boolean(conn.pageInfo && conn.pageInfo.hasNextPage),
      page: p,
    };
  });
}

async function discover(genre, page = 1, limit = 24) {
  const name = String(genre || '').trim();
  if (!name) throw new Error('A genre is required');
  const p = Math.max(1, Math.min(20, Number(page) || 1));
  const perPage = Math.max(1, Math.min(50, limit));
  return cachedCatalogue(`discover:${name.toLowerCase()}:${p}`, 30 * 60 * 1000, async () => {
    const data = await gql(DISCOVER_QUERY, { genre: name, page: p, perPage });
    const conn = (data && data.Page) || {};
    return {
      items: ((conn.media || []).filter(Boolean)).map(mapMedia),
      hasNext: Boolean(conn.pageInfo && conn.pageInfo.hasNextPage),
      page: p,
    };
  });
}

/** One episode's number and name from an AniList streaming title. */
function episodeTitlesFrom(streamingEpisodes) {
  const out = {};
  for (const ep of streamingEpisodes || []) {
    const parsed = parseEpisodeTitle(ep && ep.title);
    if (parsed && parsed.name && !(parsed.num in out)) out[parsed.num] = parsed.name;
  }
  return out;
}

/** The current entry plus its immediate prequel/sequel TV seasons. */
function seasonsFrom(m) {
  const out = new Map();
  const add = (node, relation) => {
    if (!node) return;
    const type = FORMAT_TYPES[String(node.format || '').toUpperCase()] || null;
    if (relation !== 'Current' && !['TV', 'ONA'].includes(type)) return;
    const mal = node.idMal != null && Number.isFinite(Number(node.idMal)) ? Number(node.idMal) : null;
    const id = mal != null ? `jikan:${mal}` : `al:${node.id}`;
    if (!id || out.has(id)) return;
    out.set(id, {
      id,
      malId: mal,
      anilistId: node.id,
      title: plainText((node.title && (node.title.romaji || node.title.english)) || ''),
      titleEnglish: plainText((node.title && node.title.english) || '') || undefined,
      poster: (node.coverImage && (node.coverImage.large || node.coverImage.extraLarge)) || '',
      relation,
      current: relation === 'Current',
      year: node.seasonYear || null,
      type,
    });
  };
  add(
    { id: m.id, idMal: m.idMal, title: m.title, coverImage: m.coverImage, format: m.format, seasonYear: m.seasonYear },
    'Current'
  );
  for (const edge of (m.relations && m.relations.edges) || []) {
    const rel = String(edge.relationType || '').toUpperCase();
    if (rel !== 'PREQUEL' && rel !== 'SEQUEL') continue;
    add(edge.node, rel === 'PREQUEL' ? 'Prequel' : 'Sequel');
  }
  return [...out.values()];
}

/** A full title record, by AniList id or MAL id. */
async function anime({ id, malId } = {}) {
  const numericId = Number(id);
  const numericMal = Number(malId);
  const byId = Number.isFinite(numericId) && numericId > 0;
  const byMal = Number.isFinite(numericMal) && numericMal > 0;
  if (!byId && !byMal) throw new Error('AniList: an id is required');
  const key = byId ? `anime:id:${numericId}` : `anime:mal:${numericMal}`;
  return cachedCatalogue(key, 30 * 60 * 1000, async () => {
    const variables = byId ? { id: numericId } : { malId: numericMal };
    const data = await gql(ANIME_QUERY, variables);
    const m = data && data.Media;
    if (!m) throw new Error('AniList: no such anime');
    const info = mapMedia(m);
    info.trailer = m.trailer && m.trailer.site === 'youtube' && m.trailer.id
      ? `https://www.youtube.com/embed/${m.trailer.id}`
      : null;
    info.studios = ((m.studios && m.studios.nodes) || []).map((s) => s && s.name).filter(Boolean);
    info.seasons = seasonsFrom(m);
    info.episodeTitles = episodeTitlesFrom(m.streamingEpisodes);
    return info;
  });
}

async function status() {
  try {
    const data = await gql('query { Media(id: 1, type: ANIME) { id } }', {});
    return data && data.Media
      ? { ok: true, detail: 'online' }
      : { ok: false, detail: 'unexpected answer' };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

module.exports = {
  episodeData,
  genresForMalIds,
  nextAiring,
  airingLabel,
  AIRING_TTL,
  search,
  popular,
  airing,
  movies,
  discover,
  anime,
  status,
};
