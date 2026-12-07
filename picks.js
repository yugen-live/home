'use strict';
// picks.js — "Picks for you": theme songs by the genres you actually watch.
//
// The Music tab already plays your own shelf, which is the honest answer to
// "show me what I watch". This is the other half of a music tab: the genres you
// clearly like, each filled with openings and endings from titles you have *not*
// watched yet. A suggestion, not a mirror.
//
// It costs metadata — one genre lookup per series in the taste profile, then one
// discover and one theme sweep per genre — so everything is cached. The genre
// rows are shared by every viewer (a genre's top titles are the same for
// everybody) and the *filtering* by shelf happens per request, which is the only
// part that is actually personal. The taste profile is cached per account for
// half a day: a taste does not change between two page loads.

const providers = require('./providers');
const anilist = require('./providers/anilist');

const TTL = 12 * 60 * 60 * 1000;
/**
 * How long an *empty* genre row is remembered. An empty row almost always means
 * AnimeThemes is having an outage rather than "this genre has no themes", and
 * caching that for half a day would leave the tab bare long after the origin
 * recovered.
 */
const EMPTY_TTL = 10 * 60 * 1000;
/** Two genre rows is a suggestion; five is a genre browser, and there is one of those. */
const MAX_GENRES = 2;
/** Where an empty shelf starts. Mainstream, because a row of themes has to exist. */
const FALLBACK_GENRES = ['Action', 'Fantasy', 'Romance'];
/** Series asked of the catalogue per genre. Four rows of themes is plenty. */
const SERIES_PER_GENRE = 4;
/** Tracks shown per genre. Ten is a row; twenty is a wall. */
const PICKS_PER_GENRE = 10;
/** How many shelf series to look up genres for. More is slower, not smarter. */
const PROFILE_DEPTH = 5;

const profileCache = new Map(); // account key -> { ts, genres }
const genreCache = new Map(); // genre id -> { ts, value: { genre, tracks } }

/**
 * The genres this viewer watches most, in MAL's own vocabulary (which is what
 * the catalogue's genre ids are keyed by). Ordered by how many of the series in
 * the profile carry them, so a shelf of shounen lands on Action first.
 */
async function tasteProfile(shelfIds) {
  // One batched AniList request for the whole profile, rather than one MAL
  // lookup per series: it is faster, it is one round trip, and it keeps a taste
  // working while MyAnimeList is down — which is exactly when a nice-to-have
  // must not turn into a slow failure.
  const byId = await anilist.genresForMalIds(shelfIds.slice(0, PROFILE_DEPTH));
  const counts = new Map();
  for (const malId of shelfIds.slice(0, PROFILE_DEPTH)) {
    for (const name of byId.get(String(malId)) || []) {
      const key = String(name || '').trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

/**
 * Top-rated titles in one genre, plus their themes — the expensive half, and
 * the same answer for every viewer, so one cache entry serves them all.
 */
async function genreTracks(genreId, genreName) {
  const key = `${genreId}`;
  const hit = genreCache.get(key);
  if (hit && Date.now() - hit.ts < (hit.value.tracks.length ? TTL : EMPTY_TTL)) return hit.value;
  const { items } = await providers.discover(genreId, 1);
  const series = (items || [])
    .slice(0, SERIES_PER_GENRE)
    .map((it) => ({ name: it.title, malId: it.malId != null ? it.malId : it.id }));
  const tracks = await providers.themes.themesForAll(series);
  const value = { genre: genreName, tracks };
  genreCache.set(key, { ts: Date.now(), value });
  return value;
}

/**
 * `{ rows: [{ genre, tracks }], taste: [...] }`.
 *
 * `history` and `favorites` are the viewer's shelf (the same lists the Music
 * tab's own rows are built from). A genre whose titles are *all* already on the
 * shelf still contributes nothing but a taste profile — the point of a
 * suggestion is that it is something you have not seen.
 */
async function picks({ history = [], favorites = [] } = {}) {
  const shelfIds = [
    ...history.map((h) => h.malId),
    ...favorites.map((f) => f.malId),
  ].filter((v) => v != null).map(String);
  const watched = new Set(shelfIds);

  const genres = await providers.genres().catch(() => []);
  const byName = new Map(genres.map((g) => [String(g.name).toLowerCase(), g]));

  // The profile is keyed by the shelf it was built from, so two accounts — or
  // one account after a binge — do not share a taste.
  const profileKey = shelfIds.slice(0, PROFILE_DEPTH).join(',');
  let taste = [];
  const hit = profileCache.get(profileKey);
  if (hit && Date.now() - hit.ts < TTL) {
    taste = hit.genres;
  } else if (shelfIds.length) {
    taste = await tasteProfile(shelfIds);
    profileCache.set(profileKey, { ts: Date.now(), genres: taste });
    if (profileCache.size > 40) profileCache.delete(profileCache.keys().next().value);
  }

  // Only genres the discover endpoint can actually be asked about: a profile
  // naturally collects flavour tags like "Award Winning" that are not genres.
  const wanted = taste.filter((name) => byName.has(name.toLowerCase())).slice(0, MAX_GENRES);
  const chosen = wanted.length ? wanted : FALLBACK_GENRES;
  // A shelf with no usable genres gets the fallbacks, and one of the fallbacks
  // may be a genre the profile already used up; `seen` keeps the rows distinct.
  const chosenIds = [...new Set(chosen.map((n) => (byName.get(n.toLowerCase()) || {}).id).filter((id) => id != null))];

  const rows = [];
  for (const id of chosenIds) {
    const genre = genres.find((g) => g.id === id);
    if (!genre) continue;
    let tracks = [];
    try {
      tracks = (await genreTracks(id, genre.name)).tracks;
    } catch {
      continue; // one genre being unreachable must not sink the rest
    }
    const fresh = tracks
      .filter((t) => t && t.video && t.malId != null && !watched.has(String(t.malId)))
      .slice(0, PICKS_PER_GENRE);
    if (fresh.length) rows.push({ genre: genre.name, tracks: fresh });
    if (rows.length >= MAX_GENRES) break;
  }

  return {
    rows,
    taste: taste.slice(0, 6),
    // 'shelf' when the rows came from this viewer's own taste, 'popular' when
    // they are the fallback a new account sees. The client says which.
    mode: wanted.length ? 'shelf' : 'popular',
  };
}

module.exports = { picks, tasteProfile, MAX_GENRES, FALLBACK_GENRES };
