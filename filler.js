'use strict';
// filler.js — which episodes of a show are filler, kept on the stick.
//
// A filler list is not this app's data: it is somebody else's judgement about
// somebody else's show, published on animefillerlist.com one episode at a time.
// It is also *static* — an aired episode never changes its type — so it is
// fetched once per title and then kept in `data.filler.json` beside the other
// caches (data.picks.json, data.probe.json). A stick that has seen a show never
// asks about it again, and the feature keeps working with no network at all.
//
// Nothing here is on the critical path. The title page reads the cached answer;
// a miss starts the fetch in the background and the next visit has it. Every
// failure — the site down, a title it does not list, a page whose shape changed
// — is stored as "no tags", which the UI reads exactly like "no data" rather
// than as an error. A negative is retried after a month, because the site does
// add shows, but a positive is kept forever.

const fs = require('fs');
const path = require('path');
const { httpRequest, decodeEntities } = require('./lib/fetchx');

const BASE = 'https://www.animefillerlist.com';
// Overridable so tests never write into the real cache: YUGEN_FILLER_FILE=/tmp/x.json
const CACHE_FILE = process.env.YUGEN_FILLER_FILE
  ? path.resolve(process.env.YUGEN_FILLER_FILE)
  : path.join(__dirname, 'data.filler.json');

/** How long "this show is not listed" is believed. A positive never expires. */
const NONE_TTL = 30 * 24 * 60 * 60 * 1000;
/**
 * How long "we could not reach the site at all" is believed — deliberately much
 * shorter than a real "not listed". The two look identical in the payload, but
 * one is a fact about the show and the other is a bad afternoon on the network,
 * and remembering the second for a month would leave a title untagged long
 * after everything recovered.
 */
const ERROR_TTL = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT = 12000;

let cache = null; // { "<malId>": { ts, filler, mixed, total } | { ts, none: true } }
const inflight = new Map(); // malId -> Promise

function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    cache = raw && typeof raw === 'object' ? raw : {};
  } catch {
    // No file yet, or a truncated one (a stick pulled mid-write): start clean
    // rather than refusing to serve. The cache is a convenience, not the data.
    cache = {};
  }
  return cache;
}

function persist() {
  try {
    const tmp = `${CACHE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache || {}), 'utf8');
    fs.renameSync(tmp, CACHE_FILE);
  } catch {
    // A read-only stick still gets the in-memory answer for this run.
  }
}

/** The site's URL form for a title: "Mushishi: Next Passage" -> mushishi-next-passage. */
function slugify(s) {
  return decodeEntities(String(s == null ? '' : s))
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip accents so "Bōto" is "boto"
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * The slugs a title might live at, best first.
 *
 * A title that carries a year or a disambiguating bracket — "Hunter x Hunter
 * (2011)" — lives at both the full slug and the bare one, and which exists is
 * the site's business. Guessing and verifying is cheaper than searching and
 * scraping, because the site's URLs are exactly this: the title, slugified.
 */
/**
 * Small words the site drops from a slug: "Attack on Titan" lives at
 * /shows/attack-titan. Kept short and obvious — every guess is verified by
 * parsing the page, so a wrong one costs a request and nothing else.
 */
const SLUG_STOPWORDS = new Set(['a', 'an', 'the', 'of', 'on', 'in', 'to', 'and', 'no', 'wo', 'ga']);

/** Drop the connector words from an already-slugified title. */
function withoutStopwords(slug) {
  return slug.split('-').filter((w) => w && !SLUG_STOPWORDS.has(w)).join('-');
}

function slugCandidates(title) {
  const out = [];
  const base = slugify(title);
  const bare = slugify(String(title == null ? '' : title).replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' '));
  for (const s of [base, bare]) {
    if (!s) continue;
    out.push(s);
    const shorter = withoutStopwords(s);
    if (shorter && shorter !== s) out.push(shorter);
  }
  // "Mushishi Second Season" and "Mushishi 2nd Season" are the same page to a
  // person; dropping a leading season word covers the other direction.
  for (const s of [...out]) {
    const trimmed = s.replace(/^(season|part)-\d+-/, '');
    if (trimmed && trimmed !== s) out.push(trimmed);
  }
  return [...new Set(out)];
}

/** Every /shows/<slug> the HTML points at, deduped. Episodes do not count. */
function slugsIn(html) {
  const out = new Set();
  const re = /\/shows\/([^"'#?\s/]+)/gi;
  let m;
  while ((m = re.exec(String(html || '')))) out.add(m[1].toLowerCase());
  return [...out];
}

/**
 * The closest slug to `want`, or null.
 *
 * Only a candidate that is a SHORTER form of ours is accepted — `want` starting
 * with it. A longer candidate is a different show: matching the other way round
 * is exactly how "attack on titan" once resolved to
 * `attack-on-titan-junior-high`, a real page for a real spin-off, and quietly
 * handed back the wrong show's filler list.
 */
function bestSlug(want, slugs) {
  if (!want) return null;
  const near = (slugs || []).filter((s) => s && s !== want && want.startsWith(s));
  if (!near.length) return null;
  near.sort((a, b) => Math.abs(a.length - want.length) - Math.abs(b.length - want.length));
  return near[0];
}

/** A title, reduced to words, for comparing link labels. */
function titleWords(s) {
  return decodeEntities(String(s == null ? '' : s))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Every `<a>` pointing at a show, with its own label.
 *
 * The label is what makes this trustworthy: the search results render
 * `<h3 class="title"><a href="…/shows/attack-titan">Attack on Titan</a></h3>`, so
 * the link carries the show's name. Anchors whose content is only an image (the
 * sidebar's latest-update cards) come back with an empty label and are ignored.
 */
function showAnchors(html) {
  const out = [];
  const re = /<a\b[^>]*href="([^"]*\/shows\/([^"'#?\s/]+))"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const label = titleWords(String(m[3]).replace(/<[^>]*>/g, ' '));
    if (label) out.push({ slug: m[2].toLowerCase(), label });
  }
  return out;
}

/**
 * The episode rows of one show page.
 *
 * Every episode is a `<tr class="<type> odd|even" id="eps-N">`, and the type is
 * the site's own vocabulary: `filler`, `mixed_canon/filler`, `manga_canon`,
 * `anime_canon`. Only the first two are worth tagging — canon needs no mark, and
 * a *mixed* episode is deliberately not treated as skippable, because half of it
 * is the story.
 */
function parseShow(html) {
  const filler = [];
  const mixed = [];
  let total = 0;
  for (const row of String(html || '').split(/<tr\b/i)) {
    const idm = row.match(/\bid="eps-(\d+)"/i);
    if (!idm) continue;
    const ep = Number(idm[1]);
    if (!ep) continue;
    total += 1;
    const cls = (row.match(/\bclass="([^"]*)"/i) || [])[1] || '';
    if (/mix/i.test(cls)) mixed.push(ep);
    else if (/(^|\s)filler(\s|$)/i.test(cls)) filler.push(ep);
  }
  filler.sort((a, b) => a - b);
  mixed.sort((a, b) => a - b);
  return { filler, mixed, total };
}

/**
 * The show's slug, read out of its search page.
 *
 * Deliberately matched on the SLUG, not on the link's text. On the real results
 * page the show's still is inside the anchor — `<a href="/shows/naruto"><img …>`
 * — so the anchor's text is an image and nothing else, and a text-matching
 * parser finds no show for a title the site has listed for years. The URL is
 * just the title slugified, so the URLs are the reliable signal: an exact slug
 * wins, then the closest prefix ("attack-on-titan" over
 * "attack-on-titan-junior-high").
 */
function pickSlug(title, searchHtml) {
  const want = slugify(title);
  const wantWords = titleWords(title);
  if (!want && !wantWords) return null;
  const found = showAnchors(searchHtml);

  // 1. The link's own label is the title. This is the strongest signal and the
  //    one that survives the site's habit of dropping connector words: the
  //    label says "Attack on Titan" even though the URL says attack-titan.
  if (wantWords) {
    const exact = found.find((a) => a.label === wantWords);
    if (exact) return exact.slug;
    const near = found.filter((a) => a.label.startsWith(wantWords) || wantWords.startsWith(a.label));
    if (near.length) {
      near.sort((a, b) => Math.abs(a.label.length - wantWords.length) - Math.abs(b.label.length - wantWords.length));
      return near[0].slug;
    }
  }

  // 2. Fall back to the URLs, which is all that is left when a result has no
  //    usable label.
  const slugs = [...new Set(found.map((a) => a.slug).concat(slugsIn(searchHtml)))];
  if (want && slugs.includes(want)) return want;
  return bestSlug(want, slugs);
}

async function defaultFetcher(url) {
  const res = await httpRequest(url, {
    timeout: FETCH_TIMEOUT,
    headers: { Accept: 'text/html,application/xhtml+xml' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function record(key, value) {
  const c = load();
  c[key] = { ts: Date.now(), ...value };
  persist();
  return c[key];
}

/** The cached entry for a title, or null. Never touches the network. */
function cached(malId) {
  const key = String(malId == null ? '' : malId);
  if (!key) return null;
  const hit = load()[key];
  if (!hit) return null;
  if (hit.none) {
    const ttl = hit.error ? ERROR_TTL : NONE_TTL;
    if (Date.now() - (hit.ts || 0) > ttl) return null;
  }
  return hit;
}

/**
 * Make sure a title's tags are known, fetching if not.
 *
 * Concurrent callers share one request (`inflight`), and the promise never
 * rejects: a caller that awaits it always gets an entry or null, so a fetch
 * failure can never surface as a page error.
 */
/** Fetch one show page and parse it; null when it is not a real show page. */
async function fetchShow(fetcher, slug) {
  try {
    const html = await fetcher(`${BASE}/shows/${slug}`);
    const parsed = parseShow(html);
    return parsed.total ? { slug, ...parsed } : null;
  } catch {
    return null; // a 404 for a guessed slug is the normal way a guess misses
  }
}

async function ensure(malId, title, { fetcher = defaultFetcher } = {}) {
  const key = String(malId == null ? '' : malId);
  if (!key || !title) return null;
  const hit = cached(key);
  if (hit) return hit;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    try {
      // Try the URL the title implies, directly. The site's paths are just the
      // slugified title, so the common case costs ONE request and never touches
      // a search results page at all. A page that parses is proof the guess was
      // right — an empty parse is not a show, so a wrong guess is harmless.
      for (const guess of slugCandidates(title)) {
        const found = await fetchShow(fetcher, guess);
        if (found) return record(key, found);
      }
      // Not a straight slug. Ask the site, then read the /shows/ links out of
      // the answer (see pickSlug for why the links' text is not usable).
      const searchHtml = await fetcher(`${BASE}/search/node?keys=${encodeURIComponent(String(title))}`);
      const slug = pickSlug(title, searchHtml);
      if (slug) {
        const found = await fetchShow(fetcher, slug);
        if (found) return record(key, found);
      }
      return record(key, { none: true });
    } catch {
      // Remember the failure so a dead site is not re-asked on every page view.
      return record(key, { none: true, error: true });
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, job);
  return job;
}

/** The shape the client wants: just the tags, and only when there are any. */
function tags(malId) {
  const hit = cached(malId);
  if (!hit || hit.none) return null;
  return { filler: hit.filler || [], mixed: hit.mixed || [], total: hit.total || 0 };
}

/** Test seam: forget the in-memory cache (a fresh read on next call). */
function _reset() {
  cache = null;
  inflight.clear();
}

module.exports = {
  CACHE_FILE,
  NONE_TTL,
  ERROR_TTL,
  cached,
  ensure,
  tags,
  parseShow,
  pickSlug,
  slugify,
  slugCandidates,
  withoutStopwords,
  slugsIn,
  showAnchors,
  bestSlug,
  titleWords,
  _reset,
};
