'use strict';
// sources.js — local endpoint/mirror overrides for the stream providers.
//
// ani-cli upstream moves hosts and mirrors from time to time. Instead of
// editing code, pin the new values here (providers/sources.json, next to this
// file) and every provider picks them up on the next server start. Missing
// file or missing keys fall back to the baked-in defaults.

const fs = require('fs');
const path = require('path');

const OVERRIDES_PATH = path.join(__dirname, 'sources.json');

let cached = null;

function sourceOverrides() {
  if (cached) return cached;
  try {
    const raw = JSON.parse(fs.readFileSync(OVERRIDES_PATH, 'utf8'));
    cached = raw && typeof raw === 'object' ? raw : {};
  } catch {
    cached = {};
  }
  return cached;
}

/** Pick the override for `key` or the built-in default. */
function sourceFor(key, fallback) {
  const v = sourceOverrides()[key];
  return v == null || v === '' ? fallback : v;
}

/** Array override merged in front of the defaults (deduped, strings only). */
function mirrorList(key, fallbacks) {
  const v = sourceOverrides()[key];
  const extra = Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [];
  return [...new Set([...extra, ...fallbacks])];
}

module.exports = { sourceFor, mirrorList, sourceOverrides };
