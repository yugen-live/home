'use strict';
// anidb.js — provider backed by the anidb.app network, the exact source ani-cli 5.x
// scrapes. A faithful port of ani-cli 5.0.4's flow:
//   browse?q=                                   -> HTML search results (anime/<id> + alt title)
//   api/frontend/anime/<id>/episodes            -> JSON [{id, number}]
//   api/frontend/episode/<epId>/languages       -> JSON [{code, embed_url}]
//   <embed_url>                                 -> JS `file: '<m3u8>'`
//   <m3u8 master>                               -> quality variants
//
// The site is served from more than one host. When the main one goes into
// maintenance (anidb.app answers 503 — which happens regularly) the API is
// still served by the sibling host, so every call falls through the host list
// instead of failing outright. That keeps the provider online and able to
// resolve real m3u8 streams during maintenance windows.

const { httpRequest, FetchError, decodeEntities } = require('../lib/fetchx');

const HOSTS = ['https://anidb.app', 'https://anidb.to'];
const PRIMARY = HOSTS[0];

function hostLabel(base) {
  return base.replace(/^https?:\/\//, '');
}

/** Fetch `path` from one host. Throws (with a readable reason) on failure. */
async function fetchFrom(base, path, opts = {}) {
  let res;
  try {
    res = await httpRequest(`${base}${path}`, { timeout: 9000, referer: `${base}/`, ...opts });
  } catch (err) {
    throw new FetchError(`${hostLabel(base)} unreachable: ${err.message}`, { cause: err });
  }
  if (res.status === 503) {
    throw new FetchError(`${hostLabel(base)} is under maintenance (HTTP 503)`, { status: 503 });
  }
  if (!res.ok) {
    throw new FetchError(`${hostLabel(base)} HTTP ${res.status} for ${path}`, { status: res.status });
  }
  return res;
}

/** Run `fn(host)` against each host in order; return the first success. */
async function firstHost(fn, what) {
  const errors = [];
  let lastErr = null;
  for (const base of HOSTS) {
    try {
      return await fn(base);
    } catch (err) {
      lastErr = err;
      errors.push(err.message);
    }
  }
  if (lastErr instanceof FetchError && errors.length === 1) throw lastErr;
  throw new FetchError(`${what} failed: ${errors.join(' | ')}`);
}

/** GET /browse?q=… -> [{ id, title, poster }] (needs the frontend host) */
function search(q) {
  return firstHost(async (base) => {
    const res = await fetchFrom(base, `/browse?q=${encodeURIComponent(q)}`);
    const html = await res.text();
    const results = [];
    // Same spirit as ani-cli: split on <a href and match anime/<id> + alt="<title>"
    const linkRe = /<a\s[^>]*href="\/anime\/([a-z0-9-]+-\d+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRe.exec(html))) {
      const id = m[1];
      const inner = m[2];
      const altMatch = inner.match(/alt="([^"]*)"/i);
      const imgMatch = inner.match(/<img[^>]+src="([^"]+)"/i);
      let title = altMatch ? altMatch[1] : '';
      if (!title) {
        const textMatch = inner.match(/>([^<>]{2,})</);
        title = textMatch ? textMatch[1] : '';
      }
      title = decodeEntities(title);
      if (!title) continue;
      if (results.some((r) => r.id === id)) continue;
      results.push({ id, title, poster: imgMatch ? imgMatch[1] : '' });
    }
    // Fall back to ani-cli's line-based regex if block parsing found nothing
    if (results.length === 0) {
      const oneLine = html.replace(/\n/g, ' ').replace(/<a href/g, '\n<a href');
      const re = /.*anime\/([a-z0-9-]+-\d+)".*alt="([^"]+)".*/g;
      let mm;
      while ((mm = re.exec(oneLine))) {
        results.push({ id: mm[1], title: decodeEntities(mm[2]), poster: '' });
      }
    }
    if (results.length === 0) {
      throw new FetchError(`${hostLabel(base)}: search page had no results markup`);
    }
    return results;
  }, 'anidb search');
}

/** GET /anime/<id> -> { malId, genres, poster, title } (best effort) */
function anime(id) {
  return firstHost(async (base) => {
    const res = await fetchFrom(base, `/anime/${id}`);
    const html = await res.text();
    const og = (name) => {
      const m = html.match(new RegExp(`property="og:${name}"[^>]*content="([^"]+)"`));
      return m ? decodeEntities(m[1]) : '';
    };
    const malMatch = html.match(/https:\/\/myanimelist\.net\/anime\/(\d+)/);
    const genres = [];
    const genreRe = /<a[^>]*href="[^"]*genre[^"]*"[^>]*>([^<]{2,})<\/a>/gi;
    let gm;
    while ((gm = genreRe.exec(html))) {
      const g = decodeEntities(gm[1]).replace(/,$/, '');
      if (g && !genres.includes(g)) genres.push(g);
    }
    return {
      id,
      malId: malMatch ? parseInt(malMatch[1], 10) : null,
      title: og('title') || '',
      poster: og('image') || '',
      genres: genres.slice(0, 12),
    };
  }, 'anidb anime lookup');
}

/** GET /api/frontend/anime/<id>/episodes -> [{ id, number }] */
function episodes(animeId) {
  return firstHost(async (base) => {
    const res = await fetchFrom(base, `/api/frontend/anime/${encodeURIComponent(animeId)}/episodes`);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new FetchError('anidb episodes: invalid JSON');
    }
    const list = Array.isArray(json) ? json : json.data || json.episodes || [];
    const out = [];
    for (const ep of list) {
      if (ep && ep.id != null && ep.number != null) {
        out.push({ id: String(ep.id), number: Number(ep.number) });
      }
    }
    if (out.length === 0) {
      // ani-cli's regex fallback: "id":(\d+).*"number":(\d+)
      const re = /"id":(\d+).*?"number":(\d+)/g;
      let m;
      while ((m = re.exec(text))) out.push({ id: m[1], number: Number(m[2]) });
    }
    out.sort((a, b) => a.number - b.number);
    return out;
  }, 'anidb episodes');
}

/** Resolve an episode to its m3u8 master URL. lang: 'jpn' (sub) | 'eng' (dub). */
function resolve(episodeId, lang = 'jpn') {
  return firstHost(async (base) => {
    const res = await fetchFrom(base, `/api/frontend/episode/${encodeURIComponent(episodeId)}/languages`);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new FetchError('anidb languages: invalid JSON');
    }
    const list = Array.isArray(json) ? json : json.data || json.languages || [];
    const wantDub = lang === 'eng' || lang === 'dub';
    const wanted = wantDub ? ['eng', 'en', 'english'] : ['jpn', 'ja', 'jp', 'japanese'];
    let embedUrl = null;
    // exact language first, then anything with an embed url as a fallback
    for (const want of wanted) {
      const hit = list.find((e) => String(e.code || e.lang || '').toLowerCase() === want && e.embed_url);
      if (hit) { embedUrl = hit.embed_url; break; }
    }
    if (!embedUrl) {
      const withEmbed = list.find((e) => e && e.embed_url);
      if (withEmbed) embedUrl = withEmbed.embed_url;
    }
    if (!embedUrl) {
      const key = wantDub ? 'eng' : 'jpn';
      const re = new RegExp(`"${key}"[^}]*"embed_url":"([^"]+)"`);
      const m = re.exec(text);
      embedUrl = m ? m[1].replace(/\\\//g, '/') : null;
    }
    if (!embedUrl) {
      const other = list.length
        ? `this episode is only available in ${list.map((e) => e.code || e.lang).filter(Boolean).join(', ')}`
        : `no ${wantDub ? 'dub' : 'sub'} source for episode ${episodeId}`;
      throw new FetchError(
        wantDub
          ? `No English dub for this episode — ${other}`
          : `No Japanese (subtitled) source for this episode — ${other}`
      );
    }
    // embed urls are usually absolute on the same host, but can be relative
    if (!/^https?:/i.test(embedUrl)) embedUrl = new URL(embedUrl, base).toString();

    // fetch the embed page (absolute — it may live on a sibling host)
    let embedHtml;
    try {
      const embedPage = await httpRequest(embedUrl, { timeout: 9000, referer: `${base}/` });
      if (!embedPage.ok) {
        throw new FetchError(`embed HTTP ${embedPage.status}`, { status: embedPage.status });
      }
      embedHtml = await embedPage.text();
    } catch (err) {
      if (err instanceof FetchError) throw err;
      throw new FetchError(`embed unreachable: ${err.message}`, { cause: err });
    }
    let stream = extractFile(embedHtml);
    if (!stream) {
      // try the alternate pattern ani-cli historically used on some embeds
      const m = embedHtml.match(/sources\s*:\s*\[\s*\{\s*file\s*:\s*["']([^"']+)["']/);
      stream = m ? m[1] : null;
    }
    if (!stream) throw new FetchError('could not extract stream from embed page');
    return { url: stream, referer: embedUrl };
  }, 'anidb resolve');
}

/** Which audio tracks does this episode have? -> ['eng','jpn',...] (best effort) */
function languages(episodeId) {
  return firstHost(async (base) => {
    const res = await fetchFrom(base, `/api/frontend/episode/${encodeURIComponent(episodeId)}/languages`);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new FetchError('anidb languages: invalid JSON');
    }
    const list = Array.isArray(json) ? json : json.data || json.languages || [];
    return list.map((e) => String(e.code || e.lang || '').toLowerCase()).filter(Boolean);
  }, 'anidb languages');
}

/** Does this episode have an English dub? (used to label titles in the UI) */
async function dubAvailable(episodeId) {
  try {
    const codes = await languages(episodeId);
    return codes.includes('eng') || codes.includes('en');
  } catch {
    return false;
  }
}

function extractFile(html) {
  const single = html.match(/file\s*:\s*'([^']+)'/);
  if (single) return single[1];
  const dbl = html.match(/file\s*:\s*"([^"]+)"/);
  if (dbl) return dbl[1];
  return null;
}

/** Parse a master m3u8 into quality variants: [{ label, url }] sorted desc. */
function parseMasterPlaylist(playlist, baseUrl) {
  const lines = playlist.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    let height = 0;
    const resMatch = line.match(/RESOLUTION=\d+x(\d+)/);
    if (resMatch) height = parseInt(resMatch[1], 10);
    const bwMatch = line.match(/BANDWIDTH=(\d+)/);
    const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
    const next = lines[i + 1] ? lines[i + 1].trim() : '';
    if (!next || next.startsWith('#')) continue;
    const url = new URL(next, baseUrl).toString();
    variants.push({
      label: height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)}k` : 'auto',
      height,
      bandwidth,
      url,
    });
  }
  variants.sort((a, b) => (b.height || b.bandwidth || 0) - (a.height || a.bandwidth || 0));
  return variants;
}

/**
 * Health probe. anidb needs BOTH halves: a frontend host that can run a
 * `/browse?q=` search, and an API host that lists episodes. During maintenance
 * windows the frontend 503s while a sibling host still serves the API — that's
 * degraded, not usable, so the provider says so plainly and the source layer
 * skips it instead of burning timeouts on a search that cannot work.
 */
async function status() {
  const notes = [];
  let apiHost = null;
  let frontendHost = null;

  for (const base of HOSTS) {
    // --- API half
    try {
      const res = await httpRequest(`${base}/api/frontend/anime/1/episodes`, {
        timeout: 6000,
        referer: `${base}/`,
      });
      if (res.status === 503) notes.push(`${hostLabel(base)} API under maintenance (HTTP 503)`);
      else if (!res.ok) notes.push(`${hostLabel(base)} API HTTP ${res.status}`);
      else {
        const text = await res.text();
        if (/"episodes"/.test(text)) apiHost = hostLabel(base);
        else notes.push(`${hostLabel(base)} API returned no episode listing`);
      }
    } catch (err) {
      notes.push(`${hostLabel(base)} API: ${err.message}`);
    }

    // --- frontend half (search)
    try {
      const res = await httpRequest(`${base}/browse?q=naruto`, {
        timeout: 6000,
        referer: `${base}/`,
      });
      if (res.status === 503) notes.push(`${hostLabel(base)} is under maintenance (HTTP 503)`);
      else if (!res.ok) notes.push(`${hostLabel(base)} HTTP ${res.status}`);
      else {
        const html = await res.text();
        if (/\/anime\/[a-z0-9-]+-\d+/.test(html)) frontendHost = hostLabel(base);
        else notes.push(`${hostLabel(base)} search page is not serving results`);
      }
    } catch (err) {
      notes.push(`${hostLabel(base)}: ${err.message}`);
    }

    if (apiHost && frontendHost) return { ok: true, detail: `online (${frontendHost})` };
  }

  const appDown = /anidb\.app is under maintenance/.test(notes.join(' '));
  if (appDown && apiHost) {
    return {
      ok: false,
      detail: `anidb.app is under maintenance (HTTP 503) — search is offline (${apiHost} API still reachable)`,
    };
  }
  if (apiHost) {
    return { ok: false, detail: `no anidb frontend is serving search right now (${apiHost} API is up)` };
  }
  return { ok: false, detail: notes[0] || 'unreachable' };
}

module.exports = {
  name: 'anidb',
  label: 'anidb.app (ani-cli source)',
  BASE: PRIMARY,
  HOSTS,
  search,
  anime,
  episodes,
  languages,
  dubAvailable,
  resolve,
  parseMasterPlaylist,
  status,
};
