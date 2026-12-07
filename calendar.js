'use strict';
// calendar.js — the airing week, grouped by the day a show actually airs.
//
// The Home page already carries a "New episodes" row from the same source
// (providers.airing()); this is that row given a shape. A catalogue's airing
// feed is a flat list, and a flat list of twenty-four posters answers "what is
// on" but not "what is on tonight", which is the question a calendar exists to
// answer.
//
// The weekday comes from the catalogue's own broadcast field (Jikan carries one
// for currently-airing shows). Plenty of entries have none — the Kitsu fallback
// does not publish one, and a title that has finished airing has no schedule
// left to state — so anything undated goes into an "airing this season" bucket
// rather than being dropped. Missing data degrades the layout, never the list.

const WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "Sundays" / "Sunday" / "sunday" -> 0-6, or null. */
function weekdayIndex(s) {
  const raw = String(s == null ? '' : s).trim().toLowerCase();
  if (!raw) return null;
  const idx = WEEK.findIndex((d) => raw.startsWith(d.toLowerCase()) || `${d.toLowerCase()}s` === raw);
  return idx === -1 ? null : idx;
}

/** Monday-first, which is how a week reads to a person planning one. */
const ORDER = [1, 2, 3, 4, 5, 6, 0];

/** The local weekday of "now", in the viewer's own frame. */
function localWeekday(now, tzOffset) {
  const local = new Date(Number(now) - Number(tzOffset) * 60000);
  return local.getUTCDay();
}

/**
 * Group airing titles into a week.
 *
 * `items` is what providers.airing() returns. `tz` is the client's own
 * `getTimezoneOffset()`; it is used only to say which column is "today", so the
 * same data renders in the same order wherever it is read from.
 */
function group(items, { tz = 0, now = Date.now() } = {}) {
  const today = localWeekday(now, tz);
  const buckets = new Map(); // weekday -> items
  const unscheduled = [];
  for (const item of items || []) {
    if (!item) continue;
    const idx = weekdayIndex(item.broadcastDay);
    if (idx == null) {
      unscheduled.push(item);
      continue;
    }
    if (!buckets.has(idx)) buckets.set(idx, []);
    buckets.get(idx).push(item);
  }

  const days = ORDER.map((idx) => ({
    index: idx,
    name: WEEK[idx],
    today: idx === today,
    items: (buckets.get(idx) || []).sort((a, b) => {
      // Within a day, an earlier broadcast time first; undated times last.
      const at = String(a.broadcastTime || '99:99');
      const bt = String(b.broadcastTime || '99:99');
      return at.localeCompare(bt);
    }),
  }));

  const total = days.reduce((n, d) => n + d.items.length, 0) + unscheduled.length;
  return { days, unscheduled, total, today };
}

module.exports = { group, weekdayIndex, WEEK, ORDER };
