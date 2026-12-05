'use strict';
// offline.js — capture one episode to disk so it plays with no network at all.
//
// The whole premise of this project is a stick you carry around, and until now
// every episode still needed the internet: the player asked this server, this
// server asked a stream host. This module removes that hop. It takes an episode
// that the provider stack has already resolved, downloads the playlist's
// segments into a folder beside data.json, rewrites the playlist so every URI
// points at the file sitting next to it, and hands the player that local
// playlist.
//
// Nothing is transcoded. The segments are byte-for-byte what the browser was
// already streaming (same quality, same audio track, same subtitles), so there
// is no ffmpeg, no re-encode, no waiting on a CPU — and the same player code
// path that plays a remote HLS stream plays this one.
//
// What can be captured is exactly what a player can play directly: an .m3u8
// playlist or a progressive file. A source that only offers an embedded
// third-party player has no stream to copy, and says so instead of pretending.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const store = require('./store');
const hls = require('./hls');
const { FetchError } = require('./lib/fetchx');
const proxy = require('./proxy');

// Overridable so tests (and a second install on one machine) never write into
// the real library: YUGEN_OFFLINE_DIR=/some/path
const ROOT = process.env.YUGEN_OFFLINE_DIR
  ? path.resolve(process.env.YUGEN_OFFLINE_DIR)
  : path.join(__dirname, 'offline');

// One episode at 720p is a few hundred megabytes. This is a guard against a
// playlist that lies about its own length, not a policy on library size.
const MAX_BYTES = 6 * 1024 * 1024 * 1024;
const CONCURRENCY = 4;
const SEGMENT_TIMEOUT = 60000;

/** Live downloads, keyed `<malId>:<ep>`. Progress is in memory: a restart
 *  either finished the job or left a partial folder that start() cleans up. */
const jobs = new Map();

// A finished job is worth keeping for a few minutes — the player's poll reads
// "done" from it to say the episode is on the device — but not forever.
const JOB_RETENTION_MS = 5 * 60 * 1000;
function retainJob(key) {
  setTimeout(() => {
    const j = jobs.get(key);
    if (j && j.state !== 'running') jobs.delete(key);
  }, JOB_RETENTION_MS).unref?.();
}

/**
 * Remove a directory, tolerating Windows' refusal to delete a file that still
 * has an open handle. `force` handles "already gone"; the retries handle the
 * moment right after a cancelled download stopped writing.
 */
async function rmDir(dir) {
  for (let i = 0; i < 6; i++) {
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      // Drop the title's now-empty folder too, so a deleted library leaves
      // nothing behind at all.
      try { await fsp.rmdir(path.dirname(dir)); } catch { /* not empty, or gone */ }
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
  return false;
}

/**
 * Is this index entry still backed by files?
 *
 * The index is what playback reads, and the two can drift apart — a folder
 * removed by hand, or a delete that raced a finishing download. An episode
 * whose playlist is gone is not "saved on this device", and saying so is
 * better than listing it and then failing to play it.
 */
function hasFiles(entry) {
  if (!entry) return false;
  try {
    return fs.statSync(path.join(dirFor(entry.malId, entry.ep), entry.stream || 'index.m3u8')).isFile();
  } catch {
    return false;
  }
}

/** Episode numbers saved on this device for one title (files verified). */
function savedEpisodesFor(malId) {
  return savedEpisodes()
    .filter((o) => String(o.malId) === String(malId))
    .map((o) => Number(o.ep))
    .sort((a, b) => a - b);
}

/** The saved library, with entries whose files are gone filtered out. */
function savedEpisodes() {
  const all = store.listOffline();
  const live = all.filter(hasFiles);
  // One index repair per call at most: anything that drifted is forgotten so it
  // cannot keep showing up on Home.
  for (const stale of all) {
    if (!live.includes(stale)) store.removeOffline(stale.malId, stale.ep);
  }
  return live;
}

const keyOf = (malId, ep) => `${String(malId)}:${Number(ep) || 0}`;
const dirFor = (malId, ep) => path.join(ROOT, String(malId), String(Number(ep) || 0));

function jobState(job) {
  if (!job) return null;
  return {
    malId: job.malId,
    ep: job.ep,
    title: job.title,
    episodeTitle: job.episodeTitle,
    state: job.state, // 'running' | 'done' | 'error' | 'cancelled'
    done: job.done,
    total: job.total,
    bytes: job.bytes,
    error: job.error || null,
    startedAt: job.startedAt,
    height: job.height || null,
  };
}

function listJobs() {
  return [...jobs.values()].map(jobState);
}

function progressFor(malId, ep) {
  return jobState(jobs.get(keyOf(malId, ep)));
}

// --------------------------------------------------------------- helpers

/**
 * Copy one episode's caption renditions next to its video.
 *
 * A caption is a bonus, never a requirement: a rendition that will not resolve
 * is skipped, and the episode still saves. Every file keeps its own subfolder so
 * `sub0/seg00007.vtt` can never collide with the video's own segment names.
 *
 * The playlist is written at the episode root (`sub0.m3u8`) while its segments
 * live in `sub0/`, because HLS resolves a playlist's URIs against the playlist's
 * own location — writing it inside the folder would make every URI wrong by one
 * level.
 */
async function captureSubtitles({ master, base, dir, job, token, referer, group = '' }) {
  const renditions = hls.subtitleRenditions(master, base, group);
  const out = [];
  let index = 0;
  for (const r of renditions) {
    if (job.state !== 'running') throw new FetchError('Download cancelled');
    const folder = `sub${index}`;
    try {
      // A plain WebVTT file: one download, no playlist to rewrite.
      if (/\.(vtt|webvtt)$/i.test(new URL(r.url).pathname)) {
        await fsp.mkdir(path.join(dir, folder), { recursive: true });
        job.total += 1;
        await downloadOne(job, { url: r.url, file: `${folder}/subs.vtt` }, { dir, referer });
        job.done += 1;
        out.push({ ...r, uri: `${folder}/subs.vtt` });
        index += 1;
        continue;
      }
      const playlist = await hls.fetchPlaylist(r.url, { referer });
      const plan = hls.planFiles(playlist, r.url, token, `${folder}/`);
      if (!plan.downloads.length) throw new FetchError('subtitle playlist had no segments');
      await fsp.mkdir(path.join(dir, folder), { recursive: true });
      job.total += plan.downloads.length;
      let bytes = 0;
      await pool(plan.downloads, CONCURRENCY, async (item) => {
        if (job.state !== 'running') throw new FetchError('Download cancelled');
        bytes += await downloadOne(job, item, { dir, referer });
        job.done += 1;
        if (bytes > MAX_BYTES) throw new FetchError('This episode is larger than the download limit.');
      });
      await fsp.writeFile(path.join(dir, `${folder}.m3u8`), plan.playlist, 'utf8');
      out.push({ ...r, uri: `${folder}.m3u8` });
      index += 1;
    } catch (err) {
      // Cancellation is not a rendition problem: it must stop the whole job.
      if (job.state !== 'running') throw err;
    }
  }
  return out;
}

/** A tiny bounded-concurrency runner: 4 segments at a time, in order. */
async function pool(items, limit, worker) {
  const queue = items.slice();
  const runners = Array.from({ length: Math.max(1, Math.min(limit, queue.length)) }, async () => {
    for (;;) {
      const item = queue.shift();
      if (item === undefined) return;
      await worker(item);
    }
  });
  await Promise.all(runners);
}

// --------------------------------------------------------------- capture

/**
 * Download one resolved stream into its own folder.
 *
 * `resolved` is what providers.play returns — the same object the /api/play
 * route builds a payload from, so a download resolves the episode exactly the
 * way watching it does, including the sub/dub choice and the source order.
 */
async function run(job, resolved, token) {
  const stream = resolved.stream || {};
  const malId = job.malId;
  const ep = job.ep;
  // Title/name for the library row comes out of the resolution itself, so the
  // request that started the job never had to resolve anything to answer.
  const info = resolved.info || {};
  if (!job.title) {
    job.title = (resolved.titles && resolved.titles.primary)
      || info.titleEnglish || info.title || '';
  }
  if (!job.poster) job.poster = info.poster || '';
  if (!job.episodeTitle) job.episodeTitle = (info.episodeTitles || {})[String(ep)] || '';
  if (!job.provider && resolved.providerName) {
    job.provider = resolved.providerName;
    job.providerLabel = resolved.providerLabel || resolved.providerName;
  }
  const dir = dirFor(malId, ep);
  const referer = stream.referer || (() => {
    try { return new URL(stream.url).origin + '/'; } catch { return ''; }
  })();

  if (stream.embed) {
    throw new FetchError(
      'This source plays through its own web player, so there is no stream to save. Switch the preferred source to an ani-cli source first.'
    );
  }
  if (!stream.url) throw new FetchError('The source did not return a stream for this episode.');

  await rmDir(dir);
  await fsp.mkdir(dir, { recursive: true });

  const isHls = /\.m3u8($|\?)/i.test(stream.url) || /mpegurl/i.test(stream.contentType || '');
  let entry;

  if (!isHls) {
    // A progressive file: one download, no playlist to rewrite.
    job.total = 1;
    const file = `episode${hls.extOf(stream.url)}`;
    await downloadOne(job, { url: stream.url, file, kind: 'file' }, { dir, referer });
    job.done = 1;
    entry = { stream: file, kind: 'file', segments: 1, height: 0 };
  } else {
    // hls.js owns both halves of reading a playlist — it fetches the bytes and
    // decides which variant they describe — so what comes back here is the
    // media playlist to save, already walked down from the master.
    const { master, media, mediaUrl, chosen, height } = await hls.resolveMedia({
      url: stream.url,
      referer,
      height: job.height,
    });

    const plan = hls.planFiles(media, mediaUrl, token);
    if (!plan.downloads.length) throw new FetchError('That playlist has no segments to save.');
    job.total = plan.downloads.length;
    let bytes = 0;
    await pool(plan.downloads, CONCURRENCY, async (item) => {
      // Deleting an episode that is still being saved must actually stop it:
      // without this the writer keeps pulling hundreds of megabytes into a
      // folder nobody wants any more.
      if (job.state !== 'running') throw new FetchError('Download cancelled');
      const size = await downloadOne(job, item, { dir, referer });
      bytes += size;
      job.done += 1;
      if (bytes > MAX_BYTES) throw new FetchError('This episode is larger than the download limit.');
    });
    if (job.state !== 'running') throw new FetchError('Download cancelled');
    await fsp.writeFile(path.join(dir, 'index.m3u8'), plan.playlist, 'utf8');

    // Captions live in the master, as their own renditions, and the media
    // playlist we just saved never mentions them — so this is the pass that
    // decides whether a downloaded episode has subtitles at all. Captured after
    // the video so a caption failure can never cost the episode itself.
    let subs = [];
    try {
      subs = await captureSubtitles({
        master,
        base: stream.url,
        dir,
        job,
        token,
        referer,
        group: (chosen && chosen.subsGroup) || '',
      });
    } catch (err) {
      // Only cancellation throws out of that helper; anything else is a
      // rendition problem and leaves the episode saved without captions.
      if (job.state !== 'running') throw err;
      subs = [];
    }
    let streamName = 'index.m3u8';
    if (subs.length) {
      await fsp.writeFile(
        path.join(dir, 'master.m3u8'),
        hls.buildLocalMaster({ media: 'index.m3u8', bandwidth: chosen && chosen.bandwidth, subs }),
        'utf8'
      );
      streamName = 'master.m3u8';
    }
    entry = {
      stream: streamName,
      kind: 'hls',
      segments: plan.downloads.filter((d) => d.kind === 'segment').length,
      keys: plan.downloads.filter((d) => d.kind === 'key').length,
      height,
      // Which caption tracks were captured, so the UI can say so and the player
      // knows there is something to switch on.
      subtitles: subs.map((s) => ({ name: s.name, lang: s.lang, uri: s.uri })),
    };
  }

  const stat = await dirSize(dir);
  const record = {
    malId: String(malId),
    ep: Number(ep),
    title: job.title || '',
    episodeTitle: job.episodeTitle || '',
    poster: job.poster || '',
    lang: job.lang || 'sub',
    provider: job.provider || '',
    providerLabel: job.providerLabel || '',
    bytes: stat,
    files: entry.segments + 1,
    ...entry,
    ts: Date.now(),
  };
  store.saveOffline(record);
  // Stash the title once so an offline play works with the network unplugged:
  // the episode list, the names, the poster and the season all come from here.
  if (resolved.offlineMeta) store.saveOfflineTitle(malId, resolved.offlineMeta);
  return record;
}

async function downloadOne(job, item, { dir, referer }) {
  // Through the proxy doorway — the same policy, headers and retry the player
  // uses, so what plays is what saves.
  const res = await proxy.proxyFetch(item.url, { referer, timeout: SEGMENT_TIMEOUT });
  if (!res.ok) throw new FetchError(`Segment refused (HTTP ${res.status})`, { status: res.status, url: item.url });
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new FetchError('Empty segment — the source dropped the connection.');
  await fsp.writeFile(path.join(dir, item.file), buf);
  job.bytes += buf.length;
  return buf.length;
}

async function dirSize(dir) {
  let total = 0;
  const walk = async (d) => {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else total += (await fsp.stat(p)).size;
    }
  };
  try { await walk(dir); } catch { /* a cancelled job may have removed it */ }
  return total;
}

/**
 * Start capturing one episode. Returns the job immediately; the caller polls
 * /api/offline for progress (or watches the player button).
 */
function start({ malId, ep, lang = 'sub', height = 720, token = '', title = '', episodeTitle = '', poster = '', provider = '', providerLabel = '', resolve }) {
  const key = keyOf(malId, ep);
  const running = jobs.get(key);
  if (running && running.state === 'running') return jobState(running);

  const job = {
    malId: String(malId),
    ep: Number(ep),
    lang,
    token: String(token || ''),
    height: Number(height) || 0,
    title,
    episodeTitle,
    poster,
    provider,
    providerLabel,
    state: 'running',
    done: 0,
    total: 0,
    bytes: 0,
    error: null,
    startedAt: Date.now(),
  };
  jobs.set(key, job);

  (async () => {
    try {
      const resolved = await resolve();
      const record = await run(job, resolved, job.token);
      job.state = 'done';
      job.record = record;
    } catch (err) {
      // A cancelled job is not a failure: the viewer asked for the folder to
      // go, so it must not come back as an error in the UI.
      const cancelled = job.state === 'cancelled';
      job.state = cancelled ? 'cancelled' : 'error';
      if (!cancelled) job.error = err && err.message ? err.message : String(err);
      await rmDir(dirFor(malId, ep));
    } finally {
      retainJob(key);
    }
  })();

  return jobState(job);
}

/**
 * Remove a downloaded episode: stop the writer, take the files, drop the index
 * entry. Returns what is left in the library.
 *
 * A failed delete is reported, not thrown: the index entry is what playback
 * reads, so removing it is what makes the episode "gone" — a folder that
 * Windows would not part with yet is reclaimed the next time this episode is
 * started (or by the next `remove`), and a 500 here would only make the UI
 * look broken while the file still plays.
 */
async function remove(malId, ep) {
  const key = keyOf(malId, ep);
  const job = jobs.get(key);
  if (job && job.state === 'running') {
    job.state = 'cancelled';
    // Let the writer notice and stop before the folder is taken away.
    await new Promise((r) => setTimeout(r, 500));
  }
  const gone = await rmDir(dirFor(malId, ep));
  if (job && job.state !== 'running') retainJob(key);
  store.removeOffline(malId, ep);
  return { items: store.listOffline(), filesRemoved: gone };
}

/** Absolute path of a downloaded file, or null when it is not one of ours. */
function fileFor(malId, ep, name) {
  const entry = store.getOffline(malId, ep);
  if (!entry || !hasFiles(entry)) return null;
  const dir = dirFor(malId, ep);
  const file = path.normalize(path.join(dir, String(name || '')));
  // No traversal out of the episode folder, ever.
  if (!file.startsWith(dir + path.sep)) return null;
  return file;
}

module.exports = {
  ROOT,
  MAX_BYTES,
  JOB_RETENTION_MS,
  start,
  run,
  remove,
  listJobs,
  progressFor,
  fileFor,
  dirFor,
  hasFiles,
  savedEpisodes,
  savedEpisodesFor,
  captureSubtitles,
};
