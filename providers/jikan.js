'use strict';
// jikan.js — metadata provider backed by the public Jikan API (MyAnimeList).
// Rock-solid for search suggestions, title info, genres and discovery.
// Only metadata here — playback is resolved by the stream providers (anidb/gogo).

const { httpRequest, withRetry, FetchError, decodeEntities } = require('../lib/fetchx');

const BASE = 'https://api.jikan.moe/v4';
const MIN_INTERVAL = 380; // ms between requests (Jikan: 3 req/s) — keep well under
// MAL often leaves `title_english` empty and ships the romaji as `title`.
// These are the mainstream titles where that matters, checked against the
// official English releases (not transliteration guesses).
const ENGLISH_TITLE_ALIASES = {
  'boku no hero academia': 'My Hero Academia',
  'boku no hero academia 2': 'My Hero Academia Season 2',
  'boku no hero academia 3': 'My Hero Academia Season 3',
  'boku no hero academia 4': 'My Hero Academia Season 4',
  'boku no hero academia 5': 'My Hero Academia Season 5',
  'boku no hero academia 6': 'My Hero Academia Season 6',
  'boku no hero academia 7': 'My Hero Academia Season 7',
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
  'shingeki no kyojin season 2': 'Attack on Titan Season 2',
  'shingeki no kyojin season 3': 'Attack on Titan Season 3',
  'shingeki no kyojin: the final season': 'Attack on Titan: The Final Season',
  'shingeki no kyojin: the final season part 2': 'Attack on Titan: The Final Season Part 2',
  'one punch man': 'One Punch Man',
  'one punch man 2': 'One Punch Man Season 2',
  'one punch man 3': 'One Punch Man Season 3',
  'tokyo ghoul': 'Tokyo Ghoul',
  'tokyo ghoul:re': 'Tokyo Ghoul: re',
  'haikyuu!!': 'Haikyu!!',
  'haikyuu!! second season': 'Haikyu!! Season 2',
  'haikyuu!! third season': 'Haikyu!! Season 3',
  'haikyuu!! to the top': 'Haikyu!! To the Top',
  'nanatsu no taizai': 'The Seven Deadly Sins',
  'nanatsu no taizai: imashime no fukkatsu': 'The Seven Deadly Sins: Revival of the Commandments',
  'sword art online': 'Sword Art Online',
  'sword art online ii': 'Sword Art Online II',
  'Youjo Senki': 'Saga of Tanya the Evil',
  'tensei shitara slime datta ken': 'That Time I Got Reincarnated as a Slime',
  'tensei shitara slime datta ken 2nd season': 'That Time I Got Reincarnated as a Slime Season 2',
  're:zero kara hajimeru isekai seikatsu': 'Re:ZERO -Starting Life in Another World-',
  're:zero kara hajimeru isekai seikatsu 2nd season': 'Re:ZERO -Starting Life in Another World- Season 2',
  're:zero kara hajimeru isekai seikatsu 3rd season': 'Re:ZERO -Starting Life in Another World- Season 3',
  'kaguya-sama wa kokurasetai: tensai-tachi no renai zunousen': 'Kaguya-sama: Love is War',
  'kaguya-sama wa kokurasetai? tensai-tachi no renai zunousen': 'Kaguya-sama: Love is War Season 2',
  'kaguya-sama wa kokurasetai: ultra romantic': 'Kaguya-sama: Love is War -Ultra Romantic-',
  'mob psycho 100': 'Mob Psycho 100',
  'mob psycho 100 ii': 'Mob Psycho 100 II',
  'mob psycho 100 iii': 'Mob Psycho 100 III',
  'vinland saga': 'Vinland Saga',
  'vinland saga season 2': 'Vinland Saga Season 2',
  'dr. stone': 'Dr. Stone',
  'dr. stone: stone wars': 'Dr. Stone: Stone Wars',
  'dr. stone: new world': 'Dr. Stone: New World',
  'enen no shouboutai': 'Fire Force',
  'enen no shouboutai: ni no shou': 'Fire Force Season 2',
  'dai-san enen no shouboutai': 'Fire Force Season 3',
  'gotoubun no hanayome': 'The Quintessential Quintuplets',
  'gotoubun no hanayome ∫∫': 'The Quintessential Quintuplets Season 2',
  '5-toubun no hanayome': 'The Quintessential Quintuplets',
  '5-toubun no hanayome ∫∫': 'The Quintessential Quintuplets Season 2',
  'shokugeki no souma': 'Food Wars!: Shokugeki no Soma',
  'megalo box': 'Megalobox',
  'hajime no ippo': 'Hajime no Ippo: The Fighting!',
  'ansatsu kyoushitsu': 'Assassination Classroom',
  'ansatsu kyoushitsu second season': 'Assassination Classroom Season 2',
  'owari no seraph': 'Seraph of the End: Vampire Reign',
  'kuroko no basket': 'Kuroko\'s Basketball',
  'kuroko no basket 2nd season': 'Kuroko\'s Basketball Season 2',
  'kuroko no basket 3rd season': 'Kuroko\'s Basketball Season 3',
  'steins;gate': 'Steins;Gate',
  'code geass: hangyaku no lelouch': 'Code Geass: Lelouch of the Rebellion',
  'code geass: hangyaku no lelouch r2': 'Code Geass: Lelouch of the Rebellion R2',
  'death parade': 'Death Parade',
  'monogatari series: second season': 'Monogatari Series: Second Season',
  'fate/zero': 'Fate/Zero',
  'fate/stay night: unlimited blade works': 'Fate/stay night: Unlimited Blade Works',
  'jigokuraku': 'Hell\'s Paradise',
  'sousou no frieren': 'Frieren: Beyond Journey\'s End',
  'kusuriya no hitorigoto': 'The Apothecary Diaries',
};

function englishTitle(title) {
  const value = decodeEntities(title || '');
  const trimmed = value.trim();
  const alias = ENGLISH_TITLE_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;
  // "X 2nd Season" / "X Season 2" / "X Part 2" → "X Season 2" so franchises
  // read consistently even when MAL styles the suffix differently.
  let m = trimmed.match(/^(.*?),?\s*(\d+)(?:nd|rd|th)\s+Season$/i) || trimmed.match(/^(.*?),?\s*Season\s*(\d+)$/i);
  if (m) return `${m[1].trim()} Season ${m[2]}`;
  m = trimmed.match(/^(.*?),?\s*Part\s*(\d+)$/i);
  if (m) return `${m[1].trim()} Part ${m[2]}`;
  return value;
}

const CACHE_TTL = {
  // Upstream data is slow to change (catalogue rows, season chains) and these
  // feeds cost a full round trip on a cold visit — cache them aggressively.
  search: 5 * 60 * 1000,
  anime: 30 * 60 * 1000,
  discover: 30 * 60 * 1000,
  popular: 60 * 60 * 1000,
};

let lastRequest = 0;
const cache = new Map(); // key -> { ts, value }

// Circuit breaker for MAL's flaky endpoints (they 504 in bursts). Three
// consecutive 5xx responses open it for a minute: calls fail fast — serving
// stale cache or the Kitsu fallback — instead of each one burning seconds in
// 504 retries. Callers already fall back to Kitsu, so an open breaker makes
// those fallbacks instant. A healthy answer re-arms it.
let sickUntil = 0;
let sickHits = 0;

// Serialize *all* callers through one promise chain. Firing several requests in
// parallel (the home page loads five genre rows at once) used to defeat the
// interval check — every caller read the same `lastRequest` and then all went
// out together, which tripped Jikan's 3 req/s limit and took metadata down with
// it. Chaining makes concurrent calls queue instead of burst.
let queue = Promise.resolve();
function rateLimit() {
  queue = queue.then(async () => {
    const wait = MIN_INTERVAL - (Date.now() - lastRequest);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequest = Date.now();
  });
  return queue;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jikanGet(path, ttlKey, ttl) {
  const cached = cache.get(ttlKey);
  if (cached && Date.now() - cached.ts < ttl) return cached.value;
  if (Date.now() < sickUntil) {
    if (cached) return cached.value; // stale beats waiting out the breaker
    throw new FetchError('Jikan is cooling down (MAL is erroring)', { status: 503 });
  }

  // A 429 is transient: Jikan asks us to slow down, not to go away. Retry it
  // with backoff (respecting Retry-After) before giving up. 5xx gets one
  // retry too — MAL's CDN throws brief 502/504s under load.
  for (let attempt = 0; attempt < 4; attempt++) {
    await rateLimit();
    let res;
    try {
      // Jikan's edge occasionally drops a connection (ETIMEDOUT/ECONNRESET)
      // and then answers fine — retry network-level failures too.
      res = await withRetry(() => httpRequest(`${BASE}${path}`, { timeout: 15000 }), { attempts: 2 });
    } catch (err) {
      if (cached) return cached.value; // serve stale rather than fail the page
      throw new FetchError(`Jikan unreachable: ${err.message}`, { cause: err });
    }
    if (res.status === 429) {
      const after = parseFloat(res.headers && res.headers['retry-after']);
      await sleep(Number.isFinite(after) ? Math.min(after * 1000, 4000) : 700 * (attempt + 1));
      continue;
    }
    if (res.status >= 500 && attempt < 1) {
      // MAL's CDN intermittently answers 502/504 for a few seconds. One short
      // retry turns most of those into a normal response — more retries just
      // stack latency when MAL is properly down.
      await sleep(650);
      continue;
    }
    if (!res.ok) {
      if (res.status >= 500) {
        if (++sickHits >= 3) {
          sickUntil = Date.now() + 60 * 1000;
          sickHits = 0;
        }
      }
      if (cached) return cached.value; // upstream 5xx — stale data beats no page
      throw new FetchError(`Jikan HTTP ${res.status} for ${path}`, { status: res.status });
    }
    const body = await res.text();
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      if (cached) return cached.value;
      throw new FetchError('Jikan returned invalid JSON');
    }
    cache.set(ttlKey, { ts: Date.now(), value: json });
    sickHits = 0; // a healthy answer re-arms the breaker
    return json;
  }
  if (cached) return cached.value;
  throw new FetchError('Jikan rate limit hit', { status: 429 });
}

/** Does MAL itself call this adult? Used to keep the private shelf private. */
function isAdultAnime(a) {
  const rating = String((a && a.rating) || '').toLowerCase();
  if (rating.includes('rx') || rating.includes('hentai')) return true;
  return ((a && a.genres) || []).some((g) => /hentai/i.test(String((g && g.name) || '')));
}

function mapAnime(a) {
  return {
    id: `jikan:${a.mal_id}`,
    malId: a.mal_id,
    title: decodeEntities(a.title || ''),
    titleEnglish: englishTitle(a.title_english || a.title) || undefined,
    titleJapanese: decodeEntities(a.title_japanese || '') || undefined,
    poster: (a.images && a.images.jpg && a.images.jpg.large_image_url) || '',
    score: a.score || null,
    year: a.year || null,
    episodes: a.episodes != null ? a.episodes : null,
    type: a.type || null,
    rating: a.rating || null,
    isAdult: isAdultAnime(a),
    // The weekly broadcast slot, when the catalogue states one. It is what the
    // calendar groups by; a finished title carries no broadcast and simply has
    // no day. Kept as the catalogue's own string so nothing here has to own a
    // second copy of the weekday vocabulary (see calendar.js).
    broadcastDay: (a.broadcast && a.broadcast.day) || null,
    broadcastTime: (a.broadcast && a.broadcast.time) || null,
    genres: (a.genres || []).map((g) => g.name),
    synopsis: a.synopsis ? a.synopsis.replace(/\s+/g, ' ').slice(0, 600) : '',
  };
}

async function search(q, limit = 12, { adult = false } = {}) {
  const json = await jikanGet(
    // `sfw=true` is the default everywhere else. The private shelf asks for the
    // unfiltered page, then marks what is adult itself.
    `/anime?q=${encodeURIComponent(q)}&limit=${limit}&sfw=${adult ? 'false' : 'true'}`,
    `search:${adult ? 'all' : 'safe'}:${q.toLowerCase()}`,
    CACHE_TTL.search
  );
  return (json.data || []).map(mapAnime);
}

// ---- franchise walk ---------------------------------------------------
//
// The relation graph is walked once per *franchise*, not once per page: every
// season of a series shares the same member set, so opening Season 3 after
// Season 1 must not pay for the walk again. `franchiseCache` holds the fully
// walked season chain, keyed by the MAL id of the chain's canonical first
// entry — the newest season reaches the same chain through its prequel edges.
// With this, every My Hero Academia / Attack on Titan page lists *all* of the
// series' seasons in its dropdown, because the first page that walked the
// chain cached it for its siblings.
const franchiseCache = new Map(); // firstMalId -> { v, ts, seasons }
const FRANCHISE_TTL = 60 * 60 * 1000;
// Bumped when the walk logic itself changes, so chains cached by an older
// strategy are re-walked instead of served forever.
const FRANCHISE_VERSION = 2;

async function anime(malId) {
  // `/full` carries the relation graph, but it is also Jikan's most expensive
  // page and the one most often stuck in a 504 loop while its cache rebuilds.
  // Cascade: /full → plain record → Kitsu-by-MAL-id, so the title page itself
  // never dies with the metadata backend.
  let a = null;
  let relations = [];
  let selfDegraded = false; // self record came from a fallback (no relation edges)
  try {
    const json = await jikanGet(`/anime/${malId}/full`, `anime:${malId}`, CACHE_TTL.anime);
    a = json.data;
    relations = (a && a.relations) || [];
  } catch {
    try {
      const json = await jikanGet(`/anime/${malId}`, `animePlain:${malId}`, CACHE_TTL.anime);
      a = json.data;
      selfDegraded = true;
    } catch {
      const k = await kitsuFallback(malId);
      if (!k) throw new FetchError(`Jikan: no anime ${malId}`);
      a = k;
      selfDegraded = true;
    }
  }
  if (!a) throw new FetchError(`Jikan: no anime ${malId}`);
  const m = mapAnime(a);
  // A previously walked chain for THIS title satisfies the page immediately —
  // even when /full is 504ing right now, because the chain was cached on a
  // visit where it answered.
  const selfChain = franchiseCache.get(String(a.mal_id));
  if (selfChain && selfChain.v === FRANCHISE_VERSION && Date.now() - selfChain.ts < FRANCHISE_TTL) {
    m.seasons = selfChain.members.map((s) => ({
      ...s,
      current: String(s.malId) === String(a.mal_id),
      relation: String(s.malId) === String(a.mal_id) ? 'Current' : s.relation,
    }));
    m.episodeTitles = await episodeTitles(a.mal_id);
    return m;
  }
  m.trailer = a.trailer && a.trailer.embed_url ? a.trailer.embed_url : null;
  m.studios = (a.studios || []).map((s) => s.name);
  m.status = a.status || null;
  m.duration = a.duration || null;
  m.rating = a.rating || null;
  // Jikan's relation graph is only one hop deep, so opening Season 3 used to
  // lose Season 1 entirely (its edge points at Season 2, which is not on the
  // page). Walk Prequel/Sequel edges transitively instead, and keep only
  // TV/ONA entries so movies and specials never become a fake season.
  //
  // A chain already walked by a sibling season is reused verbatim — opening
  // MHA Season 4 after someone visited Season 1 costs zero relation requests.
  // Seed the walk from the title's own relation edges. A degraded record
  // (plain endpoint / Kitsu fallback) has none, so the walk starts empty —
  // the chain still renders, just without relatives until MAL heals.
  const seasonsById = new Map();
  const selfType = ['TV', 'ONA'].includes(a.type) ? a.type : 'TV';
  seasonsById.set(String(a.mal_id), {
    id: `jikan:${a.mal_id}`,
    malId: a.mal_id,
    title: displaySeasonTitle(m),
    titleEnglish: displaySeasonTitle(m),
    relation: 'Current',
    current: true,
    year: m.year || null,
    type: selfType,
  });
  // Queue of [malId, relation] pairs to resolve, seeded from this title.
  const queue = [];
  for (const group of relations) {
    if (!['Prequel', 'Sequel'].includes(group.relation)) continue;
    for (const entry of group.entry || []) {
      if (entry.type === 'anime' && entry.mal_id != null) queue.push([entry.mal_id, group.relation]);
    }
  }
  const seen = new Set([String(a.mal_id)]);
  // Set when any member could not be resolved this pass — such a walk must
  // not be cached as the franchise's chain (see the cache condition below).
  let walkFailed = false;
  // Cap the walk: long franchises (Fate) can be dozens of hops, and each hop is
  // a Jikan request. 16 seasons covers every mainstream TV chain comfortably.
  const MAX_SEASONS = 16;
  while (queue.length && seasonsById.size < MAX_SEASONS) {
    const [malId, relation] = queue.shift();
    if (seen.has(String(malId))) continue;
    seen.add(String(malId));
    // A sibling season may have already walked this franchise — if so, its
    // cached chain IS this chain. Absorb the members and stop walking.
    const cachedChain = franchiseCache.get(String(malId));
    if (cachedChain && cachedChain.v === FRANCHISE_VERSION && Date.now() - cachedChain.ts < FRANCHISE_TTL) {
      for (const member of cachedChain.members) {
        if (!seasonsById.has(String(member.malId))) seasonsById.set(String(member.malId), { ...member });
      }
      continue;
    }
  let item = null;
  let degraded = false; // member built from the Kitsu fallback (no relation edges)
    try {
      // `/full` matters here: Jikan's plain anime endpoint omits `relations`,
      // which would end the walk after the first hop.
      const detail = await jikanGet(`/anime/${malId}/full`, `relation:${malId}`, CACHE_TTL.anime);
      item = detail && detail.data;
    } catch {
      // MAL 504s are usually momentary — one retry before giving up on this
      // branch, so a brief blip doesn't amputate half the franchise.
      try {
        const detail = await jikanGet(`/anime/${malId}/full`, `relation:${malId}`, CACHE_TTL.anime);
        item = detail && detail.data;
      } catch {
        // Jikan's cache for this id is down (its 504s can persist for a while).
        // Kitsu's MAL-mapping table is a separate service — use it so the
        // dropdown still lists the season instead of silently dropping it.
        try {
          const k = await kitsuFallback(malId);
          if (k) { item = k; degraded = true; walkFailed = true; }
        } catch { walkFailed = true; }
      }
    }
    if (!item) continue;
    if (!['TV', 'ONA'].includes(item.type)) continue;
    const mapped = mapAnime(item);
    seasonsById.set(String(malId), {
      id: `jikan:${malId}`,
      malId,
      title: englishTitle(item.title_english || item.title || ''),
      titleEnglish: englishTitle(item.title_english || item.title || '') || undefined,
      relation,
      current: false,
      year: item.year || null,
      type: item.type,
      poster: mapped.poster,
    });
    // A Kitsu-sourced member carries no relation graph, so the walk cannot
    // continue *through* it — but edges from its other neighbours still land
    // in the queue, and once MAL heals the full chain returns.
    if (degraded) continue;
    for (const group of item.relations || []) {
      if (!['Prequel', 'Sequel'].includes(group.relation)) continue;
      for (const entry of group.entry || []) {
        if (entry.type === 'anime' && entry.mal_id != null) queue.push([entry.mal_id, group.relation]);
      }
    }
  }
  // Successor probing: relations are not the only source of truth. MAL's
  // search endpoint answers "<base> Season N+1" reliably even while the
  // per-id relation pages are stuck in 504 loops, so a franchise chain can be
  // completed by probing the next numbers off the highest season seen. Each
  // probe is one cached search; a clean miss ends the loop naturally.
  let base = null;
  let maxN = 0;
  for (const s of seasonsById.values()) {
    const t = s.titleEnglish || s.title || '';
    const nm = t.match(/^(.*?)\s*Season\s*(\d+)$/i);
    if (nm) {
      if (!base) base = nm[1];
      if (Number(nm[2]) > maxN) maxN = Number(nm[2]);
    }
  }
  // A franchise root carries no "Season" marker ("My Hero Academia"), but its
  // sequels are still "<root> Season 2, 3, …". Probe from the root title too —
  // one extra search when there are truly no sequels, a complete chain when
  // there are.
  if (!base && maxN === 0) {
    const self = seasonsById.get(String(a.mal_id));
    const t = self ? self.titleEnglish || self.title : '';
    if (t && !/[:：(]/.test(t)) {
      base = t;
      maxN = 1;
    }
  }
  if (maxN >= 1 && base) {
    for (let n = maxN + 1; n <= maxN + 6 && seasonsById.size < MAX_SEASONS; n++) {
      const wanted = `${base} Season ${n}`;
      let found = null;
      let probeErrored = false;
      try {
        const res = await search(wanted, 8);
        found = (res || []).find(
          (r) => ['TV', 'ONA'].includes(r.type) && englishTitle(r.titleEnglish || r.title || '') === wanted
        );
      } catch {
        probeErrored = true;
      }
      if (!found) {
        // Jikan's search is a frequent 504 victim. Kitsu's catalogue is a
        // separate service that usually answers while MAL is sick, and its
        // search results carry MAL ids via the mapping table.
        try {
          const kitsu = require('./kitsu');
          const res = await kitsu.search(wanted, 8);
          const tail = new RegExp(`season\\s*${n}\\b`, 'i');
          found = (res || []).find((r) => {
            if (r.malId == null || !['TV', 'ONA'].includes(String(r.type || ''))) return false;
            const t = englishTitle(r.titleEnglish || r.title || '');
            return t === wanted ||
              (t.toLowerCase().includes(base.toLowerCase()) && tail.test(t));
          });
        } catch {
          /* both catalogues down for this probe */
        }
      }
      if (!found) {
        // A probe that ERRORED (rather than cleanly missing) leaves the walk
        // incomplete — the next visit retries instead of caching a short chain.
        if (probeErrored) walkFailed = true;
        break;
      }
      if (seasonsById.has(String(found.malId))) continue;
      seasonsById.set(String(found.malId), {
        id: `jikan:${found.malId}`,
        malId: found.malId,
        title: englishTitle(found.titleEnglish || found.title),
        titleEnglish: englishTitle(found.titleEnglish || found.title),
        relation: 'Sequel',
        current: false,
        year: found.year || null,
        type: found.type,
        poster: found.poster || '',
      });
    }
  }
  m.seasons = [...seasonsById.values()];
  // Register the chain for every member so the next season's page (and any
  // other visitor's) reuses this walk. The chain's own root is labeled
  // Prequel so viewers further along the chain still sort it first; the
  // viewer-specific "Current" flag is applied per request, never stored.
  //
  // A walk that lost members to upstream failures must not pin a truncated
  // chain onto the franchise: any member fetch that failed marks the walk
  // incomplete, and the next visitor retries instead of inheriting the short
  // chain. (Probes that merely miss are a natural chain end, not a failure.)
  if (m.seasons.length >= 2 && !walkFailed) {
    const now = Date.now();
    for (const season of m.seasons) {
      franchiseCache.set(String(season.malId), {
        v: FRANCHISE_VERSION,
        ts: now,
        members: m.seasons.map((s) => ({
          ...s,
          current: false,
          relation: s.current ? 'Prequel' : s.relation,
        })),
      });
    }
  }
  // MAL's own episode titles, so the player and episode grid show names.
  m.episodeTitles = await episodeTitles(a.mal_id);
  return m;
}

function displaySeasonTitle(item) {
  return item.titleEnglish || item.title || 'Current season';
}

// MAL anime genre ids (stable, official list)
const GENRES = [
  { id: 1, name: 'Action' },
  { id: 2, name: 'Adventure' },
  { id: 4, name: 'Comedy' },
  { id: 8, name: 'Drama' },
  { id: 10, name: 'Fantasy' },
  { id: 14, name: 'Horror' },
  { id: 22, name: 'Romance' },
  { id: 24, name: 'Sci-Fi' },
  { id: 36, name: 'Slice of Life' },
  { id: 30, name: 'Sports' },
  { id: 37, name: 'Supernatural' },
  { id: 40, name: 'Psychological' },
  { id: 7, name: 'Mystery' },
  { id: 38, name: 'Military' },
  { id: 19, name: 'Music' },
  { id: 15, name: 'Kids' },
];

async function genres() {
  return GENRES.map((g) => ({ ...g }));
}

async function discover(genreId, page = 1) {
  // min_score weeds out the long tail of unrated entries so a genre row leads
  // with titles people actually rate highly.
  const json = await jikanGet(
    `/anime?genres=${genreId}&order_by=score&sort=desc&sfw=true&min_score=7&limit=24&page=${page}`,
    `discover:${genreId}:${page}`,
    CACHE_TTL.discover
  );
  return {
    items: (json.data || []).map(mapAnime),
    hasNext: !!(json.pagination && json.pagination.has_next_page),
  };
}

/**
 * MAL's own episode titles for one anime: { "1": "Romance Dawn...", ... }.
 * Fetched in one request alongside the anime's episodes listing; a failure is
 * the caller's problem (it falls back to plain numbers).
 */
async function episodeTitles(malId) {
  try {
    const json = await jikanGet(`/anime/${malId}/episodes`, `eps:${malId}`, CACHE_TTL.anime);
    const titles = {};
    for (const ep of json.data || []) {
      if (ep.mal_id != null && ep.title) titles[String(ep.mal_id)] = decodeEntities(ep.title);
    }
    return titles;
  } catch {
    return {};
  }
}

/**
 * Kitsu carries the same catalogue with its own MAL-id mapping table, backed
 * by a separate service. When Jikan's per-id cache 504s (the outage can
 * persist for hours), a season record can still be assembled from Kitsu so
 * the franchise dropdown keeps every entry. Shaped like the slice of a Jikan
 * `/full` record the season walk consumes.
 */
async function kitsuFallback(malId) {
  try {
    const kitsu = require('./kitsu'); // lazy: avoids load-order coupling
    const info = await kitsu.animeByMalId(malId);
    const typeMap = { MOVIE: 'Movie', SPECIAL: 'Special', OVA: 'OVA', ONA: 'ONA', TV: 'TV' };
    const type = typeMap[String(info.type || 'TV').toUpperCase()] || 'TV';
    return {
      mal_id: Number(malId),
      title: info.title || '',
      title_english: info.titleEnglish || info.title || '',
      type,
      year: info.year || null,
      images: { jpg: { large_image_url: info.poster || '' } },
      relations: [], // Kitsu record carries no relation graph
    };
  } catch {
    return null;
  }
}

async function popular(limit = 20) {
  const json = await jikanGet(
    `/top/anime?limit=${limit}&filter=bypopularity`,
    'popular',
    CACHE_TTL.popular
  );
  return (json.data || []).map(mapAnime);
}

/**
 * Shows airing this season — the "New episodes" feed. Airing entries carry
 * the day of their next broadcast, which the card renders as a "NEW EP"
 * badge. Cached for a short time only: this is the one feed that should feel
 * live.
 */
async function airing(limit = 20) {
  const json = await jikanGet(
    `/seasons/now?limit=${limit}&sfw=true`,
    'airing',
    10 * 60 * 1000
  );
  return (json.data || []).map(mapAnime);
}

/**
 * Theatrical films, by popularity.
 *
 * `type=movie` is a MAL-side filter, so the row is genuinely films rather than
 * TV specials that happen to be one long episode. These play through exactly
 * the same provider stack as any other title — gogoanime and the ani-cli
 * source both carry films — which is what makes a separate shelf worth having.
 */
async function movies(page = 1, limit = 24) {
  const json = await jikanGet(
    `/top/anime?type=movie&filter=bypopularity&limit=${limit}&page=${page}`,
    `movies:${page}`,
    CACHE_TTL.popular
  );
  const items = (json.data || []).map(mapAnime);
  const hasNext = Boolean(json.pagination && json.pagination.has_next_page);
  return { items, hasNext, page };
}

/**
 * Health probe. Jikan proxies MyAnimeList, so a 504 here means MAL is having a
 * moment — the service itself is up and our other calls still work. Only a
 * transport failure counts as offline, and that gets a retry first.
 */
async function status() {
  try {
    const res = await withRetry(() => httpRequest(`${BASE}/anime/1`, { timeout: 9000 }), {
      attempts: 3,
      delay: 500,
    });
    if (res.ok) return { ok: true, detail: 'online' };
    if (res.status === 429) return { ok: true, detail: 'online (rate limited)' };
    if (res.status >= 500) return { ok: true, detail: `reachable (upstream HTTP ${res.status})` };
    return { ok: false, detail: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

module.exports = { name: 'jikan', search, anime, genres, discover, popular, movies, airing, status };
