'use strict';
/* Unit tests for the Phase-1 modules: stats, filler, calendar and the airing
   wording. These are pure and offline — no server, no network — so they run in
   a second and fail for exactly one reason. The end-to-end suite covers the
   routes; this covers the arithmetic and the parsers.

     E:\\Yūgen\\Shared\\runtime\\node\\node.exe test-phase1.js                     */

const fs = require('fs');
const os = require('os');
const path = require('path');

// Point the filler cache at a scratch file BEFORE requiring it: the module
// resolves its cache path once, at load.
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'yugen-phase1-'));
process.env.YUGEN_FILLER_FILE = path.join(SCRATCH, 'filler.json');
// The store resolves its shelf file at load too; keep the episode-progress
// checks below off the real shelf.
process.env.YUGEN_DATA_FILE = path.join(SCRATCH, 'data.json');

const stats = require('./stats');
const store = require('./store');
const filler = require('./filler');
const calendar = require('./calendar');
const anilist = require('./providers/anilist');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${label}`);
  }
}
const eq = (a, b, label) => ok(a === b, `${label}${a === b ? '' : ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`}`);

const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- stats

console.log('\nstats — the arithmetic over a local history');

// A fixed clock so the streak and heatmap are exact rather than "usually OK".
const NOW = Date.UTC(2026, 5, 20, 12, 0, 0); // 2026-06-20 12:00 UTC
const anime = (malId, extra) => ({
  malId,
  title: `Show ${malId}`,
  poster: '',
  ep: 1,
  ts: NOW,
  positions: {},
  watched: {},
  total: 12,
  ...extra,
});

const history = [
  anime(100, {
    positions: {
      e1: { position: 1440, duration: 1440, ep: 1, ts: NOW, lang: 'sub' },
      e2: { position: 700, duration: 1440, ep: 2, ts: NOW - 3 * DAY, lang: 'dub' },
    },
    watched: {
      1: { ts: NOW, episodeId: 'e1' },
      2: { ts: NOW - DAY, episodeId: 'e2' },
    },
  }),
  anime(200, {
    positions: { e1: { position: 1440, duration: 1440, ep: 1, ts: NOW - 2 * DAY, lang: 'sub' } },
    watched: { 1: { ts: NOW - 2 * DAY, episodeId: 'e1' } },
  }),
  // A film from the other half of the shared shelf used to live in this array.
  // It has no `malId` and must not be counted by an anime stats page.
  { id: '550', title: 'Fight Club', positions: { x: { position: 999, duration: 999, ts: NOW } }, watched: { 1: { ts: NOW } } },
];

const s = stats.compute(history, { tz: 0, now: NOW });
eq(s.episodesWatched, 3, 'three finished episodes are counted');
eq(s.titles, 2, 'a film entry without a malId is ignored');
eq(s.seconds, 1440 + 700 + 1440, 'watch time sums the per-episode positions');
eq(s.lang.sub, 2, 'the sub/dub split counts the tracks actually played');
eq(s.lang.dub, 1, 'and the dub episode lands on the other side');
eq(s.streakDays, 1, 'a day with no watching ends the streak (today only)');

// The streak walks back through consecutive days, and a day that has not
// happened yet must not break it.
const streakHistory = [anime(300, {
  positions: {},
  watched: {
    1: { ts: NOW, episodeId: 'x1' },
    2: { ts: NOW - DAY, episodeId: 'x2' },
    3: { ts: NOW - 2 * DAY, episodeId: 'x3' },
    4: { ts: NOW - 4 * DAY, episodeId: 'x4' }, // a gap at day -3
  },
})];
eq(stats.compute(streakHistory, { tz: 0, now: NOW }).streakDays, 3, 'the streak counts consecutive days and stops at a gap');
eq(
  stats.compute(streakHistory, { tz: 0, now: NOW + DAY }).streakDays,
  3,
  'a streak still stands on a day with no watching yet (it counts from yesterday)'
);

// Timezone: the same instant is a different day depending on the viewer.
const lateNight = Date.UTC(2026, 0, 5, 23, 30);
eq(stats.dayKey(lateNight, 300), '2026-01-05', 'a UTC-5 viewer sees that instant on the 5th');
eq(stats.dayKey(lateNight, -120), '2026-01-06', 'a UTC+2 viewer sees the same instant on the 6th');

const farAway = [anime(400, {
  positions: { e1: { position: 1200, duration: 1440, ep: 1, ts: lateNight, lang: 'sub' } },
  watched: { 1: { ts: lateNight, episodeId: 'e1' } },
})];
const tzStats = stats.compute(farAway, { tz: 300, now: lateNight });
const heat = tzStats.heatmap;
eq(heat.length, stats.HEATMAP_DAYS, 'the heatmap is a fixed quarter, drawn without asking how old the data is');
eq(heat[heat.length - 1].day, '2026-01-05', 'the last heatmap cell is the viewer\'s own today');

eq(stats.compute([], { now: NOW }).episodesWatched, 0, 'an empty shelf is all zeroes, not an error');
eq(stats.compute([], { now: NOW }).heatmap.length, stats.HEATMAP_DAYS, 'and still has a heatmap to draw');

// A position of 1 second is a mis-click, not time watched.
eq(stats.watchedSeconds(1, 1440), 0, 'a one-second position is not watch time');
eq(stats.watchedSeconds(2000, 1440), 1440, 'a position past the running time is capped at the episode length');
eq(stats.watchedSeconds(600, 0), 600, 'an unknown length still counts the position');

// Genres, when the caller managed to fetch them.
const genres = new Map([['100', ['Action', 'Fantasy']], ['200', ['Action']]]);
const withGenres = stats.compute(history, { tz: 0, now: NOW, genres });
eq(withGenres.topGenres[0].name, 'Action', 'genres are ranked by how many titles carry them');
eq(withGenres.topGenres[0].count, 2, 'and counted per title, not per episode');
eq(stats.compute(history, { tz: 0, now: NOW }).topGenres.length, 0, 'no genre map simply means no genre card');

// --------------------------------------------------------------- filler

console.log('\nfiller — parsing a show page and caching the answer');

const SHOW_HTML = `
<table>
  <tr class="manga_canon odd" id="eps-1"><td class="Number">1</td></tr>
  <tr class="manga_canon even" id="eps-2"><td class="Number">2</td></tr>
  <tr class="filler odd" id="eps-3"><td class="Number">3</td></tr>
  <tr class="mixed_canon/filler even" id="eps-4"><td class="Number">4</td></tr>
  <tr class="filler even" id="eps-5"><td class="Number">5</td></tr>
  <tr class="anime_canon odd" id="eps-6"><td class="Number">6</td></tr>
</table>`;

const parsed = filler.parseShow(SHOW_HTML);
eq(parsed.total, 6, 'every episode row is counted');
eq(parsed.filler.join(','), '3,5', 'pure filler episodes are listed, in order');
eq(parsed.mixed.join(','), '4', 'a mixed episode is mixed, never filler');
ok(filler.parseShow('<p>no episodes here</p>').total === 0, 'a page with no rows parses to nothing instead of throwing');
ok(filler.parseShow('').total === 0, 'and so does an empty page');

// The real results page, in miniature: links are ABSOLUTE, the title lives in
// the anchor's own label, and a sidebar card anchors an image with no label.
// That last detail is the one that matters — a text-matching parser finds no
// show at all on the real page, because the results' stills sit inside the
// anchors too.
const SEARCH_HTML = `
<li class="search-result"><h3 class="title">
  <a href="https://www.animefillerlist.com/shows/bleach-thousand-year-blood-war/defend-you"><img src="/f/defend.png" alt=""></a>
</h3></li>
<li class="search-result"><h3 class="title">
  <a href="https://www.animefillerlist.com/shows/naruto-shippuden">Naruto: Shippuden</a>
</h3></li>
<li class="search-result"><h3 class="title">
  <a href="https://www.animefillerlist.com/shows/naruto">Naruto</a>
</h3></li>
<li class="search-result"><h3 class="title">
  <a href="https://www.animefillerlist.com/shows/boruto">Boruto: Naruto Next Generations</a>
</h3></li>`;
eq(filler.pickSlug('Naruto', SEARCH_HTML), 'naruto', 'an exact title match wins over a longer one that starts with it');
eq(filler.pickSlug('naruto', SEARCH_HTML), 'naruto', 'case and punctuation do not matter');
eq(filler.pickSlug('Naruto: Shippuden', SEARCH_HTML), 'naruto-shippuden', 'the colon is folded away when matching');
eq(filler.pickSlug('Something Else', SEARCH_HTML), null, 'a show the site does not list is no slug, not a guess');
eq(filler.pickSlug('', SEARCH_HTML), null, 'and an empty title never matches');
eq(filler.showAnchors(SEARCH_HTML).length, 3, 'an anchor whose content is only an image contributes no label, so it is skipped');

// The site drops small words from a URL: "Attack on Titan" lives at
// attack-titan. The label says so and must win, even though a real spin-off
// (attack-on-titan-junior-high) is a longer match for the title as written.
const TITAN_HTML = `
<li class="search-result"><h3 class="title">
  <a href="https://www.animefillerlist.com/shows/attack-titan">Attack on Titan</a>
</h3></li>
<li class="search-result"><h3 class="title">
  <a href="https://www.animefillerlist.com/shows/attack-on-titan-junior-high">Attack on Titan: Junior High</a>
</h3></li>`;
eq(filler.pickSlug('Attack on Titan', TITAN_HTML), 'attack-titan', 'the label beats a longer slug that merely starts with the title');
eq(filler.slugify('Attack on Titan'), 'attack-on-titan', 'the title slugifies to what it looks like');
ok(filler.slugCandidates('Attack on Titan').includes('attack-titan'), 'and the connector word is also tried directly, so no search is needed');
eq(filler.withoutStopwords('hunter-x-hunter-2011'), 'hunter-x-hunter-2011', 'a word that is not a stopword is left alone');
eq(filler.withoutStopwords('the-place-of-no-return'), 'place-return', 'connector words are dropped from a slug');

// ------------------------------------------------------- episode progress

console.log('\nstore — the saved episode, and taking a finish back');

store.recordWatch({ malId: 'undo-a', title: 'Undo Show', ep: 4, episodeId: 'a4' });
store.setEpisodeTotal('undo-a', 12);
store.markWatched('undo-a', 4, { watched: true, episodeId: 'a4' });
store.recordWatch({ malId: 'undo-a', title: 'Undo Show', ep: 5, episodeId: 'a5' });
let undone = store.undoProgress('undo-a');
eq(undone.ep, 4, 'undoing an auto-advance returns to the episode that was finished');
eq(store.getHistoryEntry('undo-a').ep, 4, 'the saved episode number is the restored one');
ok(!store.isWatched('undo-a', 4), 'and its finish is taken back, so Continue does not skip it');
eq(store.upNext(store.getHistoryEntry('undo-a')).nextEp, 4, 'the title now continues on the restored episode');
undone = store.undoProgress('undo-a');
eq(undone.ep, 3, 'a second undo steps back again');
ok(!store.isWatched('undo-a', 3), 'with nothing left to unmark it still moves the bookmark');

store.recordWatch({ malId: 'undo-b', title: 'Undo Show 2', ep: 2, episodeId: 'b2' });
store.markWatched('undo-b', 2, { watched: true, episodeId: 'b2' });
undone = store.undoProgress('undo-b');
eq(undone.ep, 2, 'a finish without an auto-advance keeps the episode it happened on');
ok(!store.isWatched('undo-b', 2), 'and clears that finish');

eq(store.undoProgress('no-such-title'), null, 'a title with no history has nothing to undo');

store.recordWatch({ malId: 'undo-c', title: 'Undo Show 3', ep: 1, episodeId: 'c1' });
undone = store.undoProgress('undo-c');
eq(undone.ep, 1, 'undo on the first episode stays on the first episode');

(async () => {
  // A fake site: the show's page at its own slug, and a results page.
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    if (url.includes('/search/node')) return SEARCH_HTML;
    if (url.endsWith('/shows/naruto')) return SHOW_HTML;
    throw new Error('404');
  };

  // The common case needs no search at all: the URL is the title slugified, so
  // one request settles it.
  const first = await filler.ensure(16498, 'Naruto', { fetcher });
  eq(first.filler.join(','), '3,5', 'ensure() fetches, parses and stores the tags');
  eq(calls.length, 1, 'a title whose slug matches its name costs exactly one request');
  ok(calls[0].endsWith('/shows/naruto'), 'and that request is the show page, not a search');

  const second = await filler.ensure(16498, 'Naruto', { fetcher });
  eq(calls.length, 1, 'a second ask is answered from the cache with no request at all');
  eq(second.filler.join(','), '3,5', 'and gives the same answer');

  eq(filler.tags(16498).mixed.join(','), '4', 'the tags() shape carries filler and mixed separately');

  // When no guess at the URL works, the search page is what finds the show —
  // and it finds it by the LABEL, so a URL nothing like the title is still fine.
  const UNRELATED = `<li class="search-result"><h3 class="title"><a href="https://www.animefillerlist.com/shows/aot">Attack on Titan</a></h3></li>`;
  calls.length = 0;
  const renamed = await filler.ensure(999, 'Attack on Titan', {
    fetcher: async (url) => {
      calls.push(url);
      if (url.includes('/search/node')) return UNRELATED;
      if (url.endsWith('/shows/aot')) return SHOW_HTML;
      throw new Error('404');
    },
  });
  eq(renamed.slug, 'aot', 'a show whose URL is nothing like its name is found through the search page');
  eq(renamed.filler.join(','), '3,5', 'and its tags are parsed from the page the search pointed at');
  ok(calls.some((u) => u.includes('/search/node')), 'the search page was actually consulted');
  ok(calls[calls.length - 1].endsWith('/shows/aot'), 'and the page it finally reads is the one the search named');

  // The trap that a prefix match falls into: a REAL spin-off whose slug starts
  // with the title's own slug must never be preferred over the right show.
  calls.length = 0;
  const titan = await filler.ensure(998, 'Attack on Titan', {
    fetcher: async (url) => {
      calls.push(url);
      if (url.includes('/search/node')) return TITAN_HTML;
      if (url.endsWith('/shows/attack-titan')) return SHOW_HTML;
      throw new Error('404');
    },
  });
  eq(titan.slug, 'attack-titan', 'the right show is chosen when a longer spin-off slug also matches');
  ok(!calls.some((u) => u.includes('junior-high')), 'the spin-off page is never fetched at all');

  // Concurrent callers must share one fetch, not race three.
  calls.length = 0;
  await Promise.all([
    filler.ensure(555, 'Naruto', { fetcher }),
    filler.ensure(555, 'Naruto', { fetcher }),
    filler.ensure(555, 'Naruto', { fetcher }),
  ]);
  eq(calls.length, 1, 'three simultaneous asks share one lookup');

  // A dead site is remembered as "no tags" rather than retried per page view.
  calls.length = 0;
  const boom = await filler.ensure(777, 'Whatever', { fetcher: async () => { calls.push('x'); throw new Error('down'); } });
  ok(boom && boom.none === true && boom.error === true, 'a fetch failure is cached as "no tags", not thrown');
  const spent = calls.length;
  ok(spent >= 1, 'the first attempt did go to the wire');
  // A retry would call the fetcher again; the whole point of the negative is
  // that it does not.
  await filler.ensure(777, 'Whatever', { fetcher: async () => { calls.push('y'); throw new Error('down'); } });
  eq(calls.length, spent, 'and is not retried on the next view');
  eq(filler.tags(777), null, 'a title with no tags reports none, so the UI shows no marks');

  // But an outage is not a fact about the show: it is forgotten in hours, while
  // "the site does not list this" is good for a month.
  ok(filler.ERROR_TTL < filler.NONE_TTL, 'an unreachable site expires sooner than an unlisted show');
  ok(filler.ERROR_TTL <= 12 * 60 * 60 * 1000, 'and within the same day, not next month');
  {
    const c = filler.cached(777);
    ok(c && c.error === true, 'the outage is remembered as an outage, not as "this show has no filler"');
    // Age it past the error window and the title becomes askable again.
    c.ts = Date.now() - filler.ERROR_TTL - 1000;
    eq(filler.cached(777), null, 'and it is asked again once that window passes');
  }

  // The cache is a file on the stick: a fresh process must find what we stored.
  filler._reset();
  const reread = filler.cached(16498);
  ok(reread && reread.filler.join(',') === '3,5', 'the tags survive a restart (they are on disk, not in memory)');

  // ------------------------------------------------------------ calendar

  console.log('\ncalendar — the airing week');

  eq(calendar.weekdayIndex('Sundays'), 0, '"Sundays" is Sunday');
  eq(calendar.weekdayIndex('monday'), 1, 'a lowercase, singular day still parses');
  eq(calendar.weekdayIndex(''), null, 'no day is no day');
  eq(calendar.weekdayIndex('Someday'), null, 'and an unknown word is not stretched into a weekday');

  const airing = [
    { malId: 1, title: 'Monday Show', broadcastDay: 'Mondays', broadcastTime: '17:00' },
    { malId: 2, title: 'Another Monday', broadcastDay: 'Monday', broadcastTime: '09:30' },
    { malId: 3, title: 'Sunday Show', broadcastDay: 'Sundays', broadcastTime: '22:00' },
    { malId: 4, title: 'No Schedule' },
  ];
  // 2026-06-22 is a Monday.
  const cal = calendar.group(airing, { tz: 0, now: Date.UTC(2026, 5, 22, 10, 0) });
  eq(cal.days.length, 7, 'the week is always seven columns');
  eq(cal.days[0].name, 'Monday', 'and it starts on Monday, which is how a week is planned');
  eq(cal.days[0].items.length, 2, 'both Monday shows land on Monday');
  eq(cal.days[0].items[0].title, 'Another Monday', 'within a day, the earlier broadcast time comes first');
  ok(cal.days[0].today === true, 'the current day is marked');
  eq(cal.days[6].name, 'Sunday', 'and Sunday closes the week');
  eq(cal.unscheduled.length, 1, 'a show with no stated day is kept, not dropped');
  eq(cal.total, 4, 'the total counts every airing title');

  // --------------------------------------------------------- airing label

  console.log('\nairing — the countdown wording');

  eq(anilist.airingLabel(NOW, NOW), 'airs now', 'the very moment is "airs now"');
  eq(anilist.airingLabel(NOW + 45 * 1000, NOW), 'airs in 1 minute', 'a minute ahead rounds to one minute');
  eq(anilist.airingLabel(NOW + 3 * 3600 * 1000, NOW), 'airs in 3 hours', 'hours for the same day');
  eq(anilist.airingLabel(NOW + 2 * DAY, NOW), 'airs in 2 days', 'days once it is past a day');
  eq(anilist.airingLabel(NOW - 3600 * 1000, NOW), 'aired 1 hour ago', 'the past reads as "aired … ago"');
  eq(anilist.airingLabel(NOW - 3 * DAY, NOW), 'aired 3 days ago', 'and days in the past too');
  eq(anilist.airingLabel(null, NOW), null, 'no time is no label');

  console.log(`\n ${pass} passed, ${fail} failed\n`);
  try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* fine */ }
  process.exit(fail ? 1 : 0);
})();
