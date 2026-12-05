'use strict';
// hls.js — reading an HLS playlist: fetching its bytes AND deciding what they
// mean. It is the downloader's whole playlist vocabulary, one file, no disk and
// no store.
//
// offline.js captures ONE episode (write the segments, keep the job state,
// catalogue the folder); everything it has to know about a playlist it was
// handed lives here:
//
//   • fetch one playlist, and insist that it is one (fetchPlaylist)
//   • walk a stream URL down to the media playlist worth saving (resolveMedia):
//     pick the variant for the height ceiling, refuse a demuxed one, follow a
//     playlist of playlists
//   • which subtitle renditions the master declares, and in which group
//   • how to rewrite a media playlist's URIs into local filenames (planFiles)
//   • the small local master that re-declares the captured captions
//
// Both halves of the download path use it — the video pass and the subtitle
// pass — which is exactly why it is one module: a change to how a playlist is
// fetched, or how a caption group is read, must be one edit, not two.

const path = require('path');
const { httpRequest, FetchError } = require('./lib/fetchx');

// A playlist is text and a handful of URIs. This guards against a "playlist"
// that is really a video body, not a policy on quality.
const PLAYLIST_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Fetch one playlist and prove it is one.
 *
 * The `#EXTM3U` tag is the only thing every HLS playlist must carry, so it is
 * the test: a stream URL that returns a page of HTML, or a caption URL that
 * returns a JPEG, is not a playlist and the caller needs to hear that as an
 * error rather than as a plan with no segments.
 */
async function fetchPlaylist(url, { referer = '', timeout = 20000 } = {}) {
  const res = await httpRequest(url, {
    referer,
    timeout,
    maxBytes: PLAYLIST_MAX_BYTES,
    headers: { Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9' },
  });
  if (!res.ok) throw new FetchError(`Playlist refused (HTTP ${res.status})`, { status: res.status, url });
  const text = await res.text();
  if (!/^#EXTM3U/.test(String(text).trim())) {
    throw new FetchError('That source did not return a playlist.', { url });
  }
  return text;
}

/**
 * Walk from a stream URL down to the media playlist worth saving.
 *
 * The master is fetched first, then the variant under `height` (a ceiling, not
 * a preference — see chooseVariant). Two refusals and a fallback live here
 * because they are all "what does this playlist mean" decisions:
 *
 *   • a variant whose audio is demuxed saves as silent video, so it is refused
 *     with a reason rather than handed back looking fine;
 *   • a playlist-of-playlists that never described its variants with
 *     EXT-X-STREAM-INF is followed one level to its first child instead of
 *     failing.
 *
 * `master` comes back untouched because the caption renditions are declared
 * ONLY there — the media playlist never mentions them.
 */
async function resolveMedia({ url, referer = '', height = 0 }) {
  const master = await fetchPlaylist(url, { referer });
  let media = master;
  let mediaUrl = url;
  let chosenHeight = 0;
  let chosen = null; // the variant we keep, for its bandwidth and subtitle group
  const variants = variantsOf(master, url);
  if (variants.length) {
    chosen = chooseVariant(variants, height);
    // A demuxed variant (separate audio rendition) would save as silent video.
    if (chosen.audioGroup && new RegExp(`#EXT-X-MEDIA:TYPE=AUDIO[^\\n]*GROUP-ID="${chosen.audioGroup}"[^\\n]*URI=`, 'i').test(master)) {
      throw new FetchError('This stream keeps its audio in a separate track, which cannot be saved yet. Try another source.');
    }
    mediaUrl = chosen.url;
    chosenHeight = chosen.height;
    media = await fetchPlaylist(mediaUrl, { referer });
  }
  if (variantsOf(media, mediaUrl).length) {
    // A playlist of playlists with no EXT-X-STREAM-INF we understood: take the
    // first child rather than failing.
    const child = variantsOf(media, mediaUrl)[0];
    mediaUrl = child.url;
    media = await fetchPlaylist(mediaUrl, { referer });
  }
  return { master, media, mediaUrl, chosen, height: chosenHeight };
}

/**
 * The variant list from a master playlist, in the order the source listed it.
 *
 * `audioGroup` and `subsGroup` are recorded because they are the two pieces of
 * the master a rewritten local copy would otherwise lose: which audio rendition
 * a variant needs (a demuxed one cannot be saved yet), and which subtitle group
 * its captions live in.
 */
function variantsOf(playlist, base) {
  const out = [];
  const lines = String(playlist || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF/i.test(line)) continue;
    const next = (lines[i + 1] || '').trim();
    if (!next || next.startsWith('#')) continue;
    const height = Number((line.match(/RESOLUTION=\d+x(\d+)/i) || [])[1]) || 0;
    const bandwidth = Number((line.match(/BANDWIDTH=(\d+)/i) || [])[1]) || 0;
    const audioGroup = (line.match(/AUDIO="([^"]*)"/i) || [])[1] || '';
    const subsGroup = (line.match(/SUBTITLES="([^"]*)"/i) || [])[1] || '';
    out.push({ url: new URL(next, base).toString(), height, bandwidth, audioGroup, subsGroup });
  }
  return out;
}

/**
 * Pick the variant to keep.
 *
 * `height` is a ceiling, not a preference: asking for 720p on a source that only
 * has 360p downloads 360p rather than failing, which is what makes the setting
 * usable across a mixed catalogue.
 */
function chooseVariant(variants, height) {
  if (!variants.length) return null;
  const ceiling = Number(height) > 0 ? Number(height) : Infinity;
  const under = variants.filter((v) => v.height && v.height <= ceiling);
  // No resolution in the manifest? Fall back to the *lowest* bandwidth: on a
  // stick, size is the scarce resource.
  if (!under.length) {
    return [...variants].sort((a, b) => (a.bandwidth || Infinity) - (b.bandwidth || Infinity))[0];
  }
  return [...under].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
}

/**
 * The subtitle renditions a master playlist declares.
 *
 * An `#EXT-X-MEDIA:TYPE=SUBTITLES` line names its own URI — a WebVTT file, or a
 * playlist of them — and it appears ONLY in the master. The media playlist the
 * downloader fetches says nothing about it, so a saved episode used to play
 * perfectly and have no subtitles at all: the caption track was never copied,
 * and the player had nothing to switch on.
 *
 * `group` filters to the group the chosen variant actually points at, when the
 * master says so; without it, every subtitle rendition on the master is taken,
 * which is the safe reading of a master that declares no group.
 */
function subtitleRenditions(master, base, group = '') {
  const out = [];
  for (const line of String(master || '').split(/\r?\n/)) {
    if (!/^#EXT-X-MEDIA:/i.test(line)) continue;
    if (!/\bTYPE=SUBTITLES\b/i.test(line)) continue;
    const attr = (name) => (line.match(new RegExp(`${name}="([^"]*)"`, 'i')) || [])[1] || '';
    const uri = attr('URI');
    if (!uri) continue;
    const groupId = attr('GROUP-ID');
    if (group && groupId && groupId !== group) continue;
    out.push({
      url: new URL(uri, base).toString(),
      groupId: groupId || group || 'subs',
      name: attr('NAME') || attr('LANGUAGE') || 'Subtitles',
      lang: attr('LANGUAGE') || '',
      isDefault: /DEFAULT=YES/i.test(line),
      forced: /FORCED=YES/i.test(line),
    });
  }
  return out;
}

/**
 * A small master playlist for the local copy.
 *
 * Not a rewrite of the original: the original lists every mirror and every
 * variant by remote URL, and rewriting all of them would mean owning a copy of
 * the source's shape. This says only what the local folder actually is — one
 * video playlist, plus the caption renditions that were captured beside it.
 */
function buildLocalMaster({ media, bandwidth, subs }) {
  const group = subs[0].groupId || 'subs';
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  for (const s of subs) {
    const attrs = [
      'TYPE=SUBTITLES',
      `GROUP-ID="${group}"`,
      `NAME="${s.name}"`,
      s.lang ? `LANGUAGE="${s.lang}"` : '',
      s.isDefault ? 'DEFAULT=YES' : 'DEFAULT=NO',
      'AUTOSELECT=YES',
      s.forced ? 'FORCED=YES' : '',
      `URI="${s.uri}"`,
    ].filter(Boolean);
    lines.push(`#EXT-X-MEDIA:${attrs.join(',')}`);
  }
  lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${Math.max(1, Number(bandwidth) || 1000000)},SUBTITLES="${group}"`);
  lines.push(media);
  return `${lines.join('\n')}\n`;
}

/** The extension to save a URI as, defaulting to .ts for a name-less segment. */
function extOf(url) {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (/^\.(ts|m4s|mp4|m4v|aac|vtt|webvtt|key|bin|mov)$/.test(ext)) return ext;
  } catch { /* not a URL — fall through */ }
  return '.ts';
}

/**
 * Rewrite one media playlist into local filenames and list what to download.
 *
 * Every URI keeps the access key as `?k=`, because the player that fetches
 * these files is a vanilla HLS stack — iOS's native one has no way to attach a
 * header, and that is exactly the device this is for. `prefix` puts the files
 * in a subfolder (a subtitle playlist lives beside the video, not on top of
 * it), and is applied to the rewritten URIs too so they resolve against the
 * episode root, where the playlist is written.
 */
function planFiles(playlist, base, token, prefix = '') {
  const key = `?k=${encodeURIComponent(token)}`;
  const seen = new Map(); // absolute URL -> filename
  const counts = { key: 0, init: 0, other: 0 };
  const downloads = [];
  const out = [];
  let segIndex = 0;
  for (const raw of String(playlist || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      out.push(raw);
      continue;
    }
    if (line.startsWith('#')) {
      const uri = line.match(/URI="([^"]*)"/);
      if (!uri) {
        out.push(raw);
        continue;
      }
      const isKey = /^#EXT-X-KEY/i.test(line);
      const isMap = /^#EXT-X-MAP/i.test(line);
      const abs = new URL(uri[1], base).toString();
      let file = seen.get(abs);
      if (!file) {
        const kind = isKey ? 'key' : isMap ? 'init' : 'other';
        // Per-kind numbering, so the common single-key case reads as `key.bin`
        // and `init.mp4` rather than depending on which one was seen first.
        const n = counts[kind]++;
        file = `${kind === 'other' ? 'part' : kind}${n ? n : ''}${isKey ? '.bin' : isMap ? '.mp4' : extOf(abs)}`;
        seen.set(abs, file);
        downloads.push({ url: abs, file: prefix + file, kind });
      }
      out.push(line.replace(/URI="[^"]*"/, `URI="${prefix}${file}${key}"`));
      continue;
    }
    const abs = new URL(line, base).toString();
    const file = `seg${String(++segIndex).padStart(5, '0')}${extOf(abs)}`;
    downloads.push({ url: abs, file: prefix + file, kind: 'segment' });
    out.push(`${prefix}${file}${key}`);
  }
  return { playlist: out.join('\n'), downloads };
}

module.exports = {
  PLAYLIST_MAX_BYTES,
  fetchPlaylist,
  resolveMedia,
  variantsOf,
  chooseVariant,
  subtitleRenditions,
  buildLocalMaster,
  extOf,
  planFiles,
};
