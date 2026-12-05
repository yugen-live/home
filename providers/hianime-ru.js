'use strict';
// hianime-ru.js — HiAnime's second build, hianimes.ru.
//
// HiAnime serves TWO live frontends: the ani-cli-tracked one this app uses as
// its primary source (providers/hianime.js) and a redesigned build on
// hianimes.ru with a different page structure and a /ajax/v2 API. This
// provider speaks the second build, so a catalogue gap or a lost episode on
// the primary has a same-brand backup before the chain walks on to anidb and
// the mirrors. It is deliberately NOT the pin default — the primary's direct
// playlists are still the better answer when they resolve.
//
// The .ru flow, as its own watch.min.js performs it:
//
//   /filter?keyword=<q>                       -> cards: <a href="/info/<slug>-<seriesId>"
//                                                title="…" data-id="<seriesId>">
//   /ajax/v2/episode/list/<seriesId>          -> { episodes: [1..n], dubEpisodes: [...] }
//   /ajax/v2/episode/servers?episodeId=<n>&mov_id=<seriesId>
//                                             -> { html: [ …server-item divs… ] }
//                                                each carries data-type (sub|dub),
//                                                data-server-id and an encrypted
//                                                blob in data-id
//   /ajax/v2/episode/sources?id=<blob>        -> { link: "<embed url>", server }
//
// The link for server 4 is the MegaPlay player (lib/megaplay.js unwraps it,
// fallback CDN included); servers 1 and 2 are framed players, which are kept
// as the embed pool for the caller rather than dead ends.
//
// Endpoint overridable via providers/sources.json ("hianimeRuBase").

const { httpRequest, FetchError, decodeEntities } = require('../lib/fetchx');
const megaplay = require('../lib/megaplay');

const BASE = require('./sources').sourceFor('hianimeRuBase', 'https://hianimes.ru');
const UA_REF = `${BASE}/`;

function hostLabel(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

async function fetchText(url, referer, timeout = 15000) {
  let res;
  try {
    res = await httpRequest(url, { timeout, ...(referer ? { referer } : {}) });
  } catch (err) {
    throw new FetchError(`${hostLabel(url)} unreachable: ${err.message}`, { cause: err });
  }
  if (!res.ok) throw new FetchError(`${hostLabel(url)} HTTP ${res.status}`, { status: res.status });
  return res.text();
}

/** The servers/sources JSON puts escaped HTML in a string — sometimes an array of them. */
function htmlOf(json) {
  const raw = Array.isArray(json.html) ? json.html.join('') : String(json.html || '');
  return raw.replace(/\\(["\\/])/g, '$1');
}

// --------------------------------------------------------------------------- catalogue

/** The series id is the trailing number of an /info/<slug>-<id> href. */
function seriesIdFromHref(href) {
  const m = String(href || '').match(/-(\d+)\/?$/);
  return m ? m[1] : null;
}

async function search(q) {
  const html = await fetchText(`${BASE}/filter?keyword=${encodeURIComponent(q)}`, UA_REF);
  if (/<title>\s*Just a moment/i.test(html)) {
    throw new FetchError(`${hostLabel(BASE)} blocked by Cloudflare`);
  }
  const results = [];
  const seen = new Set();
  // The poster anchor is the one place slug, title and series id sit together.
  const cardRe = /<a[^>]*href="(\/info\/[^"]+)"[^>]*?title="([^"]*)"[^>]*?data-id="(\d+)"[^>]*>/gi;
  let m;
  while ((m = cardRe.exec(html))) {
    const [, href, rawTitle, id] = m;
    if (seen.has(id)) continue;
    seen.add(id);
    // The poster image and the sub/dub tickers sit just before the anchor.
    const block = html.slice(Math.max(0, m.index - 700), m.index + 100);
    const imgs = [...block.matchAll(/<img[^>]+data-src="([^"]+)"/gi)];
    const subCount = block.match(/tick-sub[^>]*>(?:<i[^>]*>\s*<\/i>)?\s*(\d+)/i);
    const dubCount = block.match(/tick-dub[^>]*>(?:<i[^>]*>\s*<\/i>)?\s*(\d+)/i);
    results.push({
      id,
      title: decodeEntities(rawTitle) || String(href).replace(/^\/info\//, ''),
      poster: imgs.length ? imgs[imgs.length - 1][1] : '',
      subCount: subCount ? Number(subCount[1]) : null,
      dubCount: dubCount ? Number(dubCount[1]) : null,
    });
  }
  if (!results.length) throw new FetchError(`${hostLabel(BASE)} has no title for “${q}”`);
  return results.slice(0, 20);
}

/** The series page /ajax call: structured JSON with episode-number arrays. */
async function fetchEpisodeList(seriesId) {
  const text = await fetchText(`${BASE}/ajax/v2/episode/list/${encodeURIComponent(seriesId)}`, UA_REF);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new FetchError(`${hostLabel(BASE)} episode list was not JSON`);
  }
  if (!json || json.status === false) throw new FetchError(`${hostLabel(BASE)} listed no episodes for ${seriesId}`);
  return json;
}

/** /ajax/v2/episode/list -> [{ id: "<seriesId>:<n>", number: n }] */
async function episodes(animeId) {
  const seriesId = String(animeId || '').split('-').pop();
  const json = await fetchEpisodeList(seriesId);
  const subs = (json.episodes || []).map(Number).filter(Number.isFinite);
  const dubs = (json.dubEpisodes || []).map(Number).filter(Number.isFinite);
  const numbers = subs.length ? subs : dubs;
  const dubSet = new Set(dubs);
  const out = numbers
    .map((n) => ({ id: `${seriesId}:${n}`, number: n, ...(dubSet.has(n) ? { lang: 'dub' } : {}) }))
    .sort((a, b) => a.number - b.number);
  if (!out.length) throw new FetchError(`${hostLabel(BASE)} listed no episodes for ${seriesId}`);
  return out;
}

/** Does this episode have an English dub? (drives the Dub button in the UI) */
async function dubAvailable(episodeId) {
  try {
    const [seriesId, num] = String(episodeId).split(':');
    const json = await fetchEpisodeList(seriesId);
    const dubs = new Set((json.dubEpisodes || []).map(Number));
    return dubs.has(Number(num));
  } catch {
    return false;
  }
}

// --------------------------------------------------------------------------- playback

/** Server list for one episode -> [{ type, id (blob), serverId }] */
async function serversFor(seriesId, epNumber) {
  const url = `${BASE}/ajax/v2/episode/servers?episodeId=${encodeURIComponent(epNumber)}&mov_id=${encodeURIComponent(seriesId)}`;
  const text = await fetchText(url, UA_REF);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new FetchError(`${hostLabel(BASE)} server list was not JSON`);
  }
  if (!json || json.status === false) throw new FetchError(`${hostLabel(BASE)} listed no servers for this episode`);
  const html = htmlOf(json);
  const out = [];
  for (const tag of html.match(/<[^>]*server-item[^>]*>/g) || []) {
    const type = tag.match(/data-type="([^"]+)"/);
    const blob = tag.match(/data-id="([^"]+)"/);
    const serverId = tag.match(/data-server-id="(\d+)"/);
    if (!blob) continue;
    out.push({
      type: (type ? type[1] : '').toLowerCase(),
      id: blob[1],
      serverId: serverId ? Number(serverId[1]) : null,
    });
  }
  return out;
}

/** Encrypted server blob -> { link, server } — the embed URL the site frames. */
async function sourcesFor(blob) {
  const url = `${BASE}/ajax/v2/episode/sources?id=${encodeURIComponent(blob)}`;
  const text = await fetchText(url, UA_REF);
  try {
    const json = JSON.parse(text);
    if (!json || json.status === false || !json.link) return null;
    return json;
  } catch {
    return null;
  }
}

/**
 * The embed page, with the same plain-HTTP retry hianime.js uses: a network
 * filter's TLS interception breaks hosts whose plain front still answers.
 */
async function fetchEmbedPage(embedUrl) {
  const attempts = [embedUrl];
  if (/^https:\/\//i.test(embedUrl)) attempts.push(embedUrl.replace(/^https:/i, 'http:'));
  let lastErr = null;
  for (const url of attempts) {
    try {
      const res = await httpRequest(url, { timeout: 12000, referer: UA_REF });
      if (!res.ok) {
        lastErr = new FetchError(`${hostLabel(url)} HTTP ${res.status}`, { status: res.status });
        continue;
      }
      return { html: await res.text(), url, downgraded: url !== embedUrl };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new FetchError(`${hostLabel(embedUrl)} unreachable`);
}

/** Server 4 is MegaPlay (unwraps to a direct playlist); the others are framed players. */
const SERVER_RANK = { 4: 0, 1: 1, 2: 2 };
const serverRank = (s) => (s.serverId != null && SERVER_RANK[s.serverId] != null ? SERVER_RANK[s.serverId] : 3);

/**
 * Resolve an episode ("<seriesId>:<n>") to a direct playlist.
 * lang: 'sub' (Japanese audio + subtitles) | 'dub' (English audio).
 */
async function resolve(episodeId, lang = 'sub') {
  const [seriesId, numRaw] = String(episodeId).split(':');
  const epNumber = Number(numRaw);
  if (!seriesId || !Number.isFinite(epNumber)) {
    throw new FetchError(`${hostLabel(BASE)}: malformed episode id`);
  }
  const want = lang === 'dub' || lang === 'eng' ? 'dub' : 'sub';

  const list = await serversFor(seriesId, epNumber);
  if (!list.length) throw new FetchError(`${hostLabel(BASE)} listed no servers for this episode`);
  const attempts = list.filter((s) => s.type === want).sort((a, b) => serverRank(a) - serverRank(b));

  const errors = [];
  let embedFallback = null; // { stream, rank }
  const considerEmbed = (stream, rank) => {
    if (!embedFallback || rank > embedFallback.rank) embedFallback = { stream, rank };
  };
  const embedOf = (url) => ({
    url,
    referer: UA_REF,
    embed: true,
    playerName: hostLabel(url),
    malId: (url.match(/\/mal\/(\d+)\//) || [])[1] || null,
    unverified: true,
  });

  for (const server of attempts) {
    let src;
    try {
      src = await sourcesFor(server.id);
    } catch (err) {
      errors.push(`server ${server.serverId}: ${err.message}`);
      continue;
    }
    if (!src) {
      errors.push(`server ${server.serverId}: no source returned`);
      continue;
    }
    const link = src.link;
    if (!/^https?:\/\//i.test(link)) {
      errors.push(`server ${server.serverId}: unknown link shape`);
      continue;
    }

    // MegaPlay first: its unwrapper (fallback CDN included) yields a playlist
    // our own player can drive — quality menu, resume, subtitles.
    if (megaplay.isMegaplay(link)) {
      try {
        const { html } = await fetchEmbedPage(link);
        const direct = await megaplay.direct(link, html);
        if (direct) {
          return {
            url: direct.url,
            referer: direct.referer,
            playerName: hostLabel(link),
            malId: (link.match(/\/mal\/(\d+)\//) || [])[1] || null,
            tracks: direct.tracks,
            intros: direct.intros,
            outro: direct.outro,
            viaFallback: direct.viaFallback || undefined,
            serverName: `server ${server.serverId}`,
          };
        }
        considerEmbed({ ...embedOf(link), html, reason: 'its CDN did not verify from this machine' }, 3);
        errors.push(`server ${server.serverId}: MegaPlay did not verify`);
      } catch (err) {
        errors.push(`server ${server.serverId}: ${err.message}`);
        considerEmbed(embedOf(link), 3);
      }
      continue;
    }

    // Framed players: keep the best page for the caller's embed pool.
    considerEmbed(embedOf(link), serverRank(server) + 1);
    errors.push(`server ${server.serverId}: framed player only`);
  }

  const kinds = [...new Set(list.map((s) => s.type).filter(Boolean))];
  const fail = (message) => {
    const err = new FetchError(message);
    if (embedFallback) err.embedFallback = embedFallback.stream;
    throw err;
  };
  if (!attempts.length) {
    fail(
      (want === 'dub'
        ? `No English dub for this episode${kinds.includes('sub') ? ' — subtitled track only' : ''}`
        : `No subtitled track for this episode${kinds.includes('dub') ? ' — English dub only' : ''}`) +
        ` (server list has only ${kinds.join(', ') || 'nothing'})`
    );
  }
  fail(`no playable stream (${errors.join(' | ')})`);
}

async function status() {
  try {
    const res = await httpRequest(`${BASE}/home`, { timeout: 9000, referer: UA_REF });
    if (!res.ok) return { ok: false, detail: `${hostLabel(BASE)} HTTP ${res.status}` };
    const html = await res.text();
    if (/<title>\s*Just a moment/i.test(html)) return { ok: false, detail: `${hostLabel(BASE)} blocked by Cloudflare` };
    if (!/film-name/.test(html)) return { ok: false, detail: `${hostLabel(BASE)} home page lists no titles` };
    return { ok: true, detail: 'online (HiAnime mirror)' };
  } catch (err) {
    return { ok: false, detail: `${hostLabel(BASE)}: ${err.message}` };
  }
}

module.exports = {
  name: 'hianime2',
  label: 'HiAnime mirror (hianimes.ru)',
  BASE,
  search,
  episodes,
  dubAvailable,
  serversFor,
  sourcesFor,
  resolve,
  status,
};
