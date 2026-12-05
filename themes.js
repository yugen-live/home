'use strict';
// themes.js — anime openings and endings, powered by the AnimeThemes API.
//
// The Music tab is the one shelf that is not an episode. An OP/ED is a piece of
// music with a three-minute music video, and AnimeThemes hosts exactly that:
// every theme as a plain file (`https://v.animethemes.moe/…​.webm`) next to the
// song title, the artists, the episodes it covers and a cover image for the
// series. No API key, no auth, no playlist to resolve.
//
// Because those links are plain progressive files rather than HLS, the client
// plays them in a bare <video> through the existing /proxy route — the same
// token-guarded path every poster and stream already uses. Nothing about the
// player had to change for this.
//
// Two lookups matter here:
//
//   search(q)        — the user typed something. One request.
//   themesFor(name)  — a series we already know the romaji name of (the shelf,
//                      or the popular feed). Exact `filter[name]` first, then a
//                      fuzzy `q=` search, because MAL romanisation and
//                      AnimeThemes' spellings drift apart now and then.
//
// Everything is cached: theme lists barely change, and the landing shelf fires
// several lookups at once.

const { FetchError, httpRequest, withRetry } = require('./lib/fetchx');

const BASE = 'https://api.animethemes.moe';

// One request shape for every call. `include` is a comma-joined string on this
// API (an array is rejected with a 422), and the includes are exactly the four
// relations the UI reads: cover art, song, artists, and the videos themselves.
const INCLUDE = 'include=images,animethemes.song.artists,animethemes.animethemeentries.videos';

const TTL = {
  search: 60 * 60 * 1000,
  anime: 6 * 60 * 60 * 1000,
};

const cache = new Map(); // key -> { ts, value }

// AnimeThemes is a single origin behind Cloudflare and it does go down for
// hours (HTTP 522, origin timeouts). Every lookup here would otherwise wait out
// a 12-second timeout *twice* — and the landing shelf fires eight of them at
// once, so discovering the outage used to cost minutes. The breaker makes the
// first failure enough: after it, lookups fail fast for a few minutes, and one
// request per cooldown is let through so the tab heals by itself when the
// origin comes back.
let offlineUntil = 0;
const OFFLINE_COOLDOWN = 3 * 60 * 1000;

async function atGet(path, ttlKey, ttl) {
  const hit = cache.get(ttlKey);
  if (hit && Date.now() - hit.ts < ttl) return hit.value;
  if (Date.now() < offlineUntil) {
    // Stale data beats nothing; with no stale copy, fail immediately rather
    // than making the caller sit through another timeout.
    if (hit) return hit.value;
    throw new FetchError('AnimeThemes is not answering (backing off)', { status: 503 });
  }
  let res;
  try {
    res = await withRetry(
      () => httpRequest(`${BASE}${path}`, { timeout: 12000 }),
      { attempts: 2, delay: 400 }
    );
  } catch (err) {
    // A transport failure is the outage signature; a 5xx below is not retried
    // as hard and is handled as its own case.
    offlineUntil = Date.now() + OFFLINE_COOLDOWN;
    if (hit) return hit.value;
    throw err;
  }
  if (!res.ok) {
    if (res.status >= 500) offlineUntil = Date.now() + OFFLINE_COOLDOWN;
    if (hit) return hit.value;
    throw new FetchError(`AnimeThemes HTTP ${res.status}`, { status: res.status });
  }
  const json = await res.json();
  offlineUntil = 0; // a healthy answer re-arms the tab
  cache.set(ttlKey, { ts: Date.now(), value: json });
  return json;
}

/** The cover AnimeThemes keeps for a series, or '' when it has none. */
function posterOf(anime) {
  const images = anime.images || [];
  const large = images.find((i) => i.facet === 'Large Cover') || images[0];
  return (large && large.link) || '';
}

/**
 * The rendition to play.
 *
 * A theme can exist as several files: the broadcast version with scrolling
 * credits ("TV"), the clean creditless cut, different resolutions and different
 * encode sources. Creditless wins — that is the theme video as it was animated —
 * then the sharper file, then the smaller one, so we are not shipping a 60 MB
 * master to a phone for a 90-second opening.
 */
function bestVideo(videos) {
  const usable = (videos || []).filter((v) => v && v.link);
  if (!usable.length) return null;
  const sorted = [...usable].sort(
    (a, b) =>
      Number(Boolean(b.nc)) - Number(Boolean(a.nc)) ||
      (b.resolution || 0) - (a.resolution || 0) ||
      (a.size || 0) - (b.size || 0)
  );
  const v = sorted[0];
  return {
    url: v.link,
    resolution: v.resolution || 0,
    creditless: Boolean(v.nc),
    subbed: Boolean(v.subbed),
    source: v.source || '',
    size: v.size || 0,
  };
}

function metaOf(anime) {
  return {
    id: anime.id,
    name: anime.name,
    slug: anime.slug || '',
    format: anime.media_format || '',
    year: anime.year || null,
    season: anime.season || '',
    poster: posterOf(anime),
  };
}

/**
 * Flatten one AnimeThemes record into playable tracks — one per theme.
 *
 * A theme's parts live under `animethemeentries` (versions and episode ranges),
 * and each entry carries the video files, so the files are gathered across all
 * entries before the best one is chosen. Themes without a video are dropped:
 * the tab exists to play music, not to list it.
 */
function tracksFor(anime) {
  const meta = metaOf(anime);
  const out = [];
  for (const theme of anime.animethemes || []) {
    const song = theme.song || {};
    const entries = theme.animethemeentries || [];
    const videos = entries.flatMap((e) => e.videos || []);
    const video = bestVideo(videos);
    if (!video) continue;
    const artists = (song.artists || []).map((a) => a.name).filter(Boolean);
    // The episode range is a property of the version, and the first entry's is
    // the broadcast of the theme itself rather than a later special cut.
    const episodes = (entries[0] && entries[0].episodes) || '';
    out.push({
      id: `${anime.id}-${theme.slug}`,
      kind: theme.type === 'ED' ? 'ED' : 'OP',
      label: theme.slug || theme.type || '',
      title: song.title || anime.name,
      artist: artists.join(', '),
      episodes,
      anime: meta,
      video,
      malId: null,
    });
  }
  return out;
}

/** OP1, OP2, OP1-TV, ED1… — the order a fan would list them in. */
function trackRank(track) {
  const n = Number((track.label.match(/(\d+)/) || [])[1] || 0);
  return (track.kind === 'OP' ? 0 : 1000) + n;
}

/** One request, every theme of everything the fuzzy search matched. */
async function search(q, limit = 5) {
  const query = String(q || '').trim();
  if (!query) return [];
  const page = Math.max(1, Math.min(12, Number(limit) || 5));
  const json = await atGet(
    `/anime?q=${encodeURIComponent(query)}&page[size]=${page}&${INCLUDE}`,
    `q:${query.toLowerCase()}:${page}`,
    TTL.search
  );
  // Ordered per series rather than globally: the API returns the series in
  // relevance order, so flattening first and sorting by theme number would
  // interleave OP1 of five different shows. Rank inside each series instead.
  return (json.anime || [])
    .map((a) => tracksFor(a).sort((x, y) => trackRank(x) - trackRank(y)))
    .flat();
}

/**
 * Every theme for one series, by its (romaji) name.
 *
 * `filter[name]` is an exact match, which is what we want when the name came
 * from MyAnimeList — it cannot return a different show. When it finds nothing
 * (the two catalogues disagree on romanisation), fall back to a fuzzy search
 * and take its best hit, so a shelf title with an unusual spelling still gets
 * its themes instead of an empty shelf.
 */
async function themesFor(name, { malId = null, limit = 4 } = {}) {
  const clean = String(name || '').trim();
  if (!clean) return [];
  let json = await atGet(
    `/anime?filter[name]=${encodeURIComponent(clean)}&page[size]=1&${INCLUDE}`,
    `exact:${clean.toLowerCase()}`,
    TTL.anime
  );
  let anime = (json.anime || [])[0];
  if (!anime) {
    json = await atGet(
      `/anime?q=${encodeURIComponent(clean)}&page[size]=1&${INCLUDE}`,
      `near:${clean.toLowerCase()}`,
      TTL.search
    );
    anime = (json.anime || [])[0];
  }
  if (!anime) return [];
  return tracksFor(anime)
    .sort((a, b) => trackRank(a) - trackRank(b))
    .slice(0, Math.max(1, limit))
    .map((t) => ({ ...t, malId }));
}

/** Small helper: run `fn` over `items` with a bounded number in flight. */
async function mapLimit(items, limit, fn) {
  const out = [];
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i).catch(() => []);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * The landing shelf: themes for a set of known series.
 *
 * Names are looked up concurrently but bounded, and one unreachable title is
 * simply absent — a music shelf that dies because one show is missing from a
 * third-party database would be a bad shelf.
 */
async function themesForAll(entries, { concurrency = 4 } = {}) {
  const list = (entries || []).filter((e) => e && e.name).slice(0, 10);
  const groups = await mapLimit(list, concurrency, (e) => themesFor(e.name, { malId: e.malId }));
  return groups.flat();
}

/**
 * Validate a track that came from a client.
 *
 * Saved songs are posted back to us whole, so this is the boundary where that
 * JSON stops being untrusted input. Two things matter beyond shape: every field
 * is length-capped (this is written into data.json and rendered into the page),
 * and the video URL must be an AnimeThemes file. That second rule is the real
 * one — the stream proxy is only allowed to fetch hosts this server handed out,
 * and if any URL were accepted here, saving a song would be a way to make the
 * server fetch something of the caller's choosing.
 */
function sanitizeTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const video = raw.video || {};
  const url = String(video.url || '');
  const id = String(raw.id || '').slice(0, 120);
  if (!id || !/^https:\/\/v\.animethemes\.moe\//.test(url)) return null;
  const anime = raw.anime || {};
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    id,
    title: str(raw.title, 200),
    artist: str(raw.artist, 200),
    kind: raw.kind === 'ED' ? 'ED' : 'OP',
    label: str(raw.label, 24),
    episodes: str(raw.episodes, 40),
    anime: {
      id: num(anime.id),
      name: str(anime.name, 200),
      slug: str(anime.slug, 120),
      year: num(anime.year),
      format: str(anime.format, 24),
      poster: str(anime.poster, 400),
    },
    video: {
      url,
      resolution: num(video.resolution) || 0,
      creditless: Boolean(video.creditless),
    },
    malId: raw.malId == null ? null : str(raw.malId, 40),
  };
}

async function status() {
  try {
    const res = await httpRequest(`${BASE}/anime?page[size]=1`, { timeout: 9000 });
    return { ok: res.ok, detail: res.ok ? 'online' : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

module.exports = {
  name: 'animethemes',
  search,
  themesFor,
  themesForAll,
  sanitizeTrack,
  status,
  trackRank,
};
