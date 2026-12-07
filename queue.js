'use strict';
// queue.js — a binge you can leave running: "download the next eight episodes".
//
// offline.js captures ONE episode. This is the waiting list in front of it, and
// the reason to have one is that a stick's downloads happen unattended: you load
// a season, plug the stick in, and come back later. So three things matter more
// than throughput.
//
//   1. IT SURVIVES THE STICK. The list is kept in the shelf (store.listQueue),
//      not in memory, because a USB stick is unplugged mid-night and picked up
//      the next evening. A queue that forgot itself on every restart would be
//      worse than no queue at all. The half-downloaded episode is safe too:
//      offline.start() clears a partial folder before writing again.
//
//   2. IT IS HONEST. Every item reports the same progress offline.js does, the
//      worker runs ONE download at a time (segments already go four-wide), and
//      a failure is recorded against the item that failed rather than vanishing.
//      A source that fails repeatedly stops the queue instead of hammering it
//      all night — the failure is the answer, and the UI says so.
//
//   3. IT IS CANCELLABLE. Removing an item that is downloading stops the writer
//      and reclaims the files (offline.remove does both); removing a waiting one
//      is instant. Nothing depends on the process still being alive.
//
// It also yields while somebody is watching something online: the download and
// the stream share one network, and a stalled episode is a worse outcome than a
// slower download.

const store = require('./store');
const offline = require('./offline');

/** How often the worker looks at the running job. */
const POLL_MS = 1500;
/** How often it looks at an empty queue. */
const IDLE_MS = 15000;
/** Wait after a failure before trying the next item. */
const BACKOFF_MS = 5000;
/** Attempts per item before it is given up on. offline.js verifies files too. */
const MAX_TRIES = 2;
/** Consecutive dead items that mean "the source is down", not "that episode". */
const MAX_CONSECUTIVE_FAILURES = 3;
/** How long a playback holds new downloads off. */
const HOLD_MS = 90 * 1000;

const now = () => Date.now();

const state = {
  configured: false,
  resolve: null,
  timer: null,
  ticking: false,
  current: null, // { malId, ep, startedAt }
  paused: false,
  // Why it is paused: 'user' (the viewer asked) or 'failure' (the worker gave
  // up on a source). The distinction matters when new work arrives — see add().
  pausedBy: '',
  pausedReason: '',
  failures: 0,
  lastError: null,
  lastDone: null, // { malId, ep, ts }
  heldUntil: 0,
  nextAttemptAt: 0,
  backoffMs: BACKOFF_MS,
};

function schedule(ms) {
  if (state.timer) clearTimeout(state.timer);
  // unref: a housekeeping timer must never be the reason this process refuses to
  // exit. Same reasoning as party.js's room sweeper.
  state.timer = setTimeout(() => { state.timer = null; tick(); }, Math.max(50, ms));
  if (state.timer.unref) state.timer.unref();
}

/** Run a tick soon (without waiting for the current schedule). */
function kick() {
  schedule(10);
}

// ------------------------------------------------------------------ the list

/** One queued item, shaped the way the API and the UI both want it. */
function normalizeItem(raw) {
  if (!raw || raw.malId == null) return null;
  const ep = Number(raw.ep);
  if (!Number.isFinite(ep) || ep <= 0) return null;
  const height = Number(raw.height);
  return {
    malId: String(raw.malId),
    ep,
    lang: raw.lang === 'dub' ? 'dub' : 'sub',
    height: Number.isFinite(height) && height > 0 ? Math.round(height) : 0,
    title: String(raw.title || '').slice(0, 200),
    episodeTitle: String(raw.episodeTitle || '').slice(0, 200),
    poster: String(raw.poster || ''),
    tries: Math.max(0, Math.round(Number(raw.tries) || 0)),
    ts: Number(raw.ts) || now(),
  };
}

const sameEpisode = (a, malId, ep) => String(a.malId) === String(malId) && Number(a.ep) === Number(ep);

/** Is this episode already on the disk? Verified, not assumed. */
function alreadySaved(malId, ep) {
  const existing = store.getOffline(malId, ep);
  return Boolean(existing && offline.hasFiles(existing));
}

/** The persisted list, as a copy — the worker never mutates the stored array. */
function readList() {
  return store.listQueue().slice();
}

/** The one place the list is written: every mutation goes through here. */
function writeList(items) {
  store.saveQueue(items);
  return items;
}

/** Drop one episode from the list, whatever mutation started it. */
function dropFromList(malId, ep) {
  return writeList(readList().filter((q) => !sameEpisode(q, malId, ep)));
}

/**
 * Add episodes to the back of the queue.
 *
 * Anything already saved or already queued is dropped here rather than shown as
 * "waiting" and then skipped — a queue that lists work it will not do is a queue
 * nobody can trust. Returns the number actually accepted.
 */
function add(raw, { lang = 'sub', height = 0 } = {}) {
  const incoming = (Array.isArray(raw) ? raw : [raw]).map((r) => normalizeItem({ lang, height, ...r })).filter(Boolean);
  if (!incoming.length) return 0;
  const items = readList();
  let added = 0;
  for (const it of incoming) {
    if (alreadySaved(it.malId, it.ep)) continue;
    if (state.current && sameEpisode({ malId: state.current.malId, ep: state.current.ep }, it.malId, it.ep)) continue;
    if (items.some((q) => sameEpisode(q, it.malId, it.ep))) continue;
    items.push(it);
    added += 1;
  }
  writeList(items);
  if (added) {
    state.failures = 0;
    state.nextAttemptAt = 0;
    // An episode that failed earlier is not a reason to keep *new* work waiting:
    // adding is an explicit "go", and it clears a stop the worker imposed on
    // itself. A pause the viewer asked for is different and must survive —
    // otherwise the one control that says "not right now" would quietly lose.
    if (state.pausedBy === 'failure') {
      state.paused = false;
      state.pausedReason = '';
      state.pausedBy = '';
    }
  }
  kick();
  return added;
}

/** Take the first item that is not already on the disk. Drops the ones that are. */
function nextItem() {
  const items = readList();
  if (!items.length) return null;
  const skip = [];
  for (const it of items) {
    if (alreadySaved(it.malId, it.ep)) {
      skip.push(it);
      continue;
    }
    if (skip.length) writeList(items.filter((q) => !skip.includes(q)));
    return it;
  }
  // Everything waiting was already downloaded by hand in the meantime.
  if (skip.length) writeList([]);
  return null;
}

// ------------------------------------------------------------------- the loop

async function startItem(item) {
  if (alreadySaved(item.malId, item.ep)) {
    dropFromList(item.malId, item.ep);
    return schedule(200);
  }
  const height = item.height || Number(store.getSettings().downloadQuality) || 720;
  state.current = { malId: item.malId, ep: item.ep, startedAt: now() };
  try {
    offline.start({
      malId: item.malId,
      ep: item.ep,
      lang: item.lang,
      height,
      title: item.title,
      episodeTitle: item.episodeTitle,
      poster: item.poster,
      // Resolution happens inside the job, so this call returns at once and the
      // worker can report progress while it waits — exactly like the button.
      resolve: () => state.resolve(item.malId, item.ep, item.lang, height),
    });
  } catch (err) {
    state.lastError = err && err.message ? err.message : String(err);
    state.failures += 1;
    state.current = null;
    fail(item, state.lastError);
    return schedule(state.backoffMs);
  }
  schedule(POLL_MS);
}

/** Record a failed item: retry a couple of times, then give up on it. */
function fail(item, message) {
  const items = readList();
  const at = items.findIndex((q) => sameEpisode(q, item.malId, item.ep));
  if (at === -1) return; // cancelled while it was failing
  const tries = (items[at].tries || 0) + 1;
  if (tries < MAX_TRIES) {
    // Give it another go, remembering that it is on its second attempt so the
    // retry count survives the process, not just the night.
    items[at] = { ...items[at], tries };
    writeList(items);
  } else {
    // Out of retries: the item itself is gone, but the episode was never the
    // problem — the COUNT of failures is what says "the source is down".
    writeList(items.filter((_, i) => i !== at));
  }
  if (state.failures >= MAX_CONSECUTIVE_FAILURES) pauseForFailures(message);
}

/**
 * Stop the queue because the source — not the episode — is failing.
 *
 * The one place a failure becomes a stop, so "why is it paused" has a single
 * answer and the UI's reason always names the failure that caused it.
 */
function pauseForFailures(message) {
  state.paused = true;
  state.pausedBy = 'failure';
  state.pausedReason = `${MAX_CONSECUTIVE_FAILURES} downloads failed in a row — ${message}`;
}

function finishCurrent(job) {
  const cur = state.current;
  state.current = null;
  if (!cur) return;
  const item = { malId: cur.malId, ep: cur.ep };
  if (job && job.state === 'done') {
    dropFromList(item.malId, item.ep);
    state.failures = 0;
    state.lastError = null;
    state.lastDone = { malId: item.malId, ep: item.ep, ts: now() };
    return schedule(200);
  }
  if (job && job.state === 'cancelled') {
    // The viewer took it back. offline.remove already dropped the files and the
    // index entry, and remove() has already dropped it from the list.
    return schedule(200);
  }
  const message = (job && job.error) || state.lastError || 'the download did not finish';
  state.lastError = message;
  state.failures += 1;
  fail(item, message);
  return schedule(state.backoffMs);
}

async function tick() {
  if (state.ticking) return;
  state.ticking = true;
  try {
    if (!state.configured || !state.resolve) return schedule(IDLE_MS);
    if (state.paused) return schedule(IDLE_MS);
    // A download and a stream share the network. While somebody is watching
    // something online, wait: a stalled episode is worse than a slower queue.
    if (now() < state.heldUntil) return schedule(2000);
    if (state.current) {
      const job = offline.progressFor(state.current.malId, state.current.ep);
      if (job && job.state === 'running') return schedule(POLL_MS);
      // `null` means the job is gone (a restart, or it was removed): treat the
      // item as not started and let the loop pick it up again.
      if (!job) {
        state.current = null;
        return schedule(200);
      }
      return finishCurrent(job);
    }
    if (now() < state.nextAttemptAt) return schedule(Math.min(5000, state.nextAttemptAt - now()));
    const item = nextItem();
    if (!item) return schedule(IDLE_MS);
    return startItem(item);
  } finally {
    state.ticking = false;
  }
}

// -------------------------------------------------------------------- control

/**
 * Hand the worker the thing that actually resolves a stream.
 *
 * `backoffMs` exists for tests: the five-second wait after a failure is right
 * for a Wi-Fi night and hopeless for a suite that has to watch a queue give up
 * three times in a row. Production callers pass only `resolve`.
 */
function configure({ resolve, backoffMs } = {}) {
  state.resolve = resolve;
  state.backoffMs = Number(backoffMs) > 0 ? Number(backoffMs) : BACKOFF_MS;
  state.configured = true;
  kick();
}

/** Wait this long before starting anything new (called when a stream is played). */
function hold(ms = HOLD_MS) {
  state.heldUntil = Math.max(state.heldUntil, now() + ms);
}

function setPaused(paused, reason = '') {
  state.paused = Boolean(paused);
  state.pausedBy = paused ? 'user' : '';
  state.pausedReason = paused ? String(reason || 'paused') : '';
  if (!paused) {
    state.failures = 0;
    state.lastError = null;
    state.nextAttemptAt = 0;
  }
  kick();
  return status();
}

/** Take one episode out of the queue, cancelling it if it is the one running. */
async function remove(malId, ep) {
  dropFromList(malId, ep);
  if (state.current && sameEpisode({ malId: state.current.malId, ep: state.current.ep }, malId, ep)) {
    // offline.remove stops the writer, deletes the partial folder and drops the
    // index entry; the worker sees `cancelled` and does not count it a failure.
    await offline.remove(malId, ep).catch(() => {});
  }
  return status();
}

/**
 * Empty the queue; anything running is stopped and its files reclaimed.
 *
 * Clearing is an explicit reset, so it also lifts a pause: leaving a queue
 * empty but still "stopped" would make the next visit look broken.
 */
async function clear() {
  const running = state.current;
  writeList([]);
  if (running) await offline.remove(running.malId, running.ep).catch(() => {});
  state.paused = false;
  state.pausedBy = '';
  state.pausedReason = '';
  state.failures = 0;
  state.lastError = null;
  state.nextAttemptAt = 0;
  return status();
}

/**
 * Everything the UI needs, and nothing it has to guess.
 *
 * Safe to call at any time, including before configure() and with an empty
 * queue: it always answers with a complete shape, so a caller never has to
 * special-case "nothing is happening".
 */
function status() {
  const items = readList();
  let current = null;
  if (state.current) {
    const job = offline.progressFor(state.current.malId, state.current.ep);
    current = job
      ? { ...job, startedAt: state.current.startedAt }
      : {
          malId: state.current.malId,
          ep: state.current.ep,
          state: 'starting',
          done: 0,
          total: 0,
          bytes: 0,
          startedAt: state.current.startedAt,
        };
  }
  return {
    items,
    pending: items.length,
    current,
    // The queue is *draining* when it has work and nothing has stopped it.
    draining: Boolean(items.length) && !state.paused && now() >= state.heldUntil,
    paused: state.paused,
    pausedBy: state.pausedBy,
    pausedReason: state.pausedReason,
    holding: now() < state.heldUntil,
    failures: state.failures,
    lastError: state.lastError,
    lastDone: state.lastDone,
    saved: offline.savedEpisodes().length,
    maxTries: MAX_TRIES,
    maxConsecutiveFailures: MAX_CONSECUTIVE_FAILURES,
  };
}

/** Test seam: forget all runtime state and stop the timer. */
function _reset() {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.ticking = false;
  state.configured = false;
  state.resolve = null;
  state.current = null;
  state.paused = false;
  state.pausedBy = '';
  state.pausedReason = '';
  state.failures = 0;
  state.lastError = null;
  state.lastDone = null;
  state.heldUntil = 0;
  state.nextAttemptAt = 0;
  state.backoffMs = BACKOFF_MS;
}

module.exports = {
  POLL_MS,
  IDLE_MS,
  BACKOFF_MS,
  MAX_TRIES,
  MAX_CONSECUTIVE_FAILURES,
  HOLD_MS,
  configure,
  add,
  remove,
  clear,
  setPaused,
  hold,
  status,
  tick,
  kick,
  _reset,
};
