'use strict';
// anizip.js — complete episode titles for one entry, from api.ani.zip.
//
// Why this exists: both of the other title sources are partial *by nature*.
// MAL's `/anime/{id}/episodes` is paginated (100 per page) and 504s often
// enough that a retry ladder is not worth building, and AniList only knows the
// episodes it has actually streamed — for a long runner that is a fraction
// (Naruto is 220 episodes with 26 named). The result was a title page where
// some episodes had names and the rest were bare numbers.
//
// ani.zip indexes the whole entry from TVDB/AniDB in ONE request and keys it by
// episode number **in the entry's own numbering**, which is the numbering this
// app already uses everywhere. That last part is the accuracy question, so it
// was measured rather than assumed — the mapping keys line up with MAL's own
// episode numbers for:
//
//   * Attack on Titan S1 (25)            — keys 1..25
//   * My Hero Academia S2 (25)           — keys 1..25, NOT the absolute 14..38
//   * Attack on Titan: The Final Season  — keys 1..16, NOT the absolute 60..75
//   * Hunter x Hunter (2011, 148)        — keys 1..148
//   * Fullmetal Alchemist: Brotherhood   — keys 1..64
//
// The second and third cases are the ones that matter: both have an absolute
// numbering elsewhere in the industry, and a source that keyed by it would hang
// season 2's names on season 1's episodes. It does not.
//
// Everything is best-effort and never throws: a failure yields an empty map so
// the caller keeps whatever MAL and AniList gave it.

const { withRetry } = require('../lib/fetchx');

const BASE = 'https://api.ani.zip/mappings';
const CACHE_TTL = 6 * 60 * 60 * 1000; // episode titles never change
const FAIL_TTL = 5 * 60 * 1000; // but a service that is down deserves a retry

const cache = new Map(); // malId -> { ts, ttl, value }
const pending = new Map(); // malId -> Promise, so concurrent pages share one request

/**
 * The English name, which is what this site displays; romaji next, because a
 * romaji title still beats a bare episode number when no translation exists.
 * `title` arrives as an object of per-language strings.
 *
 * The apostrophe fix is not cosmetic pedantry: TVDB's data writes contractions
 * with a grave accent ("I`m Luffy!", "Journey`s End") throughout, and those
 * reached the UI verbatim because they are perfectly ordinary characters.
 */
function pickName(title) {
  if (!title) return '';
  const raw = typeof title === 'string' ? title : String(title.en || title['x-jat'] || title.ja || '');
  return raw.replace(/`+/g, "'").replace(/\s+/g, ' ').trim();
}

/**
 * `{ "1": "Enter: Naruto Uzumaki!", ... }` for one MAL id, from ani.zip.
 * `max` caps how many entries are kept (the payload is downloaded whole either
 * way; this only avoids building a huge map for a long runner). Never throws.
 */
async function episodeTitles(malId, { max = 0 } = {}) {
  const id = Number(String(malId).replace(/^jikan:/, ''));
  if (!Number.isFinite(id) || id <= 0) return {};
  const hit = cache.get(id);
  if (hit && Date.now() - hit.ts < hit.ttl) return hit.value;
  // One request per title, even when the title page and the player both ask at
  // once — which is exactly what happens on a slow first paint.
  const inflight = pending.get(id);
  if (inflight) return inflight;

  const job = (async () => {
    try {
      const res = await withRetry(
        () =>
          fetch(`${BASE}?mal_id=${encodeURIComponent(id)}`, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
          }),
        { attempts: 2 }
      );
      // A 404 means ani.zip has no mapping for this entry, which is a permanent
      // answer, not a failure: cache it like one so it is asked at most once.
      if (res.status === 404) {
        cache.set(id, { ts: Date.now(), ttl: CACHE_TTL, value: {} });
        return {};
      }
      if (!res.ok) throw new Error(`AniZip HTTP ${res.status}`);
      const json = await res.json();
      const titles = {};
      for (const [key, ep] of Object.entries(json.episodes || {})) {
        const num = Number(key);
        // Non-numeric keys and null entries both occur in the payload; a key
        // that is not an episode number is not something a player can ask for.
        if (!Number.isFinite(num) || num <= 0) continue;
        if (max > 0 && num > max) continue;
        const name = pickName(ep && ep.title);
        if (name) titles[String(num)] = name;
      }
      cache.set(id, { ts: Date.now(), ttl: CACHE_TTL, value: titles });
      return titles;
    } catch {
      // Negative cache, briefly: a dead ani.zip must not turn every title page
      // into a 15-second stall, but it should be tried again soon.
      cache.set(id, { ts: Date.now(), ttl: FAIL_TTL, value: {} });
      return {};
    } finally {
      pending.delete(id);
    }
  })();
  pending.set(id, job);
  return job;
}

/**
 * Union of title maps in priority order: the FIRST map wins for any episode
 * more than one source knows. Pure, and deliberately not a `{...a, ...b}`
 * spread at each call site — the order is the accuracy decision (MAL's own
 * titles, then ani.zip's indexed ones, then AniList's streaming titles), and
 * writing it as a spread is how it silently gets reversed.
 */
function mergeEpisodeTitles(lists) {
  const out = {};
  for (const map of lists) {
    if (!map) continue;
    for (const [key, name] of Object.entries(map)) {
      // `undefined`/null entries must not shadow a later source's real name.
      if (name == null || name === '') continue;
      if (!(key in out)) out[key] = name;
    }
  }
  return out;
}

async function status() {
  try {
    const res = await fetch(`${BASE}?mal_id=1`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(9000),
    });
    if (res.status === 404) return { ok: true, detail: 'reachable' };
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    const json = await res.json();
    const n = Object.keys(json.episodes || {}).length;
    return n
      ? { ok: true, detail: `episode titles for the whole entry (${n} for a sample title)` }
      : { ok: false, detail: 'answered without episode data' };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

module.exports = { name: 'anizip', episodeTitles, mergeEpisodeTitles, pickName, status };
