'use strict';
// privacy.js — what the browser is allowed to know about the plumbing.
//
// The footer used to read "ani-cli · online", a title page said which mirror
// had it, and a failed play listed the whole chain with hostnames attached. A
// viewer never needs any of that, and it publishes exactly which upstreams a
// deployment leans on. So the internal names stay internal: this module is the
// single place an upstream name is rewritten into neutral wording before it
// leaves the server.
//
// The rewrites are deliberately narrow. Only whole words and URLs match, so a
// real title that happens to contain one of these words is left alone, and a
// word like "gogo" inside "Gogol" is not touched.

/** Anything URL-shaped loses its identity: only "the upstream" is left. */
const URL_RE = /\bhttps?:\/\/[^\s<>"')]+/gi;

const RULES = [
  // Streaming backends.
  [/\b(?:ani[-\s]?cli|hi[-\s]?animes?2?|anidb|ani[-\s]?neko|gogoanime|gogo)\b/gi, 'the source'],
  // Player/CDN vendors that appear inside embed URLs.
  [
    /\b(?:megacloud|megaplay|vidstream|vidcloud|vidnest|zoro|kaido|rapidcloud|filemoon|streamtape|mp4upload|doodstream)\b/gi,
    'the player',
  ],
  // Catalogue/metadata backends.
  [/\b(?:jikan|kitsu|ani[-\s]?list|anizip|anime[-\s]?themes|myanimelist)\b/gi, 'the catalogue'],
  [/\bMAL\b/g, 'the catalogue'],
];

/**
 * Scrub one string: URLs, hostnames and upstream names out, neutral wording in.
 * Non-strings are returned untouched, so this is safe on a whole payload.
 */
function scrub(value) {
  if (typeof value !== 'string' || !value) return value;
  let text = value.replace(URL_RE, 'the upstream');
  for (const [pattern, replacement] of RULES) text = text.replace(pattern, replacement);
  return text
    // "the source.or.at" — a hostname whose vendor word we just replaced.
    .replace(/\b(the source|the player|the catalogue|the upstream)(?:\.[a-z]{2,4}){1,3}\b/gi, '$1')
    // A name that already carried a noun: "ani-cli source" and "HiAnime mirror"
    // both became "the source source" / "the source mirror" above.
    .replace(
      /\b(the source|the player|the catalogue)\s+(?:source|player|catalogue|mirror|build|backend|site|api)\b/gi,
      '$1'
    )
    // "no the source frontend" is not English; the noun is doing the work.
    .replace(/\bno (the source|the player|the catalogue)\b/gi, 'no source')
    // A bare parenthetical is noise once the name is gone: "online (the source)".
    .replace(/\s*\(\s*(?:the source|the player|the catalogue)\s*\)/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

/** Scrub every line of a list (the per-source attempt log). */
function scrubList(list) {
  return Array.isArray(list) ? list.map((line) => scrub(line)) : list;
}

/**
 * The labels the footer is allowed to show.
 *
 * Stream backends are numbered in try-order ("Stream 1" is the one that
 * answers first), and metadata services collapse into "Catalogue", because
 * which index answered for a poster is not the viewer's business either.
 */
function neutralSources(meta) {
  let stream = 0;
  return (meta || []).map((entry) => ({
    name: entry.name,
    label: entry.source ? `Stream ${++stream}` : 'Catalogue',
    source: Boolean(entry.source),
  }));
}

/** The same neutralisation for a status board: one scrubbed detail per backend. */
function neutralStatuses(statuses) {
  const out = {};
  for (const [name, state] of Object.entries(statuses || {})) {
    out[name] = { ...state, detail: scrub(state.detail) };
  }
  return out;
}

module.exports = { scrub, scrubList, neutralSources, neutralStatuses };
