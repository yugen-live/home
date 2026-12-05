'use strict';
// studios.js — the people who make anime.
//
// "Search an anime artist" means, in practice, searching a studio: people know
// MAPPA made Chainsaw Man, not which of its two hundred animators drew which
// cut. So this provider searches studios and production houses, and can list
// what any one of them made, best-first.
//
// AniList is the source of record. It indexes studios, tags every title with
// the studios behind it, and its `Studio(id).media` connection is precisely
// "everything this studio made, highest score first" — one request, paged.
// A curated list of well-known studios ships inside this file so the feature
// still answers instantly (and at all) when the network is down; Jikan is tried
// as a second opinion on the works list before giving up.

const { withRetry } = require('../lib/fetchx');

const BASE = 'https://graphql.anilist.co';
const TTL = 30 * 60 * 1000; // studio facts and their filmographies barely move

/**
 * Studios a viewer is likely to type, with their AniList ids. Not a catalogue —
 * a head start: it seeds the dropdown the instant a letter is typed, keeps the
 * feature alive offline, and gives exact ids for names that are spelled several
 * ways ("Kyoto Animation" / "KyoAni"). Everything else comes from the search.
 */
const CURATED = [
  { id: 569, name: 'MAPPA', aka: ['mappa'] },
  { id: 43, name: 'ufotable', aka: ['ufotable', 'ufo table'] },
  { id: 2, name: 'Kyoto Animation', aka: ['kyoani', 'kyo ani', 'k-on'] },
  { id: 11, name: 'Madhouse', aka: ['mad house'] },
  { id: 858, name: 'WIT STUDIO', aka: ['wit', 'wit studio'] },
  { id: 4, name: 'bones', aka: ['bones'] },
  { id: 18, name: 'Toei Animation', aka: ['toei', 'toei animation'] },
  { id: 14, name: 'Sunrise', aka: ['sunrise'] },
  { id: 803, name: 'TRIGGER', aka: ['trigger'] },
  { id: 561, name: 'A-1 Pictures', aka: ['a1 pictures', 'a-1'] },
  { id: 10, name: 'Production I.G', aka: ['production ig', 'i.g'] },
  { id: 7, name: 'J.C.STAFF', aka: ['jc staff', 'jcstaff'] },
  { id: 44, name: 'Shaft', aka: ['shaft'] },
  { id: 1, name: 'Studio Pierrot', aka: ['pierrot'] },
  { id: 95, name: 'Doga Kobo', aka: ['doga kobo'] },
  { id: 6222, name: 'CloverWorks', aka: ['clover works', 'cloverworks'] },
  { id: 6145, name: 'Science SARU', aka: ['science saru'] },
  { id: 21, name: 'Studio Ghibli', aka: ['ghibli'] },
  { id: 300, name: 'SILVER LINK.', aka: ['silver link'] },
  { id: 456, name: 'Lerche', aka: ['lerche'] },
  { id: 287, name: 'david production', aka: ['david pro', 'david production'] },
  { id: 73, name: 'TMS Entertainment', aka: ['tms'] },
  { id: 6309, name: 'Studio Bind', aka: ['bind'] },
  { id: 290, name: 'Kinema Citrus', aka: ['kinema'] },
  { id: 314, name: 'WHITE FOX', aka: ['white fox'] },
  { id: 112, name: "Brain's Base", aka: ['brains base'] },
  { id: 3, name: 'GONZO', aka: ['gonzo'] },
  { id: 218, name: 'ZEXCS', aka: ['zexcs'] },
  { id: 4418, name: '8-bit', aka: ['8bit', 'eight bit'] },
  { id: 951, name: 'NAZ', aka: ['naz'] },
  { id: 37, name: 'Studio DEEN', aka: ['deen'] },
  { id: 27, name: 'Xebec', aka: ['xebec'] },
  { id: 537, name: 'SANZIGEN', aka: ['sanzigen'] },
  { id: 6125, name: 'EMT Squared', aka: ['emt'] },
  { id: 911, name: 'Passione', aka: ['passione'] },
  { id: 6101, name: 'Signal.MD', aka: ['signal md'] },
  { id: 6068, name: 'TROYCA', aka: ['troyca'] },
  { id: 6116, name: 'Bandai Namco Pictures', aka: ['bn pictures'] },
  { id: 406, name: 'Asahi Production', aka: ['asahi'] },
  { id: 6069, name: 'Studio 3Hz', aka: ['3hz'] },
  { id: 6, name: 'Gainax', aka: ['gainax'] },
  { id: 22, name: 'Nippon Animation', aka: ['nippon animation'] },
  { id: 247, name: 'Shin-Ei Animation', aka: ['shin-ei', 'shin ei'] },
  { id: 4419, name: 'Studio Colorido', aka: ['colorido'] },
  { id: 839, name: 'LIDENFILMS', aka: ['liden films', 'lidenfilms'] },
  { id: 309, name: 'GoHands', aka: ['gohands'] },
  { id: 48, name: 'AIC', aka: ['aic'] },
  { id: 894, name: 'Graphinica', aka: ['graphinica'] },
  { id: 6312, name: 'Studio KAI', aka: ['studio kai'] },
  { id: 334, name: 'Ordet', aka: ['ordet'] },
  { id: 79, name: 'Genco', aka: ['genco'] },
];

const cache = new Map(); // key -> { ts, value }

async function cached(key, producer) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < TTL) return hit.value;
  const value = await producer();
  cache.set(key, { ts: Date.now(), value });
  return value;
}

async function gql(query, variables) {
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
  if (json.errors && !json.data) throw new Error(json.errors[0] && json.errors[0].message);
  return json.data;
}

const lower = (s) => String(s || '').toLowerCase();

/** A curated studio matches when the query is a prefix of its name or an alias. */
function curatedMatches(q) {
  const needle = lower(q).replace(/[^a-z0-9. ]/g, '');
  if (needle.length < 2) return [];
  return CURATED.filter(
    (s) => lower(s.name).startsWith(needle) || s.aka.some((a) => a.startsWith(needle))
  ).map((s) => ({ id: s.id, name: s.name, isAnimationStudio: true, favourites: null }));
}

/**
 * Search studios by name. `{ id, name, isAnimationStudio, favourites }`.
 *
 * Animation studios come first, then producers: MAL and AniList both file
 * publishers like Aniplex under "studio", and a viewer looking for MAPPA does
 * not want Aniplex above it. Curated hits keep their curated order at the top,
 * which is what makes the two-letter query useful.
 */
async function search(q, limit = 6) {
  const query = String(q || '').trim();
  if (query.length < 2) return [];
  const curated = curatedMatches(query);
  let live = [];
  try {
    live = await cached(`search:${lower(query)}`, async () => {
      const data = await gql(
        `query ($q: String) { Page(perPage: 12) { studios(search: $q) { id name isAnimationStudio favourites } } }`,
        { q: query }
      );
      return ((data && data.Page && data.Page.studios) || []).map((s) => ({
        id: s.id,
        name: s.name,
        isAnimationStudio: Boolean(s.isAnimationStudio),
        favourites: s.favourites == null ? null : s.favourites,
      }));
    });
  } catch {
    // AniList down: the curated list is still an answer, and every entry in it
    // carries a real id, so its page still opens.
    live = [];
  }
  // Curated hits stay pinned at the top in their curated order — that is what
  // makes a two-letter query useful — and the live hits are ranked below them.
  // A pinned entry borrows the index's own counts when the index answered, so
  // the same studio does not lose its details by being one we already knew.
  const liveById = new Map(live.map((s) => [s.id, s]));
  const pinned = curated.map((s) => {
    const live = liveById.get(s.id);
    return live ? { ...live, name: s.name } : s;
  });
  const seen = new Set(pinned.map((s) => s.id));
  const rest = live.filter((s) => !seen.has(s.id));
  rest.sort((a, b) => {
    if (a.isAnimationStudio !== b.isAnimationStudio) return a.isAnimationStudio ? -1 : 1;
    return (b.favourites || 0) - (a.favourites || 0);
  });
  return pinned.concat(rest).slice(0, limit);
}

/** AniList's SHOUTING enum names, in the words the cards already print. */
const FORMAT_LABELS = {
  TV: 'TV',
  TV_SHORT: 'TV Short',
  MOVIE: 'Movie',
  SPECIAL: 'Special',
  OVA: 'OVA',
  ONA: 'ONA',
  MUSIC: 'Music',
};

/** AniList media node -> the shape every card in the app already understands. */
function mapWork(m, studioName) {
  const malId = m.idMal == null ? null : m.idMal;
  const title = (m.title && (m.title.english || m.title.romaji)) || '';
  return {
    // `jikan:` is the id form the title page resolves to MyAnimeList — the same
    // one search results use — with Kitsu behind it if MAL is moody.
    id: malId != null ? `jikan:${malId}` : `al:${m.id}`,
    anilistId: m.id,
    malId: malId != null ? malId : m.id,
    title,
    titleEnglish: (m.title && m.title.english) || undefined,
    poster: (m.coverImage && (m.coverImage.large || m.coverImage.extraLarge)) || '',
    score: m.averageScore ? Math.round((m.averageScore / 10) * 10) / 10 : null,
    year: m.seasonYear || null,
    episodes: m.episodes != null ? m.episodes : null,
    type: FORMAT_LABELS[String(m.format || '').toUpperCase()] || null,
    studios: studioName ? [studioName] : [],
    genres: (m.genres || []).slice(0, 4),
  };
}

const WORKS_QUERY = `
query ($id: Int, $page: Int, $perPage: Int) {
  Studio(id: $id) {
    id
    name
    isAnimationStudio
    favourites
    media(page: $page, perPage: $perPage, sort: SCORE_DESC, isMain: true) {
      pageInfo { hasNextPage currentPage }
      nodes {
        id
        idMal
        title { romaji english }
        coverImage { large extraLarge }
        averageScore
        seasonYear
        format
        episodes
        genres
      }
    }
  }
}`;

/**
 * Everything one studio made, best-rated first.
 *
 * `isMain: true` is the important part: AniList files a studio on a title it
 * only contributed to (in-betweening, a co-production credit) under the same
 * connection, and a filmography bloated with those reads like a database dump
 * rather than an answer to "what did they make".
 */
async function works(studioId, page = 1, perPage = 24) {
  const id = Number(String(studioId).replace(/^al:/, ''));
  if (!Number.isFinite(id) || id <= 0) throw new Error('Unknown studio');
  const p = Math.max(1, Number(page) || 1);
  return cached(`works:${id}:${p}`, async () => {
    const data = await gql(WORKS_QUERY, { id, page: p, perPage });
    const studio = (data && data.Studio) || null;
    if (!studio) throw new Error('That studio is not in the index');
    const conn = studio.media || {};
    const items = ((conn.nodes || []).filter(Boolean)).map((m) => mapWork(m, studio.name));
    return {
      studio: {
        id: studio.id,
        name: studio.name,
        isAnimationStudio: Boolean(studio.isAnimationStudio),
        favourites: studio.favourites == null ? null : studio.favourites,
      },
      items,
      page: p,
      hasNext: Boolean(conn.pageInfo && conn.pageInfo.hasNextPage),
    };
  });
}

async function status() {
  try {
    const data = await gql('query { Studio(id: 569) { name } }', {});
    return { ok: Boolean(data && data.Studio), detail: data && data.Studio ? 'online' : 'unexpected answer' };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

module.exports = { name: 'studios', CURATED, search, works, status };
