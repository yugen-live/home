'use strict';
// providers/index.js — the source layer.
//
// Metadata (search, info, genres, discover, English titles) comes from Jikan
// with Kitsu as a live fallback. Playback is tried across stream providers in
// order, and a provider that is down or has no playable source is skipped
// rather than surfaced as a dead end:
//
//   1. hianime  — what ani-cli itself uses today. Direct m3u8 playlists, so
//                 Zenith's own player drives them (quality, resume, subtitles).
//                 This is the primary source by design: the first provider both
//                 here and anywhere the order matters.
//   2. hianime2 — HiAnime's second build (hianimes.ru), a different frontend
//                 and API over the same catalogue. Same-brand backup for when
//                 the primary's embeds are lost to a takedown or a filter.
//   3. anidb    — the source ani-cli used before it moved. Kept because it
//                 auto-recovers; its frontend goes into maintenance (HTTP 503)
//                 regularly, and the health gate steps over it when it does.
//   4. anineko  — broad modern index with explicit sub / dub / hsub tracks.
//   5. gogo     — the gogoanime network, framed players with sub/dub tracks.
//
// Every provider exposes the same surface: search / episodes / resolve / status
// (+ optional languages / dubAvailable).

const jikan = require('./jikan');
const kitsu = require('./kitsu');
const aniskip = require('./aniskip');
const anizip = require('./anizip');
const anilist = require('./anilist');
const themes = require('../themes');
const hianime = require('./hianime');
const hianimeRu = require('./hianime-ru');
const anidb = require('./anidb');
const anineko = require('./anineko');
const gogo = require('./gogo');
const studios = require('./studios');
const { FetchError } = require('../lib/fetchx');
const hosts = require('../lib/hosts');

// Order matters twice over: it is the order the sources are *tried*, and the
// order they are reported in (CLI, footer, status pills). ani-cli's own source
// leads, its second build and the mirrors follow.
const STREAM_PROVIDERS = [hianime, hianimeRu, anidb, anineko, gogo];
const PROVIDERS_BY_NAME = Object.fromEntries(STREAM_PROVIDERS.map((p) => [p.name, p]));

// What a human calls each backend. The metadata services sit at the end: they
// describe titles, they do not serve them, so they should never read as a
// source. Single source of truth for the CLI and the web UI alike.
const STATUS_LABELS = {
  hianime: 'ani-cli',
  hianime2: 'HiAnime mirror',
  anidb: 'anidb',
  anineko: 'aniNeko',
  gogo: 'gogoanime',
  jikan: 'MyAnimeList',
  kitsu: 'Kitsu',
  aniskip: 'AniSkip',
  animethemes: 'AnimeThemes',
  anizip: 'AniZip',
};
// AniSkip sits with the metadata backends: it does not serve episodes, it times
// their opening credits, which is what the player's Skip intro button reads.
// AnimeThemes is the same kind of thing — it describes music, it is not a
// streaming source — so it sits at the end beside them.
const STATUS_ORDER = [
  ...STREAM_PROVIDERS.map((p) => p.name),
  'jikan',
  'kitsu',
  'anizip',
  'aniskip',
  'animethemes',
];

/** Sort key for status rows: sources in try-order, then metadata. */
const statusRank = (name) => {
  const i = STATUS_ORDER.indexOf(name);
  return i === -1 ? STATUS_ORDER.length : i;
};

/** Name + label + rank for every backend we probe, ready to render. */
function statusMeta() {
  return STATUS_ORDER.map((name) => ({
    name,
    label: STATUS_LABELS[name] || name,
    source: STREAM_PROVIDERS.some((p) => p.name === name),
  }));
}

const provider = (name) => PROVIDERS_BY_NAME[name];

// provider::title -> mapping { provider, animeId, title, episodes, languages, ts }
const mappingCache = new Map();
const MAPPING_TTL = 6 * 60 * 60 * 1000;

// provider::episodeId::lang -> resolved stream, so a replay (or a seek back into
// the same episode) is instant instead of re-probing every mirror again.
const streamCache = new Map();
const STREAM_TTL = 30 * 60 * 1000;

let statusCache = null;
let statusTs = 0;
let statusTtl = 90 * 1000;
let refreshPromise = null;

// ---------------------------------------------------------------------------
// status

// How long a health board is trusted. A green board is a fact about the last
// minute; a board with a *transport* failure on it is only a suspicion, and
// holding a suspicion for ninety seconds is how a working source stays greyed
// out in the footer long after the hiccup that caused it.
const STATUS_TTL_OK = 90 * 1000;
const STATUS_TTL_SHAKY = 15 * 1000;

// A probe failure that says something about the wire rather than about the
// service: the request never got an answer. Only these are worth a second try —
// re-probing a backend that just told us "my database is refusing connections"
// or "under maintenance (HTTP 503)" would only annoy it. Every provider's
// transport failures come back through lib/fetchx, whose message is
// `Network error fetching <url> (<code>)`, and every provider's catch-all wraps
// that further as "<host> unreachable: …" — so these patterns cover the lot.
const TRANSIENT_FAILURE =
  /Network error fetching|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|fetch failed|did not answer|unreachable|aborted|timeout/i;

const isTransient = (r) => Boolean(r && r.ok === false && TRANSIENT_FAILURE.test(r.detail || ''));

/** How long this board may be trusted, given what is on it. */
function boardTtlFor(results) {
  return Object.values(results).some(isTransient) ? STATUS_TTL_SHAKY : STATUS_TTL_OK;
}

async function probeOnce(p) {
  try {
    return await p.status();
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

/**
 * One probe, with a single retry when the failure was on the wire.
 *
 * The first board of a session is fetched while the process is still cold:
 * nothing has resolved these hostnames yet, no TLS session is warm, and the
 * probe burst lands next to the cache warm-up. A cold-start timeout is exactly
 * the failure that answers in 400ms on the next try — and because a down
 * provider is *skipped* further down this file rather than merely labelled, one
 * unlucky first attempt used to mean the primary ani-cli source was not tried
 * at all for the next ninety seconds. Two tries, 700ms apart, cost less than
 * that.
 */
async function probeProvider(p) {
  let r = await probeOnce(p);
  if (isTransient(r)) {
    await new Promise((res) => setTimeout(res, 700));
    r = await probeOnce(p);
  }
  return r;
}

async function providerStatus(force = false) {
  if (!force && statusCache && Date.now() - statusTs < statusTtl) return statusCache;
  if (refreshPromise) return refreshPromise; // dedupe concurrent refreshes
  refreshPromise = (async () => {
    const results = {};
    await Promise.all(
      [
        ...STREAM_PROVIDERS.map((p) => [p.name, p]),
        ['jikan', jikan],
        ['kitsu', kitsu],
        ['anizip', anizip],
        ['aniskip', aniskip],
        ['animethemes', themes],
      ].map(async ([name, p]) => {
        results[name] = await probeProvider(p);
      })
    );
    statusCache = results;
    statusTs = Date.now();
    statusTtl = boardTtlFor(results);
    return results;
  })();
  refreshPromise.finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

function getStatuses() {
  return statusCache || {};
}

/** Is this provider usable right now, per the (possibly stale) health cache? */
function looksUp(statuses, name) {
  const st = statuses[name];
  return !(st && st.ok === false);
}

// ---------------------------------------------------------------------------
// metadata (Jikan -> Kitsu)

// What people type vs what the catalogue is called. The TV/db communities
// standardised on these short forms; MAL/Kitsu search does not understand
// them, so they are expanded before hitting the wire.
const SEARCH_ALIASES = {
  aot: 'attack on titan',
  mha: 'my hero academia',
  hxh: 'hunter x hunter',
  opm: 'one punch man',
  jjk: 'jujutsu kaisen',
  ds: 'demon slayer',
  kny: 'kimetsu no yaiba',
  snk: 'shingeki no kyojin',
  sao: 'sword art online',
  mp100: 'mob psycho 100',
  bnha: 'boku no hero academia',
  fmab: 'fullmetal alchemist brotherhood',
  fma: 'fullmetal alchemist',
  clannad: 'clannad',
  eva: 'neon genesis evangelion',
  og: 'one piece',
  op: 'one piece',
  nb: 'naruto',
  bsd: 'bungo stray dogs',
  haikyuu: 'haikyuu',
  tqsl: 'quintessential quintuplets',
  jjba: 'jojo bizarre adventure',
  csm: 'chainsaw man',
  frieren: 'frieren',
  rezero: 're:zero',
  tg: 'tokyo ghoul',
  drstone: 'dr stone',
  vds: 'vinland saga',
  mgia: 'kaguya sama love is war',
  kaguya: 'kaguya sama love is war',
  spyxfamily: 'spy x family',
  sxf: 'spy x family',
  p5: 'persona 5',
  madoka: 'puella magi madoka magica',
  ngnl: 'no game no life',
  oregairu: 'my teen romantic comedy snafu',
  monogatari: 'monogatari',
  holo: 'spice and wolf',
  ippo: 'hajime no ippo',
  'k-on': 'k-on',
  kon: 'k-on',
  asui: 'sword art online',
};

/** "AOT s2" -> "attack on titan Season 2"; plain "aot" -> "attack on titan". */
function expandAliases(q) {
  const words = String(q).trim().split(/\s+/);
  const out = [];
  for (const w of words) {
    const key = w.toLowerCase().replace(/[^a-z0-9:-]/g, '');
    const bare = key.replace(/^(s|season)[-\s]?(\d+)$/i, '');
    const seasonSuffix = key.match(/^(s|season)[-\s]?(\d+)$/i);
    if (SEARCH_ALIASES[key]) out.push(SEARCH_ALIASES[key]);
    else if (seasonSuffix && SEARCH_ALIASES[bare]) out.push(`${SEARCH_ALIASES[bare]} season ${seasonSuffix[2]}`);
    else out.push(w);
  }
  return out.join(' ');
}

const searchCache = new Map(); // normalized query -> { ts, items }
const SEARCH_TTL = 15 * 60 * 1000; // repeat searches stay instant for a quarter hour

// ---------------------------------------------------------------------------
// search-result consolidation
//
// A catalogue search for "Attack on Titan" used to return a dozen cards —
// Season 2, Season 3, The Final Season, the recap movies, the OVAs — all for
// one show. Every season already lives behind its franchise's title page
// (the season dropdown), so search should answer with ONE card per franchise.

// Lower ranks win. TV seasons are the natural entry point into a franchise.
const SEARCH_TYPE_RANK = { TV: 0, ONA: 1, MOVIE: 2, SPECIAL: 3, OVA: 3, MUSIC: 4 };

/** Which season of its franchise is this title? Missing marker = first. */
function seasonNumberOf(title) {
  const t = String(title || '');
  if (/final\s+season/i.test(t)) return 90; // "The Final Season" sorts last
  const m = t.match(/season\s*(\d+)/i) || t.match(/\b(\d+)(?:st|nd|rd|th)\s+season\b/i);
  return m ? Number(m[1]) : 1;
}

/**
 * Collapse a title to its franchise key: strip season/part markers, then cut
 * at the colon ("Naruto: Shippuden" and "Naruto" share a franchise; so do
 * every "Attack on Titan: …" entry). Case, spacing and trailing marks are
 * normalized so both backends' spellings land in the same bucket.
 *
 * Trailing junk words ("… Season 3 Specials", "… Recap", "… Picture Drama")
 * are stripped too — Kitsu loves suffixing specials this way, and without
 * this they leak out as extra cards. The strip is applied repeatedly because
 * markers can stack ("… Final Season Part 2 Specials").
 */
const FRANCHISE_JUNK_RE =
  /\s*(?:the\s+final\s+season|season\s*\d+|\d+(?:st|nd|rd|th)\s+season|part\s*\d+|specials?|recap|recaps|ova|ovas?|ona|picture\s+drama|summary|compilation|chronicle|extras?)\s*$/i;

const ROMAJI_ALIASES = new Map([
  // Famous franchises Kitsu-only entries present under their romaji title.
  // Both spellings must land in the same bucket as the English one.
  ['shingeki no kyojin', 'attack on titan'],
  ['shingeki no kyotou', 'attack on titan'],
  ['boku no hero academia', 'my hero academia'],
  ['kimetsu no yaiba', 'demon slayer'],
  ['shokugeki no souma', 'food wars'],
  ['one punch man', 'one punch man'],
  ['nanatsu no taizai', 'seven deadly sins'],
  ['go toubun no hanayome', 'quintessential quintuplets'],
  ['haiyuu', 'haikyuu'],
  ['haikyuu', 'haikyuu'],
]);

function franchiseKey(title) {
  let t = String(title || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!t) return '';
  t = t.replace(/\s*[:-]?\s*the\s+final\s+season(\s*part\s*\d+)?\s*$/i, '');
  // Repeatedly peel trailing season/part/junk words, then re-check: markers
  // stack ("Season 3 Part 2 Specials") and junk can follow a marker.
  let prev = '';
  while (prev !== t) {
    prev = t;
    t = t.replace(FRANCHISE_JUNK_RE, '');
  }
  t = t.replace(/\s+part\s*\d+\s*$/i, '');
  t = t.replace(/\s+(ii|iii|iv|v|vi|vii|viii|ix|x)\s*$/i, '');
  const colon = t.indexOf(':');
  if (colon > 0) t = t.slice(0, colon);
  t = t.replace(/[\s!-]+$/, '').trim();
  return ROMAJI_ALIASES.get(t) || t;
}

/** The entry a franchise's single search card should represent it. */
function franchiseRepresentative(members) {
  return [...members].sort((a, b) => {
    // Unmapped Kitsu records (k- ids) cannot walk a franchise chain — prefer
    // entries that carry a MAL id so the card opens a real title page.
    const malPenalty = (it) => (it.malId == null ? 1 : 0);
    const rank = (it) => SEARCH_TYPE_RANK[String(it.type || '').toUpperCase()] ?? 5;
    const year = (it) => Number(it.year) || 3000;
    return (
      malPenalty(a) - malPenalty(b) ||
      rank(a) - rank(b) ||
      seasonNumberOf(a.titleEnglish || a.title) - seasonNumberOf(b.titleEnglish || b.title) ||
      year(a) - year(b)
    );
  })[0];
}

/** One card per franchise: dedupe by id, then group by franchise key. */
function consolidateFranchises(items) {
  const seen = new Set();
  const unique = [];
  for (const it of items || []) {
    if (String(it.type || '').toUpperCase() === 'MUSIC') continue; // OP/ED noise
    const idKey = String(it.malId ?? it.id ?? '');
    if (idKey && seen.has(idKey)) continue;
    if (idKey) seen.add(idKey);
    if (!(it.titleEnglish || it.title)) continue;
    unique.push(it);
  }
  // Groups keep their first position in the results; members fold into the
  // representative so "Attack on Titan" outranks where its last special sat.
  const groups = new Map();
  const order = [];
  for (const it of unique) {
    // Kitsu-only entries often carry no English title — their canonical (often
    // romaji) title is the only grouping signal, so fall back before giving up.
    const fk = franchiseKey(it.titleEnglish || '') || franchiseKey(it.title);
    if (!fk) { order.push([it]); continue; }
    if (!groups.has(fk)) { groups.set(fk, []); order.push(groups.get(fk)); }
    groups.get(fk).push(it);
  }
  const out = [];
  for (const members of order) {
    const rep = franchiseRepresentative(members);
    out.push(
      members.length > 1
        ? { ...rep, franchiseCount: members.length }
        : rep
    );
  }
  return out;
}

async function searchTitles(q) {
  const key = String(q).trim().toLowerCase();
  if (!key) return [];
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.ts < SEARCH_TTL) return hit.items;
  // Abbreviations first: "AOT" must search "attack on titan", not itself.
  const expanded = expandAliases(q);
  // Both backends in parallel: Jikan gives MyAnimeList ids, Kitsu keeps search
  // alive when MAL's search endpoint is having one of its bad days.
  let items = await Promise.all([
    jikan.search(expanded).catch(() => []),
    kitsu.search(expanded).catch(() => []),
  ]).then(([a, b]) => (a.length ? a : b));
  // An abbreviation that expanded to nothing useful (or an unknown short form
  // like "tnk") falls back to the literal query.
  if (!items.length && expanded !== q) {
    items = await Promise.all([
      jikan.search(q).catch(() => []),
      kitsu.search(q).catch(() => []),
    ]).then(([a, b]) => (a.length ? a : b));
  }
  // One card per franchise — the season dropdown handles the rest.
  items = consolidateFranchises(items).map((it) => slimListItem(it));
  if (items.length) searchCache.set(key, { ts: Date.now(), items });
  return items;
}

async function getAnime(id) {
  const key = String(id);
  if (key.startsWith('k-')) return kitsu.anime(key.slice(2));
  if (key.startsWith('jikan:')) {
    try {
      return await jikan.anime(key.slice(6));
    } catch (err) {
      // Jikan down (or timing out) should not blank a title page. Kitsu has
      // the same catalogue — resolve the MAL id through its mapping table.
      try {
        return await kitsu.animeByMalId(key.slice(6));
      } catch {
        throw err;
      }
    }
  }
  try {
    return await jikan.anime(key);
  } catch (err) {
    const items = await kitsu.search(key).catch(() => []);
    const found = items.find((i) => String(i.malId) === key);
    if (found && String(found.id).startsWith('k-')) return kitsu.anime(String(found.id).slice(2));
    throw err;
  }
}

// Last-known-good feed memory: when the primary backend is down we fall back
// to Kitsu — and *remember* that answer keyed by feed, so later requests during
// the outage are served from memory instead of re-running the failing upstream
// (timeouts, retry loops) before reaching the fallback again.
const lastGood = new Map(); // key -> { ts, value }

async function withLastGood(key, fetcher, { maxAgeMs = 10 * 60 * 1000 } = {}) {
  try {
    const value = await fetcher();
    if (value != null) lastGood.set(key, { ts: Date.now(), value });
    return value;
  } catch (err) {
    const hit = lastGood.get(key);
    if (hit && Date.now() - hit.ts < maxAgeMs) return hit.value;
    throw err;
  }
}

async function genres() {
  return withLastGood('genres', () => jikan.genres());
}

async function discover(genreId, page) {
  return withLastGood(`discover:${genreId}:${page}`, async () => {
    try {
      const r = await jikan.discover(genreId, page);
      return { ...r, items: consolidateFeedItems(r.items) };
    } catch (err) {
      const list = await jikan.genres();
      const genre = list.find((g) => Number(g.id) === Number(genreId));
      const r = await kitsu.discover(genre ? genre.name : String(genreId), page);
      return { ...r, items: consolidateFeedItems(r.items) };
    }
  });
}

/**
 * Feed items go through the same franchise consolidation as search, so the
 * home popular row shows one "Attack on Titan" card (like search does) instead
 * of a dozen separate season entries. TV-first representative picking matches
 * searchTitles exactly, so both entry points open the same page.
 */
function consolidateFeedItems(items) {
  // Consolidate first (while full records are intact), then slim: only the
  // top row keeps its synopsis, because that row becomes the home hero.
  return consolidateFranchises(items || []).map((it, i) =>
    slimListItem(it, { keepSynopsis: i === 0 })
  );
}

async function popular() {
  // Row 0 becomes the home hero, which renders its synopsis — keep it there.
  return withLastGood('popular', async () => {
    try {
      const items = await jikan.popular();
      return consolidateFeedItems(items);
    } catch (err) {
      const items = await kitsu.trending();
      return consolidateFeedItems(items);
    }
  });
}

/**
 * Currently-airing shows for the home "New episodes" row.MAL first,
 * Kitsu airing fallback. The airing flag rides along so the client can badge
 * fresh episodes.
 */
async function airing() {
  return withLastGood('airing', async () => {
    try {
      return consolidateFeedItems(await jikan.airing());
    } catch (err) {
      return consolidateFeedItems(await kitsu.airing());
    }
  });
}

/**
 * When this title's next episode airs, or null.
 *
 * Deliberately thin: it is one AniList query, cached, and a failure is simply
 * "no countdown" — a title page must never be slower because a schedule was
 * unavailable. See providers/anilist.js for the query and the wording.
 */
async function nextAiring(malId) {
  try {
    return await anilist.nextAiring(malId);
  } catch {
    return null;
  }
}

/**
 * Theatrical anime films — the Movies shelf.
 *
 * Deliberately *not* run through franchise consolidation. That pass exists so a
 * search for "Attack on Titan" yields one card instead of a dozen seasons, but
 * on a film shelf it would fold "One Piece Film: Red" back into the TV series
 * and the grid would stop being a list of films. A movie stands on its own, so
 * the rows are slimmed only.
 */
async function movies(page = 1) {
  const p = Math.max(1, Math.min(20, Number(page) || 1));
  return withLastGood(`movies:${p}`, async () => {
    let result;
    try {
      result = await jikan.movies(p);
    } catch (err) {
      result = await kitsu.movies(p);
    }
    return {
      ...result,
      items: (result.items || []).map((it, i) =>
        slimListItem(it, { keepSynopsis: i === 0 && p === 1 })
      ),
    };
  });
}

/**
 * Slim list rows for wire efficiency: cards show poster/title/year/type/score
 * only, and the home hero needs one synopsis. A 600-char synopsis + genre list
 * on every one of ~150 rows made the home payload ~85 KB; without them it is
 * far smaller and paints noticeably faster on phones. Title pages refetch the
 * full record, so nothing is lost.
 */
function slimListItem(item, { keepSynopsis = false } = {}) {
  if (!item) return item;
  const out = { ...item };
  if (!keepSynopsis) delete out.synopsis;
  delete out.genres;
  return out;
}

// ---------------------------------------------------------------------------
// private recommendations

/** Return stable ids for both MAL-shaped and Kitsu-shaped records. */
function recommendationIds(item) {
  return [item && item.id, item && item.malId]
    .filter((value) => value != null && value !== '')
    .map(String);
}

/**
 * Explainable, local-first recommendation engine.
 *
 * This intentionally does not send viewing history to an AI vendor. It builds
 * a small taste profile from the genres of recent history/favorites, asks the
 * existing catalogue for highly-rated titles in those genres, removes things
 * already seen, and returns the reason for every pick. It feels like an AI
 * shelf while keeping the user's watch history on the USB/network.
 */
async function recommendations({ history = [], favorites = [], limit = 12 } = {}) {
  const max = Math.max(1, Math.min(24, Number(limit) || 12));
  const watched = [...history, ...favorites];
  const excluded = new Set(watched.flatMap(recommendationIds));
  const seeds = watched.slice(0, 8);
  const seedInfos = await Promise.all(
    seeds.map((entry) => getAnime(entry.malId || entry.id).catch(() => null))
  );

  const genreWeights = new Map();
  const seedByGenre = new Map();
  for (const info of seedInfos.filter(Boolean)) {
    for (const genre of info.genres || []) {
      const name = String(genre).trim();
      if (!name) continue;
      genreWeights.set(name, (genreWeights.get(name) || 0) + 1);
      if (!seedByGenre.has(name)) seedByGenre.set(name, displayTitle(info));
    }
  }

  const preferredGenres = [...genreWeights.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([name, weight]) => ({ name, weight }));
  const genreIds = await genres();
  const chosen = preferredGenres
    .map((pref) => ({ ...pref, id: genreIds.find((g) => g.name.toLowerCase() === pref.name.toLowerCase())?.id }))
    .filter((g) => g.id != null);

  let candidates = [];
  if (chosen.length) {
    const rows = await Promise.all(
      chosen.map(async (genre) => {
        const row = await discover(genre.id, 1).catch(() => ({ items: [] }));
        // Kitsu's lightweight discover response does not include relationships,
        // so retain the genre that produced the candidate for explainability.
        return (row.items || []).map((item) => ({
          ...item,
          genres: item.genres && item.genres.length ? item.genres : [genre.name],
        }));
      })
    );
    candidates = rows.flat();
  }
  // A cold-start user, or a temporarily unavailable genre endpoint, still gets
  // useful picks from the same popular catalogue used by the home hero.
  if (candidates.length < max) {
    candidates = candidates.concat(await popular().catch(() => []));
  }

  const unique = new Map();
  for (const item of candidates) {
    const ids = recommendationIds(item);
    const key = ids[0];
    if (!key || ids.some((id) => excluded.has(id)) || unique.has(key)) continue;
    const matches = (item.genres || []).filter((genre) => genreWeights.has(String(genre)));
    const score = Number(item.score) || 0;
    unique.set(key, {
      ...item,
      _match: matches.length * 10 + score,
      _matches: matches,
    });
  }

  return [...unique.values()]
    .sort((a, b) => b._match - a._match)
    .slice(0, max)
    .map((item) => {
      const { _match, _matches, ...clean } = item;
      const matches = item._matches || [];
      const firstSeed = seedInfos.find(Boolean);
      // Cold-start fallback: instead of an internal label, show a small
      // summary of the title itself (type · year · episode count).
      const summary = [clean.type, clean.year, clean.episodes ? `${clean.episodes} episodes` : '']
        .filter(Boolean)
        .join(' · ');
      const reason = matches.length
        ? `Because you like ${matches.slice(0, 2).join(' + ')}`
        : firstSeed
          ? `Recommended after ${displayTitle(firstSeed)}`
          : summary || 'A top pick from the catalogue';
      return { ...clean, reason };
    });
}

// ---------------------------------------------------------------------------
// title helpers (English-first display)

/** The title to show: English when we have one (and the user wants English). */
function displayTitle(info, preferEnglish = true) {
  if (!info) return '';
  if (preferEnglish && info.titleEnglish) return info.titleEnglish;
  return info.title || info.titleEnglish || '';
}

/** The other title, for the small line under the heading. */
function altTitle(info, preferEnglish = true) {
  if (!info) return '';
  const primary = displayTitle(info, preferEnglish);
  for (const candidate of [preferEnglish ? info.title : info.titleEnglish, info.titleJapanese]) {
    if (candidate && candidate !== primary) return candidate;
  }
  return '';
}

// ---------------------------------------------------------------------------
// title -> stream provider mapping

/** The most searchable single name we have for a title. */
function englishOrRomaji(info) {
  return info.titleEnglish || info.title || '';
}

function normalize(s = '') {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

/**
 * How close is a candidate title to the one we want?
 *
 * An exact match is the whole answer. Otherwise a candidate that merely extends
 * the title is judged by how much it adds: "Frieren: Beyond Journey's End (Dub)"
 * is the same show with a track note, while "Naruto Spin-Off: Rock Lee & His
 * Ninja Pals" is a different show that merely starts with the same word. Scoring
 * the extra words is what stops a spin-off from beating the real series.
 */
function similarity(a, b) {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const [longer, shorter] = na.length >= nb.length ? [na, nb] : [nb, na];
  const extraWords = (text) => text.replace(/-/g, ' ').split(' ').filter((w) => w.length > 0).length;
  if (longer.startsWith(`${shorter} `)) {
    return Math.max(0.3, 0.95 - extraWords(longer.slice(shorter.length)) * 0.12);
  }
  if (longer.includes(shorter)) {
    const tail = longer.slice(longer.indexOf(shorter) + shorter.length);
    return Math.max(0.3, 0.82 - extraWords(tail) * 0.12);
  }
  const wa = na.split(' ').filter((w) => w.length > 2);
  const wb = nb.split(' ').filter((w) => w.length > 2);
  if (!wa.length || !wb.length) return 0;
  const common = wa.filter((w) => wb.includes(w)).length;
  return (2 * common) / (wa.length + wb.length);
}

/** Score one candidate against every name we know for the title. */
function scoreTitle(info, title) {
  return Math.max(
    similarity(info.title, title),
    similarity(info.titleEnglish || '', title),
    similarity(displayTitle(info), title),
    similarity(info.titleJapanese || '', title)
  );
}

/** Best provider result for a title — matches against both title variants. */
function pickBestMatch(info, results) {
  let best = null;
  let bestScore = 0;
  for (const r of results) {
    const score = scoreTitle(info, r.title);
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return bestScore >= 0.45 ? best : null;
}

/** Cache key for one provider's view of a title. */
const mappingKey = (p, info) =>
  `${p.name}::${normalize(displayTitle(info) || (info && info.title) || info)}`;

/**
 * The searches worth trying for one title, most specific first.
 *
 * Stream sites index by the *name they list the show under*, and their search
 * is a plain substring/title match — a long display title like "Frieren: Beyond
 * Journey's End" matches nothing, while "Frieren" finds it immediately. So a
 * title is tried through a ladder: the full English name, the part before a
 * colon, the name without its season marker, the romaji, and finally the
 * leading words. The ladder stops at the first query that returns a close match,
 * so a title that resolves on the first rung costs one search.
 */
function queryLadder(info) {
  const out = [];
  const add = (q) => {
    const s = String(q || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (s.length < 2) return;
    if (out.some((x) => x.toLowerCase() === s.toLowerCase())) return;
    out.push(s);
  };
  const english = info.titleEnglish || '';
  const romaji = info.title || '';

  for (const base of [english, romaji]) {
    if (!base) continue;
    add(base);
    // "Frieren: Beyond Journey's End" -> "Frieren"
    add(base.split(/[:–—]/)[0]);
    // "... Season 2" / "... Part 3" / "... 2nd Season" -> the bare title
    add(base.replace(/\s+(?:Season|Part|Cour)\s*\d+\s*$/i, ''));
    add(base.replace(/\s+\d+(?:st|nd|rd|th)\s+Season\s*$/i, ''));
  }
  // Leading words last: they catch titles the site lists under a shortened name.
  for (const base of [english, romaji]) {
    if (!base) continue;
    const words = base.replace(/[:–—]/g, ' ').split(/\s+/).filter(Boolean);
    add(words.slice(0, 2).join(' '));
    add(words[0]);
  }
  if (info.titleJapanese) add(info.titleJapanese);
  return out.slice(0, 8);
}

/**
 * Ask one provider for a title's episodes, reusing a recent answer.
 *
 * The title page and the player both need this, and the player used to call it
 * directly — so opening a title and pressing play searched the mirror twice and
 * re-downloaded the episode list. The cache below means the second caller is
 * free, which is most of the wait before a stream appears.
 */
async function mappingFor(p, info) {
  const key = mappingKey(p, info);
  const cached = mappingCache.get(key);
  if (cached && Date.now() - cached.ts < MAPPING_TTL) return cached;

  // Walk the query ladder and keep every candidate it turns up rather than
  // taking the first non-empty answer: a site's search can rank a spin-off or a
  // special above the series it is named after, and only comparing the whole
  // field picks the right one. A near-exact hit ends the walk early.
  const candidates = [];
  const tried = [];
  for (const q of queryLadder(info)) {
    let results = [];
    try {
      results = await p.search(q);
    } catch (err) {
      // "no results" is expected while walking the ladder; a network/host error
      // is not, so surface it straight away.
      if (/no (?:close )?title|no results|no cards|returned nothing|Not Found/i.test(err.message) === false) {
        throw err;
      }
      tried.push(q);
      continue;
    }
    for (const r of results) candidates.push({ ...r, via: `search “${q}”` });
    tried.push(q);
    let top = 0;
    for (const r of results) top = Math.max(top, scoreTitle(info, r.title));
    if (top >= 0.95) break;
  }

  // A stream site's series pages are just slugified titles, so a direct probe
  // finds the real series even when its search never surfaces it in the top
  // results ("One Piece" is buried under "One Piece: Heroines" and friends).
  if (typeof p.probeTitle === 'function') {
    try {
      const probed = await p.probeTitle(englishOrRomaji(info));
      if (probed) candidates.push({ ...probed, via: 'direct page' });
    } catch {
      /* a missed slug guess is never fatal */
    }
  }

  let match = null;
  let bestScore = 0;
  for (const c of candidates) {
    const s = scoreTitle(info, c.title);
    if (s > bestScore) {
      bestScore = s;
      match = c;
    }
  }
  if (!match || bestScore < 0.45) {
    throw new FetchError(`no close title match (tried: ${tried.join(', ') || 'nothing'})`);
  }
  const episodes = await p.episodes(match.id);
  if (!episodes.length) throw new FetchError(`${p.name}: no episodes`);
  // Which audio tracks can this title offer? Providers answer differently:
  //   anineko -> dubAvailable(seriesPath)   (dub lives in a tab on each episode)
  //   anidb   -> dubAvailable(episodeId)    (languages endpoint per episode)
  //   gogo    -> languages(seriesPath)      (dubbed episodes are their own pages)
  const languages = { sub: true, dub: false };
  try {
    if (p.name === 'hianime' && match.dubCount != null && Number.isFinite(Number(match.dubCount))) {
      // Search cards have whole-series tickers. Asking only whether episode 1
      // is dubbed incorrectly hid the Dub option on titles dubbed from later eps.
      languages.dub = Number(match.dubCount) > 0;
    } else if (p.name === 'hianime2' && match.dubCount != null && Number.isFinite(Number(match.dubCount))) {
      languages.dub = Number(match.dubCount) > 0;
    } else if (typeof p.dubAvailable === 'function' && episodes[0]) {
      languages.dub = await p.dubAvailable(episodes[0].id);
    } else if (typeof p.languages === 'function') {
      const langs = await p.languages(match.id);
      languages.dub = langs.includes('dub');
    }
  } catch {
    /* dub availability is a nicety, never a blocker */
  }
  const mapping = {
    provider: p.name,
    providerLabel: p.label,
    animeId: match.id,
    title: match.title,
    poster: match.poster || info.poster || '',
    episodes,
    languages,
    dubCount: p.name === 'hianime' || p.name === 'hianime2'
      ? (match.dubCount != null && Number.isFinite(Number(match.dubCount)) ? Number(match.dubCount) : null)
      : null,
    ts: Date.now(),
  };
  mappingCache.set(key, mapping);
  return mapping;
}

/**
 * First provider that yields episodes for a title. Used by the title page.
 * Cached for MAPPING_TTL.
 */
async function getMapping(info, opts = {}) {
  let statuses = getStatuses();
  if (!statusCache || Date.now() - statusTs > statusTtl) {
    statuses = await Promise.race([
      providerStatus(true),
      new Promise((r) => setTimeout(() => r(getStatuses()), 8000)),
    ]);
  }

  const candidates = STREAM_PROVIDERS.filter((p) => !opts.only || opts.only === p.name);
  // The health cache is a hint, not a verdict. Pass one asks the providers the
  // board calls up — the normal path, and what stops a bad probe from costing
  // time on every title. Pass two is the safety net: if every "up" provider has
  // failed, the ones the board called down get a real attempt anyway. The
  // alternative to trying them is telling the reader there are no episodes,
  // which is a much worse thing to be wrong about than to spend a second on —
  // and a source that is genuinely down fails in milliseconds, so the second
  // pass is cheap exactly when it happens.
  const passes = [
    candidates.filter((p) => looksUp(statuses, p.name)),
    candidates.filter((p) => !looksUp(statuses, p.name)),
  ];

  const errors = new Map();
  for (const pass of passes) {
    for (const p of pass) {
      try {
        return await mappingFor(p, info);
      } catch (err) {
        errors.set(p.name, err.message);
      }
    }
  }
  // Report in try-order (ani-cli's source first), not in the order things
  // happened to fail across the two passes.
  const detail = candidates.map((p) => `${p.name}: ${errors.get(p.name) || 'not tried'}`);
  const err = new FetchError(`No source listed episodes for “${displayTitle(info, false)}”. ${detail.join(' | ')}`);
  err.errors = detail;
  throw err;
}

/** Episode list + dub availability for a unified title id. */
async function episodesFor(id, opts = {}) {
  const info = await getAnime(id);
  const mapping = await getMapping(info, opts);
  return { info, mapping, languages: mapping.languages };
}

// ---------------------------------------------------------------------------
// playback

/** Pick the episode entry for a number, preferring the requested audio track. */
function pickEpisode(episodes, number, lang) {
  const same = episodes.filter((e) => Number(e.number) === Number(number));
  if (!same.length) return null;
  const want = lang === 'dub' || lang === 'eng' ? 'dub' : 'sub';
  return same.find((e) => e.lang === want) || same.find((e) => !e.lang) || same[0];
}

/** Per-episode language explicitly represented by mapping entries, if any. */
function sameEpisodeHasTrack(episodes, number, lang) {
  const same = (episodes || []).filter((e) => Number(e.number) === Number(number));
  if (!same.length) return null;
  if (same.some((e) => e.lang === lang)) return true;
  if (same.some((e) => e.lang === (lang === 'dub' ? 'sub' : 'dub'))) return false;
  return null;
}

/** Pick the source track for one episode without mistaking a title-level hint for availability. */
function resolveEpisodeLanguage(mapping, number, requested) {
  const want = requested === 'dub' ? 'dub' : 'sub';
  const episodes = (mapping && mapping.episodes) || [];
  let episode = pickEpisode(episodes, number, want);
  if (!episode) return { episode: null, lang: want };
  const explicit = sameEpisodeHasTrack(episodes, number, want);
  const tagged = episode.lang === 'dub' || episode.lang === 'sub' ? episode.lang : null;
  const titleSaysNoDub = mapping && mapping.languages && mapping.languages.dub === false;
  const hasSeriesDubCount = mapping && mapping.dubCount != null;
  const fallBackToSub = want === 'dub' && (
    tagged === 'sub' || explicit === false ||
    (tagged == null && explicit == null && titleSaysNoDub && !hasSeriesDubCount)
  );
  if (fallBackToSub) episode = episodes.find((e) => Number(e.number) === Number(number) && e.lang !== 'dub') || episode;
  return { episode, lang: fallBackToSub ? 'sub' : want };
}

/**
 * Resolve an episode to a stream.
 *
 * Walks the provider chain and keeps going when a provider has episodes but no
 * working player — that is the difference between "this mirror is thin" and
 * "playback is broken". Providers report unreachable *hosts* instead of failing
 * silently, so the caller can explain a blocked network rather than shrug.
 *
 * opts.skip: provider names already tried (the UI's "try another source"),
 * opts.only: prefer a single provider — or, with opts.fallback, pin it as the
 *            first choice and walk the rest of the chain only when it cannot
 *            serve this episode (takedown, maintenance, network filter).
 */
async function play(id, ep, lang = 'sub', opts = {}) {
  const info = await getAnime(id);
  const statuses = await Promise.race([
    providerStatus(),
    new Promise((r) => setTimeout(() => r(getStatuses()), 6000)),
  ]);
  const skip = new Set(opts.skip || []);
  // A pin is a PREFERENCE, not a prison. A source that carries the title can
  // still fail to carry *this episode* — a mirror that lost it to a takedown
  // ("we can't find the file… copyright violation" is that source's player
  // speaking), a maintenance window, a network filter. When opts.fallback is
  // set (the watch path sets it; the download path pins harder), the rest of
  // the chain is tried after the pinned source in the normal order, so an
  // episode the primary lost is served by a backup instead of erroring out —
  // and the answer carries `viaFallback` plus the provider that was asked
  // for, so the UI can say so plainly.
  const pin = opts.only;
  // The walk order: with a pin and fallback enabled the PIN goes first and the
  // rest of the chain keeps its normal order behind it. A hard pin (no
  // fallback) walks the pinned source alone. No pin: the default order.
  let chain = STREAM_PROVIDERS;
  if (pin) {
    const pinned = STREAM_PROVIDERS.find((p) => p.name === pin);
    if (pinned) {
      chain = opts.fallback ? [pinned, ...STREAM_PROVIDERS.filter((p) => p !== pinned)] : [pinned];
    }
  }
  const errors = [];
  const embeds = []; // player pages that answered, but whose stream we could not pull
  // A hard budget for the whole walk. Providers are tried in order and each one
  // costs real network time, so without a ceiling a slow mirror can leave the
  // player spinning. Once the budget is spent we hand over the best player page
  // we already have rather than keep the user waiting for a better answer.
  const deadline = Date.now() + (opts.budgetMs || 20000);

  for (const p of chain) {
    if (skip.has(p.name)) {
      errors.push(`${p.name}: skipped`);
      continue;
    }
    if (!looksUp(statuses, p.name)) {
      errors.push(`${p.name}: ${statuses[p.name].detail}`);
      continue;
    }
    if (embeds.length && Date.now() > deadline) {
      errors.push(`${p.name}: skipped (out of time — using the player page already found)`);
      break;
    }

    let mapping;
    let episode;
    try {
      mapping = await mappingFor(p, info);
      episode = pickEpisode(mapping.episodes, ep, lang);
      if (!episode) {
        errors.push(`${p.name}: episode ${ep} not listed (${mapping.episodes.length} available)`);
        continue;
      }
    } catch (err) {
      errors.push(`${p.name}: ${err.message}`);
      continue;
    }

    const requested = lang === 'dub' ? 'dub' : 'sub';
    // Track availability may be title-wide (search tickers), whereas only this
    // episode can be resolved here. If the provider explicitly tags duplicate
    // episode entries by language, trust that per-episode data over the title
    // flag, so a partial dub never suppresses the episodes that are dubbed.
    // A title-wide availability flag is only a hint: prefer a per-episode tag
    // where present, and otherwise still let the provider resolve the requested
    // language when the title reports dub episodes.
    const languageChoice = resolveEpisodeLanguage(mapping, ep, requested);
    episode = languageChoice.episode;
    const useLang = languageChoice.lang;
    const finish = (stream, playedLang) => ({
      info,
      mapping,
      episode,
      languages: mapping.languages,
      lang: playedLang,
      requestedLang: requested,
      langFallback: playedLang !== requested || Boolean(stream.langFallback),
      stream,
      providerName: p.name,
      providerLabel: p.label,
      // Served by a backup after the preferred source could not — what the
      // player banner reads.
      viaFallback: Boolean(pin) && p.name !== pin,
      requestedProvider: pin || null,
    });

    // A stream we resolved recently for this exact episode + track is still good;
    // re-probing six mirrors to arrive at the same player is pure waiting.
    const cacheKey = `${p.name}::${episode.id}::${useLang}`;
    const cachedStream = streamCache.get(cacheKey);
    if (cachedStream && Date.now() - cachedStream.ts < STREAM_TTL) {
      return finish(cachedStream.stream, cachedStream.playedLang);
    }

    try {
      const stream = await p.resolve(episode.id, useLang);
      const playedLang = stream.langFallback || useLang;
      streamCache.set(cacheKey, { stream, playedLang, ts: Date.now() });
      return finish(stream, playedLang);
    } catch (err) {
      if (err.embedFallback) {
        embeds.push({ provider: p, mapping, episode, stream: err.embedFallback, requested: useLang });
      }
      errors.push(`${p.name}: ${err.message}`);
      // Mirrors are often missing one track. Whether it was the dub the user
      // asked for or the subtitled original, playing the track that *does* exist
      // and saying so beats failing the whole title — the client shows which
      // audio is playing. Skipped when we already switched tracks above for a
      // title with no dub: the other track there is the one that does not exist.
      if (!err.embedFallback && useLang === requested) {
        const other = requested === 'dub' ? 'sub' : 'dub';
        const otherKey = `${p.name}::${episode.id}::${other}`;
        try {
          const cachedOther = streamCache.get(otherKey);
          let stream;
          if (cachedOther && Date.now() - cachedOther.ts < STREAM_TTL) {
            stream = cachedOther.stream;
          } else {
            stream = await p.resolve(episode.id, other);
            streamCache.set(otherKey, { stream, playedLang: other, ts: Date.now() });
          }
          return finish({ ...stream, langFallback: other }, other);
        } catch (otherErr) {
          if (otherErr.embedFallback) {
            embeds.push({
              provider: p,
              mapping,
              episode,
              stream: { ...otherErr.embedFallback, langFallback: other },
              requested: other,
            });
          }
          errors.push(`${p.name} (${other}): ${otherErr.message}`);
        }
      }
    }
  }

  // Nothing verifiable. If a provider gave us a player page that at least
  // answered, hand that over with a warning instead of a dead end.
  if (embeds.length) {
    // When the chain ran because a pin could not serve the episode, the embed
    // a BACKUP provider produced is the honest answer — the caller reports the
    // fallback either way.
    const pick = embeds.find((e) => e.provider.name !== pin) || embeds[0];
    const stream = { ...pick.stream, embed: true, unverified: true };
    if (pick.stream.langFallback) stream.langFallback = pick.stream.langFallback;
    // Remember the player page we settled on. Without this the next play of the
    // same episode walked the whole provider chain again — the embed is a real
    // result, so it belongs in the cache with the direct streams.
    streamCache.set(`${pick.provider.name}::${pick.episode.id}::${pick.requested}`, {
      stream,
      playedLang: stream.langFallback || pick.requested,
      ts: Date.now(),
    });
    return {
      info,
      mapping: pick.mapping,
      episode: pick.episode,
      languages: pick.mapping.languages,
      lang: stream.langFallback || pick.requested,
      requestedLang: pick.requested,
      langFallback: Boolean(stream.langFallback),
      stream,
      providerName: pick.provider.name,
      providerLabel: pick.provider.label,
      viaFallback: Boolean(pin) && pick.provider.name !== pin,
      requestedProvider: pin || null,
      attempts: errors,
    };
  }

  const err = new FetchError(
    `No playable source for “${displayTitle(info, false)}” episode ${ep}. ${errors.join(' | ')}`
  );
  err.errors = errors;
  err.blockedHosts = hosts.blockedHosts();
  err.filtered = hosts.networkLooksFiltered();
  throw err;
}

module.exports = {
  jikan,
  kitsu,
  hianime,
  anidb,
  anineko,
  gogo,
  provider,
  STREAM_PROVIDERS,
  STATUS_LABELS,
  STATUS_ORDER,
  statusRank,
  statusMeta,
  providerStatus,
  getStatuses,
  boardTtlFor,
  isTransient,
  STATUS_TTL_OK,
  STATUS_TTL_SHAKY,
  studios,
  searchTitles,
  getAnime,
  genres,
  discover,
  popular,
  airing,
  nextAiring,
  movies,
  themes,
  recommendations,
  episodesFor,
  getMapping,
  play,
  pickEpisode,
  sameEpisodeHasTrack,
  resolveEpisodeLanguage,
  displayTitle,
  altTitle,
  blockedHosts: hosts.blockedHosts,
  networkLooksFiltered: hosts.networkLooksFiltered,
};
