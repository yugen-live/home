'use strict';
// providers/aniskip.js — exact opening timestamps, per episode.
//
// intro.js has to *infer* where a show's opening sits from its audio, and on
// real transcoded streams that inference is weak: openings differ per show, per
// season and per episode arc, so a pure default (6s-90s) is wrong for a lot of
// anime. This module removes the guesswork for the shows the community has
// actually timed. AniSkip is a public database of crowd-sourced skip intervals
// keyed by MyAnimeList id + episode number — exactly the pairing the rest of
// Zenith already has — so one small HTTPS request replaces the estimate with
// the real answer.
//
// It is a lookup, not a provider: no HTML, no player, no cookies. Results are
// cached in the title's intro record (store.js) because these timings are
// static — the network cost is paid once per episode, ever.

const { httpRequest } = require('../lib/fetchx');

const BASE = 'https://api.aniskip.com/v2/skip-times';
const UA = 'Zenith/1.0 (self-hosted anime server)';

/**
 * The MyAnimeList number inside whatever id form the caller has: `16498`,
 * `jikan:16498`, `mal-16498` all mean episode data for MAL 16498.
 */
function malIdOf(id) {
  const m = String(id == null ? '' : id).match(/(\d+)(?!.*\d)/);
  return m ? Number(m[1]) : 0;
}

// `episodeLength` is not optional in the AniSkip API and is not merely
// informational either: it selects which submissions count, matching only rows
// whose recorded runtime is within a few percent of the value you send. The
// player knows the real duration a moment after playback starts, so the
// accurate call comes from there (see the client's intro refresh); these two
// are only the first guesses for the play request that has not been told yet.
const LADDER = [1440, 720]; // ~24min TV episode, ~12min short-form

function episodeUrl(malId, episode, types, length) {
  const query = types.map((t) => `types[]=${encodeURIComponent(t)}`).join('&');
  return `${BASE}/${malId}/${episode}?${query}&episodeLength=${Math.round(length)}`;
}

/**
 * Exact skip intervals for one episode.
 *
 * Returns `{ found: true, start, end, length }` when the episode is annotated,
 * `{ found: false, reason }` when it is not (which is worth remembering, so we
 * stop asking), and throws only on a genuine transport failure — the caller
 * races it against a short timeout so a slow upstream can never hold up
 * playback.
 *
 * Pass the episode's real `length` in seconds whenever it is known; without it
 * the two common runtimes are tried in turn.
 */
async function skipTimes(id, ep, { timeout = 3500, types = ['op'], length = 0 } = {}) {
  const malId = malIdOf(id);
  const episode = Number(ep) || 0;
  if (!malId || !episode) return { found: false, reason: 'no id or episode' };
  const known = Number(length) > 60 ? Math.min(Math.round(Number(length)), 7200) : 0;
  let last = { found: false, reason: 'not annotated yet' };
  // The reported runtime leads, but the common runtimes still follow it: a
  // stream that pads its length with a next-episode preview can sit outside the
  // tolerance of the row AniSkip holds, and the ladder is what catches that.
  for (const len of [...new Set(known ? [known, ...LADDER] : LADDER)]) {
    const hit = await fetchOne(episodeUrl(malId, episode, types, len), len, timeout, types);
    if (hit.found) return hit;
    last = hit;
  }
  return last;
}

async function fetchOne(url, length, timeout, types = ['op']) {
  const res = await httpRequest(url, {
    timeout,
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (!res.ok) {
    // A 404 is the API's way of saying "this episode is not annotated".
    if (res.status === 404) return { found: false, reason: 'not annotated yet', length, types };
    return { found: false, reason: `HTTP ${res.status}`, length, types };
  }
  let data = null;
  try {
    data = JSON.parse(await res.text());
  } catch {
    return { found: false, reason: 'unreadable response', length, types };
  }
  const results = Array.isArray(data && data.results) ? data.results : [];
  const op = results.find((r) => r && r.skipType === 'op' && r.interval);
  if (!op) return { found: false, reason: 'not annotated yet', types };
  const start = Math.max(0, Math.round(Number(op.interval.startTime) || 0));
  // Guard against nonsense rows: an opening is at least ten seconds long, and
  // never starts before the episode does.
  const end = Math.max(start + 10, Math.round(Number(op.interval.endTime) || 0));
  const ending = results.find((r) => r && r.skipType === 'ed' && r.interval);
  return {
    found: true,
    start,
    end,
    // Which interval types this answer actually covers. The caller caches it, so
    // an opening fetched before endings were requested is recognised as
    // incomplete instead of being reused forever without one.
    types,
    length: Math.round(Number(data.episodeLength || op.episodeLength) || length || 0),
    ending: ending
      ? {
          start: Math.max(0, Math.round(Number(ending.interval.startTime) || 0)),
          end: Math.round(Number(ending.interval.endTime) || 0),
        }
      : null,
  };
}

/** Health probe, matching the shape the other backends report. */
async function status() {
  try {
    const res = await httpRequest(`${BASE}/1/1?types[]=op&episodeLength=1440`, { timeout: 6000 });
    return { ok: res.ok || res.status === 404, detail: res.ok ? 'exact skip timings available' : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

module.exports = { skipTimes, malIdOf, status, LADDER };
