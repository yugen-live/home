'use strict';
// stats.js — what this shelf has actually watched, from its own history.
//
// Everything here is arithmetic over facts the shelf already keeps: how far into
// each episode the viewer got (`history[].positions[].position`), how long that
// episode was (`…duration`), when it was finished (`history[].watched[].ts`), and
// which audio track it was on (`…lang`). Nothing is sent anywhere and nothing
// needs the network. The one optional input is a genre map, which the caller may
// fetch from the catalogue — or not; an empty map simply omits the genre card.
//
// The clock is the one thing the server cannot decide for itself. A "day" and a
// "streak" are local to the viewer, so the client passes its own UTC offset and
// every bucket is computed in that frame; a server computing UTC days would put
// a midnight-to-1am binge on the wrong date, and the heatmap would disagree with
// the viewer's own calendar.

const DAY_MS = 24 * 60 * 60 * 1000;
/** Twelve columns of seven: one quarter of daily activity. */
const HEATMAP_DAYS = 84;
/** Sorted cards are a shelf, not a report. */
const TOP_TITLES = 5;
const TOP_GENRES = 6;
/** An episode shorter than this is a special/recap; too short to mean "time". */
const MIN_EPISODE_SECONDS = 60;

/** The local-midnight day index for a timestamp, given a client tz offset. */
function dayIndex(ts, tzOffset) {
  return Math.floor((Number(ts) - Number(tzOffset) * 60000) / DAY_MS);
}

/** "YYYY-MM-DD" in the viewer's own frame, for a stable heatmap key. */
function dayKey(ts, tzOffset) {
  const local = new Date(Number(ts) - Number(tzOffset) * 60000);
  const y = local.getUTCFullYear();
  const m = String(local.getUTCMonth() + 1).padStart(2, '0');
  const d = String(local.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** The seconds of an episode that were actually watched, never more than its length. */
function watchedSeconds(position, duration) {
  const pos = Number(position) || 0;
  if (pos <= 1) return 0;
  const len = Number(duration) || 0;
  const capped = len > MIN_EPISODE_SECONDS ? Math.min(pos, len) : pos;
  return Math.max(0, Math.round(capped));
}

/**
 * The episode facts, flattened out of the per-title history.
 *
 * One pass, so the heatmap, the streak and the track split all read the same
 * rows and cannot drift apart.
 */
function episodes(history) {
  const out = [];
  for (const entry of history || []) {
    if (!entry || entry.malId == null) continue; // the film half of the shared shelf
    const positions = entry.positions && typeof entry.positions === 'object' ? entry.positions : {};
    const watched = entry.watched && typeof entry.watched === 'object' ? entry.watched : {};
    // The `watched` map is keyed by episode *number* and carries the episode id;
    // `positions` is keyed by episode id. Both name the same episode, so one
    // row is emitted per episode rather than two — otherwise a finished episode
    // would count twice in the track split and the heatmap.
    const finishedIds = new Set(Object.values(watched).map((w) => w && w.episodeId).filter(Boolean));
    const emitted = new Set();
    for (const [episodeId, p] of Object.entries(positions)) {
      if (!p || typeof p !== 'object') continue;
      const ep = Number(p.ep) || Number(entry.ep) || 0;
      out.push({
        malId: entry.malId,
        title: entry.title || '',
        poster: entry.poster || '',
        episodeId,
        ep,
        seconds: watchedSeconds(p.position, p.duration),
        duration: Number(p.duration) || 0,
        lang: p.lang === 'dub' ? 'dub' : p.lang === 'sub' ? 'sub' : (entry.lang === 'dub' ? 'dub' : 'sub'),
        ts: Number(p.ts) || Number(entry.ts) || 0,
        finished: finishedIds.has(episodeId) || Boolean(watched[String(ep)]),
      });
      emitted.add(ep ? `ep:${ep}` : `id:${episodeId}`);
    }
    // A finished episode that never reported a position — a download played
    // straight through, or a shelf carried in from elsewhere — still counts as
    // watched, so it is added from the `watched` map's own timestamps.
    for (const [ep, w] of Object.entries(watched)) {
      if (emitted.has(`ep:${Number(ep)}`)) continue;
      out.push({
        malId: entry.malId,
        title: entry.title || '',
        poster: entry.poster || '',
        episodeId: (w && w.episodeId) || null,
        ep: Number(ep) || 0,
        seconds: 0,
        duration: 0,
        lang: entry.lang === 'dub' ? 'dub' : 'sub',
        ts: Number(w && w.ts) || Number(entry.ts) || 0,
        finished: true,
      });
    }
  }
  return out;
}

/** Consecutive days ending today (or yesterday, if today is still empty). */
function streakDays(dayCounts, todayIndex) {
  // A day that has not happened yet must not break a streak: a viewer at 9am
  // has simply not watched yet, and starting the count at yesterday is what
  // makes the number feel right.
  let cursor = todayIndex;
  if (!dayCounts.has(cursor)) cursor -= 1;
  let n = 0;
  while (dayCounts.has(cursor)) {
    n += 1;
    cursor -= 1;
  }
  return n;
}

/**
 * The whole payload for the stats page.
 *
 * `history` is what store.listHistory() returns (Yūgen's half of the shared
 * shelf). `tz` is the client's own `getTimezoneOffset()` in minutes. `genres`
 * is an optional Map of `malId -> [genre names]`.
 */
function compute(history, { tz = 0, now = Date.now(), genres = null } = {}) {
  const offset = Number(tz) || 0;
  const rows = episodes(history);
  const today = dayIndex(now, offset);

  let seconds = 0;
  let episodeCount = 0;
  const byDay = new Map(); // day index -> { episodes, seconds }
  const dayCounts = new Map(); // day index -> activity, for the streak
  const lang = { sub: 0, dub: 0 };
  const byTitle = new Map();

  for (const row of rows) {
    seconds += row.seconds;
    // A finished episode with no recorded position still marks the day it was
    // finished — that is the activity signal the streak and heatmap want.
    const stamp = row.ts || now;
    const day = dayIndex(stamp, offset);
    const bucket = byDay.get(day) || { episodes: 0, seconds: 0 };
    if (row.finished) bucket.episodes += 1;
    bucket.seconds += row.seconds;
    byDay.set(day, bucket);
    dayCounts.set(day, (dayCounts.get(day) || 0) + 1);

    lang[row.lang] = (lang[row.lang] || 0) + 1;

    const key = String(row.malId);
    const t = byTitle.get(key) || {
      malId: row.malId,
      title: row.title,
      poster: row.poster,
      episodes: 0,
      seconds: 0,
    };
    t.episodes += row.finished ? 1 : 0;
    t.seconds += row.seconds;
    if (row.title && !t.title) t.title = row.title;
    if (row.poster && !t.poster) t.poster = row.poster;
    byTitle.set(key, t);
  }

  // The heatmap is always the same shape so the client can draw twelve columns
  // without asking how far back the data goes.
  const heatmap = [];
  for (let i = HEATMAP_DAYS - 1; i >= 0; i -= 1) {
    const day = today - i;
    const stamp = (day * DAY_MS) + Number(offset) * 60000;
    const bucket = byDay.get(day) || { episodes: 0, seconds: 0 };
    heatmap.push({
      day: dayKey(stamp, offset),
      episodes: bucket.episodes,
      seconds: bucket.seconds,
      level: levelOf(bucket.episodes, bucket.seconds),
    });
  }
  const heatmapMax = heatmap.reduce((m, d) => Math.max(m, d.episodes), 0);

  const topTitles = [...byTitle.values()]
    .filter((t) => t.episodes || t.seconds)
    .sort((a, b) => b.seconds - a.seconds || b.episodes - a.episodes)
    .slice(0, TOP_TITLES)
    .map((t) => ({ ...t, seconds: Math.round(t.seconds) }));

  const topGenres = genres ? topGenresFrom(genres, byTitle) : [];

  // Finished episodes come from the `watched` maps themselves, which is the one
  // place that fact is recorded — a position near the end is not a finish.
  for (const entry of history || []) {
    if (!entry || entry.malId == null) continue;
    const w = entry.watched && typeof entry.watched === 'object' ? entry.watched : {};
    episodeCount += Object.keys(w).length;
  }

  const stamps = rows.map((r) => r.ts).filter(Boolean);
  const since = stamps.length ? Math.min(...stamps) : 0;

  return {
    // Time is reported in seconds and formatted by the client, which knows the
    // viewer's locale; the numbers here are the contract.
    seconds: Math.round(seconds),
    episodesWatched: episodeCount,
    titles: byTitle.size,
    streakDays: streakDays(dayCounts, today),
    activeDays: new Set(rows.map((r) => dayIndex(r.ts || now, offset))).size,
    heatmap,
    heatmapDays: HEATMAP_DAYS,
    heatmapMax,
    lang,
    topTitles,
    topGenres,
    since,
    tz: offset,
  };
}

/** 0-4 for the heatmap's colour scale: one finished episode is already a day. */
function levelOf(episodes, seconds) {
  if (episodes >= 4) return 4;
  if (episodes >= 3) return 3;
  if (episodes >= 2) return 2;
  if (episodes >= 1 || seconds >= 600) return 1;
  return 0;
}

/**
 * Which genres this viewer actually spends time in.
 *
 * Counted per *title*, not per episode, so a single long shounen run does not
 * out-vote everything else a person watches — the card is meant to answer "what
 * do I like", not "what did I binge".
 */
function topGenresFrom(genres, byTitle) {
  const counts = new Map();
  for (const t of byTitle.values()) {
    const names = genres.get(String(t.malId)) || genres.get(Number(t.malId)) || [];
    for (const name of names) {
      const key = String(name || '').trim();
      if (key) counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_GENRES)
    .map(([name, count]) => ({ name, count }));
}

module.exports = {
  compute,
  episodes,
  watchedSeconds,
  dayIndex,
  dayKey,
  streakDays,
  levelOf,
  HEATMAP_DAYS,
};
