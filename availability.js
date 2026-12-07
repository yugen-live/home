'use strict';
// availability.js — remember titles that genuinely have no playable source.
//
// Metadata catalogues (AniList / MAL / Kitsu) are much larger than any stream
// index. A title can therefore have a perfect poster and synopsis and still
// have nowhere to play. Probing every card on Home would make the page slower
// than the problem it solves, so this is learned lazily: when a title page or a
// play request has walked every source and come back with a *permanent* "no
// source" answer, that title is remembered for a while and omitted from the
// catalogue lists it would otherwise dead-end from.
//
// Network failures are deliberately not remembered. A source having a bad
// minute must not make a working anime disappear for six hours.

const fs = require('fs');

const TTL = 6 * 60 * 60 * 1000;
const MAX = 600;

// The list is small and changes rarely. Keeping it beside data.json makes a
// removal survive a restart; the mounted volume that carries the shelf carries
// this too. It is deliberately not part of data.json (which every progress
// report rewrites) and is ignored by git/Docker.
let filePath = '';
let saveTimer = null;

// These are answers about the catalogue, not about the wire: the provider
// searched and found no matching series, or found one with no episodes.
const PERMANENT_FAILURE =
  /no close title match|no episodes|no playable (?:source|stream)|no source|no results|returned nothing|no cards|no title|not found|has no title/i;

const unavailable = new Map(); // id -> { ts, reason }

/** Point the cache at a writable file (server: beside data.json). */
function configure(file) {
  filePath = String(file || '');
  if (!filePath) return;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const now = Date.now();
    for (const [key, entry] of Object.entries(raw || {})) {
      const ts = Number(entry && entry.ts) || 0;
      if (now - ts < TTL) {
        unavailable.set(String(key), { ts, reason: String((entry && entry.reason) || '') });
      }
    }
  } catch {
    // No file yet (or a half-written one): the first mark creates it.
  }
}

function save() {
  if (!filePath) return;
  try {
    const now = Date.now();
    const out = {};
    for (const [key, entry] of unavailable) {
      if (now - entry.ts < TTL) out[key] = { ts: entry.ts, reason: entry.reason };
    }
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    // A read-only or missing volume must not turn a source check into an error.
  }
}

function scheduleSave() {
  if (!filePath) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 200);
  // Do not keep a short-lived test process alive just to flush this file.
  if (saveTimer.unref) saveTimer.unref();
}

/** Does this error describe a title that has no source, rather than a bad wire? */
function isPermanentError(err) {
  const text = typeof err === 'string' ? err : (err && err.message) || '';
  return PERMANENT_FAILURE.test(text);
}

/** Every id an item can be looked up by: its MAL id and its catalogue id. */
function keysFor(value) {
  const raw = value && typeof value === 'object'
    ? [value.malId, value.id]
    : [value];
  return [...new Set(
    raw
      .filter((v) => v != null && String(v).trim() !== '')
      .map((v) => String(v).trim())
  )];
}

/** Remember that a title has no source. Safe to call with an id or an item. */
function mark(value, reason = '') {
  const now = Date.now();
  for (const key of keysFor(value)) {
    unavailable.set(key, { ts: now, reason: String(reason || '').slice(0, 180) });
  }
  // A long-running shelf should not grow this forever. Oldest entries are the
  // least useful, and Map preserves insertion order.
  while (unavailable.size > MAX) {
    unavailable.delete(unavailable.keys().next().value);
  }
  scheduleSave();
}

/** A source worked for this title again — put it back in the catalogue. */
function clear(value) {
  let changed = false;
  for (const key of keysFor(value)) changed = unavailable.delete(key) || changed;
  if (changed) scheduleSave();
}

/** Is this title currently known to have no source? */
function isUnavailable(value) {
  const now = Date.now();
  for (const key of keysFor(value)) {
    const hit = unavailable.get(key);
    if (!hit) continue;
    if (now - hit.ts < TTL) return true;
    unavailable.delete(key);
  }
  return false;
}

/** Drop known-unplayable titles from a catalogue list, preserving order. */
function filter(items) {
  return (Array.isArray(items) ? items : []).filter((item) => !isUnavailable(item));
}

module.exports = { TTL, configure, isPermanentError, mark, clear, isUnavailable, filter };
