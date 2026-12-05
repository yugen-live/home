'use strict';
// kitsu.js — metadata provider backed by the public Kitsu API (api.kitsu.io).
// Used as a fallback when Jikan's search endpoints are down (MAL-side outages).
// Kitsu search results are enriched with MAL ids via the mappings endpoint so
// the rest of the app (favorites/history/Jikan lookups) keeps working.

const { FetchError, withRetry, decodeEntities } = require('../lib/fetchx');

const BASE = 'https://kitsu.io/api/edge';
const MIN_INTERVAL = 100; // ms between requests
const CACHE_TTL = {
  // Same rationale as jikan.js: upstream feeds are stable, so cache hard.
  search: 5 * 60 * 1000,
  anime: 30 * 60 * 1000,
  trending: 60 * 60 * 1000,
  discover: 30 * 60 * 1000,
  mapping: 24 * 60 * 60 * 1000,
};

let lastRequest = 0;
const cache = new Map();
const malByKitsu = new Map(); // kitsuId -> malId (from mappings)
const kitsuByMal = new Map(); // malId -> kitsuId (reverse)

async function rateLimit() {
  const wait = MIN_INTERVAL - (Date.now() - lastRequest);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequest = Date.now();
}

async function kitsuGet(path, ttlKey, ttl) {
  const cached = cache.get(ttlKey);
  if (cached && Date.now() - cached.ts < ttl) return cached.value;
  await rateLimit();
  let res;
  try {
    res = await withRetry(
      () =>
        fetch(`${BASE}${path}`, {
          headers: { Accept: 'application/vnd.api+json' },
          signal: AbortSignal.timeout(15000),
        }),
      { attempts: 3 }
    );
  } catch (err) {
    throw new FetchError(`Kitsu unreachable: ${err.message}`, { cause: err });
  }
  if (res.status === 429) throw new FetchError('Kitsu rate limit hit', { status: 429 });
  if (!res.ok) {
    throw new FetchError(`Kitsu HTTP ${res.status} for ${path}`, { status: res.status });
  }
  const json = await res.json();
  cache.set(ttlKey, { ts: Date.now(), value: json });
  return json;
}

/** Resolve the MAL id for a Kitsu anime id (via /mappings), cached. */
async function malIdFor(kitsuId) {
  if (malByKitsu.has(kitsuId)) return malByKitsu.get(kitsuId);
  try {
    const json = await kitsuGet(
      `/anime/${kitsuId}/mappings?page%5Blimit%5D=20`,
      `map:${kitsuId}`,
      CACHE_TTL.mapping
    );
    for (const m of json.data || []) {
      const site = m.attributes && m.attributes.externalSite;
      if (site === 'myanimelist/anime') {
        const mal = String(m.attributes.externalId);
        malByKitsu.set(kitsuId, mal);
        kitsuByMal.set(mal, kitsuId);
        return mal;
      }
    }
  } catch {
    /* mappings unavailable — item stays Kitsu-only */
  }
  malByKitsu.set(kitsuId, null);
  return null;
}

/**
 * Join MAL ids out of an `include=mappings` response: the payload carries every
 * mapping record in `included` plus each anime's mapping references, so one
 * request resolves MAL ids for the whole page (instead of one mappings call
 * per anime). Without a MAL id an item can only open a Kitsu-shaped page,
 * which shows different content than its MAL-shaped twin — so feeds MUST be
 * enriched to match search results.
 */
function malIdsFromIncluded(json) {
  const malByMappingId = new Map();
  for (const inc of json.included || []) {
    if (inc.type === 'mappings' && inc.attributes &&
        inc.attributes.externalSite === 'myanimelist/anime') {
      malByMappingId.set(inc.id, String(inc.attributes.externalId));
    }
  }
  const malByAnimeId = new Map();
  for (const entry of json.data || []) {
    const rels = (entry.relationships && entry.relationships.mappings) || {};
    for (const ref of rels.data || []) {
      const mal = malByMappingId.get(ref.id);
      if (mal) {
        malByAnimeId.set(entry.id, mal);
        break;
      }
    }
  }
  return malByAnimeId;
}

/** Map a listing response (with include=mappings) into app-shaped items. */
function entriesWithMal(json) {
  const malByAnime = malIdsFromIncluded(json);
  return (json.data || [])
    .filter((e) => e.attributes && e.attributes.canonicalTitle)
    .map((e) => mapAnime(e.attributes, e.id, malByAnime.get(e.id) ?? null));
}

const ENGLISH_TITLE_ALIASES = {
  'boku no hero academia': 'My Hero Academia',
  'boku no hero academia 2': 'My Hero Academia Season 2',
  'boku no hero academia 3': 'My Hero Academia Season 3',
  'hunter x hunter (2011)': 'Hunter x Hunter',
  'naruto: shippuuden': 'Naruto: Shippuden',
  'naruto shippuuden': 'Naruto: Shippuden',
  'kimi no na wa.': 'Your Name.',
  'kimi no na wa': 'Your Name.',
  'koe no katachi': 'A Silent Voice',
  'shigatsu wa kimi no uso': 'Your Lie in April',
  'yakusoku no neverland': 'The Promised Neverland',
  'kamisama hajimemashita': 'Kamisama Kiss',
  'ore dake level up na ken': 'Solo Leveling',
  'kimetsu no yaiba': 'Demon Slayer: Kimetsu no Yaiba',
  'shingeki no kyojin': 'Attack on Titan',
};

function englishTitle(title) {
  const value = decodeEntities(title || '');
  return ENGLISH_TITLE_ALIASES[value.trim().toLowerCase()] || value;
}

function mapAnime(attr, kitsuId, malId) {
  const year = attr.startDate ? String(attr.startDate).slice(0, 4) : null;
  const score = attr.averageRating ? Math.round((attr.averageRating / 10) * 10) / 10 : null;
  const canonical = decodeEntities(attr.canonicalTitle || '');
  const providedEnglish = decodeEntities((attr.titles && attr.titles.en) || '');
  return {
    id: malId ? String(malId) : `k-${kitsuId}`,
    malId: malId ? Number(malId) : null,
    title: canonical,
    titleEnglish: englishTitle(providedEnglish || canonical) || undefined,
    titleJapanese: decodeEntities((attr.titles && attr.titles.ja) || '') || undefined,
    poster: (attr.posterImage && attr.posterImage.large) || (attr.posterImage && attr.posterImage.original) || '',
    score,
    year,
    episodes: attr.episodeCount != null ? attr.episodeCount : null,
    type: attr.subtype ? attr.subtype.toUpperCase() : null,
    // Kitsu exposes NSFW itself; the age rating covers records where the flag
    // is absent but the classification still says adult.
    isAdult: attr.nsfw === true || /(?:^|\b)(?:r18|rx|hentai)(?:\b|$)/i.test(String(attr.ageRating || '')),
    genres: attr.genres ? attr.genres.map((g) => g.name) : [],
    synopsis: attr.synopsis ? decodeEntities(attr.synopsis.replace(/\s+/g, ' ').slice(0, 600)) : '',
  };
}

async function search(q, limit = 12) {
  const json = await kitsuGet(
    `/anime?page%5Blimit%5D=${limit}&filter%5Btext%5D=${encodeURIComponent(q)}&include=mappings`,
    `search:${q.toLowerCase()}`,
    CACHE_TTL.search
  );
  // One request with include=mappings replaces the old per-item mappings loop
  // (12 items used to cost 12 extra requests — this also makes search faster).
  return entriesWithMal(json);
}

async function anime(kitsuId) {
  const json = await kitsuGet(`/anime/${kitsuId}`, `anime:${kitsuId}`, CACHE_TTL.anime);
  const entry = json.data;
  if (!entry) throw new FetchError(`Kitsu: no anime ${kitsuId}`);
  const malId = await malIdFor(kitsuId);
  const m = mapAnime(entry.attributes, entry.id, malId);
  m.genres = (entry.relationships && entry.relationships.genres
    ? (await genresFor(kitsuId))
    : []);
  m.status = entry.attributes.status || null;
  return m;
}

/**
 * Reverse mapping: MAL id -> Kitsu record. Used when Jikan (MyAnimeList)
 * is unreachable so a title page still renders instead of hard-failing.
 */
async function animeByMalId(malId) {
  const known = kitsuByMal.get(String(malId));
  if (known) return anime(known);
  // include=item: the mapping's `item` relationship carries only links unless
  // the anime record is included in the same response.
  const json = await kitsuGet(
    `/mappings?filter%5BexternalSite%5D=myanimelist/anime&filter%5BexternalId%5D=${encodeURIComponent(malId)}&include=item`,
    `malmap:${malId}`,
    CACHE_TTL.mapping
  );
  const rec = (json.data || [])[0];
  const rel = rec && rec.relationships && rec.relationships.item;
  const included = (json.included || []).filter((i) => i.type === 'anime');
  const kitsuId = (rel && rel.data && rel.data.id) || (included[0] && included[0].id);
  if (!kitsuId) throw new FetchError(`Kitsu: no mapping for MAL ${malId}`);
  kitsuByMal.set(String(malId), String(kitsuId));
  malByKitsu.set(String(kitsuId), String(malId));
  return anime(String(kitsuId));
}

async function genresFor(kitsuId) {
  try {
    const json = await kitsuGet(`/anime/${kitsuId}/genres`, `agen:${kitsuId}`, CACHE_TTL.anime);
    return (json.data || []).map((g) => g.attributes && g.attributes.name).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Currently-airing shows (Kitsu's trending filter) — fallback for the
 * "New episodes" row when MAL is down. Mappings hydrated like trending.
 */
async function airing(limit = 20) {
  // Kitsu's filter is status=current ("isAiring" is not an allowed filter).
  const json = await kitsuGet(
    `/anime?page%5Blimit%5D=${limit}&filter%5Bstatus%5D=current&sort=-userCount&include=mappings`,
    'airing',
    15 * 60 * 1000
  );
  const entries = entriesWithMal(json);
  if (!entries.length) throw new FetchError('Kitsu airing: no entries');
  return entries;
}

async function trending(limit = 20) {
  const json = await kitsuGet(
    `/trending/anime?page%5Blimit%5D=${limit}`,
    'trending',
    CACHE_TTL.trending
  );
  const entries = (json.data || []).filter((e) => e.attributes && e.attributes.canonicalTitle);
  if (!entries.length) return [];
  // The trending endpoint ignores include=, so hydrate the MAL mappings with
  // one follow-up call over the ids. Without this, the home feed opens Kitsu
  // pages while search opens MAL pages — two different pages for one show.
  const ids = entries.map((e) => e.id).join(',');
  let malByAnime = new Map();
  try {
    const full = await kitsuGet(
      `/anime?filter%5Bid%5D=${ids}&include=mappings&page%5Blimit%5D=${limit}`,
      `trendingMap:${ids}`,
      CACHE_TTL.mapping
    );
    malByAnime = malIdsFromIncluded(full);
  } catch {
    /* mappings unavailable — items stay Kitsu-only rather than blank */
  }
  return entries.map((e) => mapAnime(e.attributes, e.id, malByAnime.get(e.id) ?? null));
}

async function discover(genreName, page = 1) {
  const offset = (page - 1) * 20;
  const json = await kitsuGet(
    `/anime?page%5Blimit%5D=20&page%5Boffset%5D=${offset}&filter%5Bgenres%5D=${encodeURIComponent(genreName)}&sort=-averageRating&include=mappings`,
    `disc:${genreName}:${page}`,
    CACHE_TTL.discover
  );
  const entries = entriesWithMal(json);
  return {
    items: entries,
    hasNext: entries.length === 20,
  };
}

async function genres() {
  const json = await kitsuGet('/genres?page%5Blimit%5D=20', 'genres', 24 * 60 * 60 * 1000);
  return (json.data || [])
    .map((g) => g.attributes && g.attributes.name)
    .filter(Boolean);
}

/**
 * Films, for the Movies shelf when MAL (via Jikan) is unreachable.
 *
 * Kitsu's `subtype=movie` is the same idea as MAL's `type=movie`; sorting by
 * rating rather than popularity is a small divergence, and a better one than
 * showing an empty grid while the metadata backend is down.
 */
async function movies(page = 1) {
  const offset = (Math.max(1, page) - 1) * 20;
  const json = await kitsuGet(
    `/anime?page%5Blimit%5D=20&page%5Boffset%5D=${offset}&filter%5Bsubtype%5D=movie&sort=-averageRating&include=mappings`,
    `movies:${page}`,
    CACHE_TTL.discover
  );
  const items = entriesWithMal(json);
  return { items, hasNext: items.length === 20, page: Math.max(1, page) };
}

async function status() {
  try {
    const res = await withRetry(
      () => fetch(`${BASE}/genres?page%5Blimit%5D=1`, { signal: AbortSignal.timeout(9000) }),
      { attempts: 3, delay: 400 }
    );
    return { ok: res.ok, detail: res.ok ? 'online' : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

module.exports = { name: 'kitsu', search, anime, animeByMalId, trending, airing, movies, discover, genres, malIdFor, status };
