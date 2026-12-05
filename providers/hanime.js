'use strict';
// hanime.js — the private shelf's Hanime catalogue.
//
// Hanime removed per-query search from its old API. Its current search page
// downloads one JSON index and filters it in the browser, so this provider does
// the same: fetch the index once, keep it in memory, and match locally. That is
// also why the index is only ever loaded for the private shelf — a normal search
// must not pay for (or see) this catalogue at all.
//
// Playback is a two-step signed handshake. The site's player mints an
// AES-GCM token, signs the request with a short-lived SHA-256 digest, and gets a
// manifest back in the X-Token response header. The manifest holds normal HLS
// playlists (1080p is premium-only; 720p is what a guest gets). Their URLs carry
// a signed token instead of a `.m3u8` suffix, so a stream from here is marked
// `hls: true` — the player must not infer the engine from the filename.

const crypto = require('crypto');
const { FetchError, withRetry, httpRequest } = require('../lib/fetchx');

const SEARCH_URL = 'https://guest.freeanimehentai.net/api/v11/search_hvs';
const SITE = 'https://hanime.tv';
const HANDSHAKE_URL = 'https://auth.hanime.tv/api/v11/handshake';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const INDEX_TTL = 6 * 60 * 60 * 1000;
const STREAM_TTL = 8 * 60 * 1000;
const MAX_RESULTS = 12;

// The handshake is deliberately obfuscated, not secret: Hanime's own client
// ships these constants. The AES key is SHA-256("htv-insecure-handshake-v1").
const AES_KEY = crypto.createHash('sha256').update('htv-insecure-handshake-v1').digest();
const AES_AAD = Buffer.from('htv-insecure-v1');

let cache = null; // { ts, records }
let pending = null;
const streamCache = new Map(); // slug -> { ts, stream }

function plainText(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalize a title for matching while keeping non-Latin scripts usable. */
function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function yearOf(row) {
  for (const value of [row.released_at, row.created_at]) {
    const year = Number(String(value || '').slice(0, 4));
    if (year > 1900 && year < 2100) return year;
  }
  for (const value of [row.released_at_unix, row.created_at_unix]) {
    const seconds = Number(value);
    if (seconds > 0) return new Date(seconds * 1000).getUTCFullYear();
  }
  return null;
}

function decodeId(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch {
    return String(value || '');
  }
}

function slugOf(idOrSlug) {
  return decodeId(idOrSlug).replace(/^hanime:/i, '').trim();
}

function pageUrl(slug) {
  return `${SITE}/videos/hentai/${encodeURIComponent(slug)}`;
}

function toRecord(row) {
  if (!row || typeof row !== 'object') return null;
  const slug = String(row.slug || '').trim();
  const title = plainText(row.name);
  if (!slug || !title) return null;
  const tags = Array.isArray(row.tags)
    ? row.tags.map((tag) => plainText(tag)).filter(Boolean)
    : [];
  return {
    id: `hanime:${slug}`,
    hanimeSlug: slug,
    externalUrl: pageUrl(slug),
    title,
    titleEnglish: title,
    poster: String(row.cover_url || row.poster_url || ''),
    year: yearOf(row),
    episodes: 1,
    type: 'Hanime',
    status: 'Finished',
    isAdult: true,
    genres: tags.slice(0, 8),
    synopsis: plainText(row.description).slice(0, 600),
    brand: plainText(row.brand) || undefined,
    _search_titles: plainText(row.search_titles),
    _views: Number(row.views) || 0,
  };
}

/** Load and index the catalogue. Concurrent callers share one download. */
async function loadIndex() {
  if (cache && Date.now() - cache.ts < INDEX_TTL) return cache.records;
  if (pending) return pending;
  pending = (async () => {
    let res;
    try {
      res = await withRetry(
        () =>
          fetch(SEARCH_URL, {
            headers: {
              'User-Agent': UA,
              Accept: 'application/json',
              Origin: SITE,
              Referer: `${SITE}/search`,
            },
            signal: AbortSignal.timeout(20000),
          }).catch((err) => {
            throw new FetchError(`Network error fetching ${SEARCH_URL}: ${err.message}`, {
              url: SEARCH_URL,
              cause: err,
            });
          }),
        { attempts: 2 }
      );
    } catch (err) {
      if (cache) return cache.records; // a stale index beats an empty shelf
      throw new FetchError(`Hanime unreachable: ${err.message}`, { cause: err });
    }
    if (!res.ok) {
      if (cache) return cache.records;
      throw new FetchError(`Hanime HTTP ${res.status}`, { status: res.status, url: SEARCH_URL });
    }
    let json;
    try {
      json = await res.json();
    } catch (err) {
      if (cache) return cache.records;
      throw new FetchError(`Hanime returned unreadable data: ${err.message}`, { cause: err });
    }
    const rows = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : [];
    const records = rows.map(toRecord).filter(Boolean);
    if (!records.length) {
      if (cache) return cache.records;
      throw new FetchError('Hanime returned an empty catalogue');
    }
    cache = { ts: Date.now(), records };
    return records;
  })().finally(() => {
    pending = null;
  });
  return pending;
}

/** One edit (or a prefix) is the difference between a typo and a miss. */
function nearWord(a, b) {
  if (a === b) return true;
  if (b.startsWith(a)) return true;
  if (a.length < 4 || Math.abs(a.length - b.length) > 1 || a[0] !== b[0]) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length] <= 1;
}

/** Local, ranked search over the downloaded catalogue. */
function match(records, query, limit = MAX_RESULTS) {
  const wanted = normalize(query);
  if (!wanted) return [];
  const tokens = wanted.split(' ').filter(Boolean);
  const hits = [];
  for (const record of records) {
    const name = normalize(record.title);
    if (!name) continue;
    const brand = normalize(record.brand || '');
    const haystack = `${name} ${normalize(record._search_titles || '')} ${brand}`;
    const words = haystack.split(' ').filter(Boolean);
    if (!tokens.every((token) => words.some((word) => nearWord(token, word)))) continue;
    let score = 100;
    if (name === wanted) score = 1000;
    else if (name.startsWith(`${wanted} `)) score = 700;
    else if (name.startsWith(wanted)) score = 600;
    else if (name.includes(wanted)) score = 500;
    else if (tokens.every((token) => name.includes(token))) score = 350;
    score += Math.min(90, Math.log10(record._views + 10) * 15);
    hits.push({ record, score });
  }
  hits.sort((a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title));
  return hits.slice(0, Math.max(1, Math.min(50, Number(limit) || MAX_RESULTS))).map((hit) => hit.record);
}

/** Public search shape: no private index fields leak into a search card. */
async function search(query, limit = MAX_RESULTS) {
  const records = await loadIndex();
  return match(records, query, limit).map(({ _search_titles, _views, ...record }) => record);
}

/**
 * The most-watched videos, for the private shelf's own home row.
 *
 * The index already carries view counts, so this is a sort, not another
 * request. It is only ever called for the private shelf (see server.js): like
 * search, a normal profile never loads the index at all.
 */
async function popular(limit = 18) {
  const records = await loadIndex();
  return [...records]
    .sort((a, b) => b._views - a._views || a.title.localeCompare(b.title))
    .slice(0, Math.max(1, Math.min(40, Number(limit) || 18)))
    .map(({ _search_titles, _views, ...record }) => record);
}

/** One record by slug, for direct ids (`hanime:<slug>`). */
async function anime(idOrSlug) {
  const slug = slugOf(idOrSlug);
  if (!slug) throw new FetchError('Hanime: a video slug is required', { status: 400 });
  const records = await loadIndex();
  const found = records.find((record) => record.hanimeSlug === slug);
  if (!found) throw new FetchError('No such anime', { status: 404 });
  const { _search_titles, _views, ...record } = found;
  return {
    ...record,
    // The title page's own decoration. Hanime has no episode list or stills;
    // one video is one episode, and its cover is the only image there is.
    episodeTitles: { 1: record.title },
    episodeImages: record.poster ? { 1: record.poster } : {},
    studios: record.brand ? [record.brand] : [],
  };
}

/** The one-episode mapping the title page and player both understand. */
function mapping(info) {
  const slug = slugOf(info && info.hanimeSlug);
  const title = (info && (info.titleEnglish || info.title)) || 'Hanime video';
  return {
    provider: 'hanime',
    providerLabel: 'Hanime',
    animeId: slug,
    title,
    poster: (info && info.poster) || '',
    episodes: [{ id: `hanime:${slug}`, number: 1, lang: 'sub', title }],
    languages: { sub: true, dub: false },
    dubCount: 0,
    ts: Date.now(),
  };
}

function digestToken(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
  cipher.setAAD(AES_AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const wrapped = {
    v: 1,
    alg: 'AES-256-GCM',
    iv: iv.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''),
    tag: cipher.getAuthTag().toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''),
    data: data.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''),
  };
  return Buffer.from(JSON.stringify(wrapped), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function parseToken(value) {
  const wrapped = JSON.parse(Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    AES_KEY,
    Buffer.from(wrapped.iv.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  );
  decipher.setAAD(AES_AAD);
  decipher.setAuthTag(Buffer.from(wrapped.tag.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(wrapped.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
    decipher.final(),
  ]).toString('utf8');
  return JSON.parse(plain);
}

/** The short-lived request signature the handshake expects. */
function signatureFor(timestamp) {
  return crypto
    .createHash('sha256')
    .update(`${timestamp},Xkdi29,https://hanime.tv,mn2,${timestamp}`)
    .digest('hex');
}

async function handshake(slug) {
  const timestamp = Math.floor(Date.now() / 1000);
  const token = digestToken({
    timestamp_unix: timestamp,
    directive: 'htv_player_handshake',
    slug,
  });
  const res = await withRetry(
    () =>
      httpRequest(HANDSHAKE_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: SITE,
          Referer: `${SITE}/`,
          'X-Csrf-Token': 'null',
          'X-Signature': signatureFor(timestamp),
          'X-Time': String(timestamp),
          'X-Signature-Version': 'web2',
        },
        body: JSON.stringify({ token }),
        timeout: 15000,
      }),
    { attempts: 2 }
  );
  if (!res.ok) {
    throw new FetchError(`Hanime handshake refused (HTTP ${res.status})`, {
      status: res.status,
      url: HANDSHAKE_URL,
    });
  }
  const encoded = res.headers.get('x-token');
  if (!encoded) throw new FetchError('Hanime handshake returned no manifest');
  let manifest;
  try {
    manifest = parseToken(encoded);
  } catch (err) {
    throw new FetchError(`Hanime manifest could not be read: ${err.message}`, { cause: err });
  }
  return manifest;
}

/**
 * The manifest's playable renditions, best first.
 *
 * Every source is its own complete playlist (there is no master playlist), so
 * the quality menu is built from these rather than hls.js levels. Premium
 * renderings arrive with `kind: 'promotion'` and an empty `src`; they are not
 * playable, so they are filtered out here rather than offered as a dead option.
 */
function variantsFrom(manifest) {
  const sources = (manifest && Array.isArray(manifest.sources) ? manifest.sources : [])
    .filter((source) => source && source.kind === 'normal' && source.src)
    .sort((a, b) => Number(b.height || 0) - Number(a.height || 0));
  const variants = [];
  for (const source of sources) {
    let url;
    try {
      url = new URL(source.src, SITE).href;
    } catch {
      continue;
    }
    variants.push({
      url,
      label: source.label || (source.height ? `${source.height}p` : 'Auto'),
      height: Number(source.height) || 0,
    });
  }
  return variants;
}

/** The stream shape the player consumes, built from one handshake manifest. */
function streamFrom(manifest, slug) {
  const variants = variantsFrom(manifest);
  if (!variants.length) throw new FetchError('Hanime returned no playable sources');
  return {
    url: variants[0].url,
    // The playlist has no extension, so say what it is rather than making the
    // player guess. Without this the browser gets a text playlist as a video
    // source and refuses to play it.
    hls: true,
    // The CDN checks the video page, not the API origin.
    referer: pageUrl(slug),
    tracks: [],
    playerName: 'Hanime',
    quality: variants[0].label,
    variants,
  };
}

/** Resolve one Hanime video to a direct HLS playlist. */
async function resolve(idOrSlug) {
  const slug = slugOf(idOrSlug);
  if (!slug) throw new FetchError('Hanime: a video slug is required', { status: 400 });
  const cached = streamCache.get(slug);
  if (cached && Date.now() - cached.ts < STREAM_TTL) return cached.stream;

  const manifest = await handshake(slug);
  const stream = streamFrom(manifest, slug);
  streamCache.set(slug, { ts: Date.now(), stream });
  return stream;
}

function externalUrl(idOrSlug) {
  const slug = slugOf(idOrSlug);
  return slug ? pageUrl(slug) : '';
}

function isHanimeId(id) {
  return decodeId(id).startsWith('hanime:');
}

module.exports = {
  name: 'hanime',
  label: 'Hanime',
  search,
  popular,
  anime,
  mapping,
  resolve,
  match,
  loadIndex,
  normalize,
  externalUrl,
  isHanimeId,
  digestToken,
  parseToken,
  signatureFor,
  variantsFrom,
  streamFrom,
  SEARCH_URL,
  HANDSHAKE_URL,
};
