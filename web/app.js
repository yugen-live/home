'use strict';
/* Yūgen client — hash-routed SPA. Every byte comes from the local server. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// The account session is the only gate now: it says whose shelf this browser
// is looking at. Yūgen is a plain website, so there is no device key to carry
// and no pairing step — signing in is the whole door.
const SESSION_KEY = 'yugen.session';
const GUEST_KEY = 'yugen.guestSession';
// A search typed on the welcome page has to outlive the guest door's reload,
// because entering as a guest repaints the whole tab. It waits here for boot().
const PENDING_SEARCH_KEY = 'yugen.pendingSearch';
// The name last typed into the sign-in page, remembered per browser so the
// returning person types only the password. No secret is kept here, and the
// password is never stored anywhere in the client.
const LAST_USER_KEY = 'yugen.lastUser';
function rememberUser(name) {
  try { localStorage.setItem(LAST_USER_KEY, String(name || '').trim()); } catch { /* private mode */ }
}
function lastUsername() {
  try { return localStorage.getItem(LAST_USER_KEY) || ''; } catch { return ''; }
}
let SESSION = '';
try { SESSION = localStorage.getItem(SESSION_KEY) || ''; } catch { SESSION = ''; }

function setSession(token) {
  SESSION = String(token || '');
  try { localStorage.setItem(SESSION_KEY, SESSION); } catch { /* private mode */ }
  // Signing in for real ends this tab's guesthood: a stale guest token must
  // never win the boot race against a real session.
  try { sessionStorage.removeItem(GUEST_KEY); } catch { /* private mode */ }
}
/**
 * A guest session lives in sessionStorage — the browser's own "until this tab
 * closes" memory. A reload of the same tab keeps it (otherwise the one reload
 * that enters the app would immediately evict you), closing the tab forgets
 * it, and the server holds up its end by keeping the account itself
 * memory-only: it dies with the app process and never touches the disk.
 */
function setGuestSession(token) {
  SESSION = String(token || '');
  try { sessionStorage.setItem(GUEST_KEY, SESSION); } catch { /* private mode */ }
}
/** A guest tab that boots picks its guest token back up; nothing else does. */
function guestSessionFromTab() {
  try { return sessionStorage.getItem(GUEST_KEY) || ''; } catch { return ''; }
}
function clearSession() {
  SESSION = '';
  try { localStorage.removeItem(SESSION_KEY); } catch { /* private mode */ }
  try { sessionStorage.removeItem(GUEST_KEY); } catch { /* private mode */ }
}

async function api(path, opts = {}) {
  // `timeout` bounds a request that is a nicety rather than the page itself:
  // the music picks cost real upstream work, and the tab must not sit waiting
  // on a suggestion. Everything else is passed straight to fetch.
  const { timeout, ...rest } = opts;
  const call = () =>
    fetch(path, {
      headers: {
        'Content-Type': 'application/json',
        'X-Yugen-Session': SESSION,
      },
      ...rest,
      ...(timeout && !rest.signal ? { signal: AbortSignal.timeout(timeout) } : {}),
    });
  const res = await call();
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

let toastTimer = null;
/**
 * A transient message, optionally with one action.
 *
 * The action is what makes a best-effort decision recoverable instead of final:
 * the skip button's Undo rides on this, which is the only reason a bounded guess
 * about where the opening ends is acceptable at all.
 */
function toast(msg, action = null, ms = 3400) {
  const t = $('#toast');
  t.innerHTML = esc(msg) + (action ? ` <button type="button" class="toast-act">${esc(action.label)}</button>` : '');
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
  if (action) {
    const btn = $('.toast-act', t);
    if (btn) {
      btn.addEventListener('click', () => {
        clearTimeout(toastTimer);
        t.classList.add('hidden');
        action.onClick();
      }, { once: true });
    }
  }
}

const proxyUrl = (url, ref = '') =>
  `/proxy?url=${encodeURIComponent(url)}&ref=${encodeURIComponent(ref)}`;

// --------------------------------------------------------------- lazy HLS
//
// hls.js is 414 KB. It is only ever needed once an episode is actually being
// played from a playlist, so it is not in the page: loading it up front made
// every visit — including the first paint of the home page — wait behind it.
// Now it is fetched the moment the player needs it (and quietly warmed during
// idle time after boot, so that moment is already paid for).

let hlsPromise = null;
let activeHls = null; // the current page's hls.js instance, for teardown on nav

// Per-page teardown, run on every route change: the pagers' scroll/observer
// listeners, any interval a view started. Without this, every Browse or Movies
// visit leaked one more paginator that kept firing on each scroll of every
// later page — invisible, but it hammered the catalogue on a slow device.
let pageCleanups = [];
function onPageCleanup(fn) { if (typeof fn === 'function') pageCleanups.push(fn); }
function runPageCleanups() {
  const fns = pageCleanups;
  pageCleanups = [];
  for (const fn of fns) { try { fn(); } catch { /* the page is going away */ } }
}
// -------------------------------------------------- live content refresh
//
// The catalogue behind this shelf moves on its own: a season airs a new
// episode, a title's synopsis or status is corrected upstream, the airing week
// rolls over. The server caches those feeds, but a tab that was left open used
// to keep showing the exact snapshot it fetched when it opened — for hours.
//
// So a page may register one *reload*: a small function that re-asks the server
// for what that page is showing and repaints only if the answer changed. A
// single ticker runs it (not one per page), and only while the tab is genuinely
// idle — visible, no dialog open, nothing playing — so a refresh never yanks
// the page out from under a click or interrupts an episode. Navigation clears
// the registration through the same hook every other per-page listener uses.
let liveReload = null;
function onLiveReload(fn) {
  liveReload = fn;
  onPageCleanup(() => { if (liveReload === fn) liveReload = null; });
}

const LIVE_TICK = 5 * 60 * 1000;
let liveTickerStarted = false;
function startLiveRefresh() {
  if (liveTickerStarted) return;
  liveTickerStarted = true;
  const tick = async () => {
    const run = liveReload;
    if (!run) return;
    if (document.visibilityState !== 'visible') return;
    if (document.body.classList.contains('login-mode')) return;
    // A dialog (profile, pairing, party) owns the screen — leave it alone.
    if ($('.modal-overlay')) return;
    // Never repaint while something is playing: the watch page is not a
    // catalogue view, and its <video> is the whole point of the page.
    const media = document.querySelector('video, audio');
    if (media && !media.paused && !media.ended) return;
    try { await run(); } catch { /* the next tick tries again */ }
  };
  setInterval(tick, LIVE_TICK);
  // Returning to a tab is the common case — refresh it at once rather than
  // making the viewer wait out the remainder of the tick.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') tick();
  });
}

// Set by the watch page: one last position report when the episode is left —
// by navigating away, searching, or closing the tab — so resume never loses
// the last few seconds the 5-second heartbeat had not reached yet.
let playerTeardown = null;

/** Stop any playback the outgoing page started. Called on every route change. */
function destroyPlayer() {
  if (playerTeardown) { try { playerTeardown(); } catch { /* already gone */ } playerTeardown = null; }
  runPageCleanups();
  if (activeHls) {
    // Quiet teardown: stop loading and detach the media BEFORE destroy, so
    // leaving mid-episode does not send a storm of aborted /proxy segment
    // requests into the console.
    try { activeHls.stopLoad(); } catch { /* already gone */ }
    try { activeHls.detachMedia(); } catch { /* already gone */ }
    try { activeHls.destroy(); } catch { /* already gone */ }
    activeHls = null;
  }
  // The player's keyboard shortcuts die with the player — a Home page that still
  // answers to `space` and `n` is worse than no shortcuts at all.
  unbindPlayerKeys();
  const v = document.querySelector('video');
  if (v) {
    try { v.pause(); } catch { /* detached */ }
    try { v.removeAttribute('src'); v.load(); } catch { /* detached */ }
  }
}

// ------------------------------------------------------- player keyboard
//
// A player you cannot drive from the keyboard is a web page that plays video.
// One listener for the whole player, bound on entry and torn down on exit, and
// never active while the viewer is typing in the search or episode fields.

let playerKeys = null;
// True while a player view is mounted, and only for keys that view actually
// binds. The remote layer asks this before it claims an arrow.
let playerKeyClaim = null;
// Whether the mounted player IS the page (the watch view) or merely a bar at
// the bottom of one (Music). Only the first kind may take the arrows away from
// focus navigation: on the Music tab the page is a list of tracks, and a remote
// that cannot arrow into that list cannot browse at all.
let playerOwnsArrows = false;

function unbindPlayerKeys() {
  playerKeyClaim = null;
  playerOwnsArrows = false;
  if (playerKeys) {
    playerKeys();
    playerKeys = null;
  }
}

function bindPlayerKeys(handlers, { ownsArrows = false } = {}) {
  unbindPlayerKeys();
  playerKeyClaim = (e) => Boolean(handlers[e.key] || handlers[String(e.key).toLowerCase()]);
  playerOwnsArrows = ownsArrows;
  const onKey = (e) => {
    // Another handler already took this key — a remote navigation move, or the
    // native control it landed on.
    if (e.defaultPrevented) return;
    const el = e.target || {};
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || el.isContentEditable) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.repeat && (e.key === ' ' || e.key === 'k' || e.key === 'm')) return;
    const fn = handlers[e.key] || handlers[String(e.key).toLowerCase()];
    if (!fn) return;
    e.preventDefault();
    fn(e);
  };
  document.addEventListener('keydown', onKey);
  playerKeys = () => document.removeEventListener('keydown', onKey);
}
function hlsSrc() {
  const meta = document.querySelector('meta[name="yugen-hls"]');
  return (meta && meta.content) || '/hls.min.js';
}
function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsPromise) return hlsPromise;
  hlsPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = hlsSrc();
    s.async = true;
    s.onload = () => (window.Hls ? resolve(window.Hls) : reject(new Error('player engine missing')));
    s.onerror = () => {
      hlsPromise = null; // a later attempt may succeed
      reject(new Error('player engine failed to load'));
    };
    document.head.appendChild(s);
  });
  return hlsPromise;
}

/**
 * Right-size a poster.
 *
 * Catalogues hand out their largest art by default — 70 KB for a tile that is
 * 172 px wide. Kitsu publishes the same poster at several sizes, so a card asks
 * for the medium rendition and only a full-width hero earns the large one. Any
 * other host is left exactly as the source gave it.
 */
function posterUrl(url, size = 'card') {
  if (!url) return '';
  if (/media\.kitsu\.app\//.test(url)) {
    return url.replace(/(large|original)\.jpg$/, `${size === 'hero' ? 'large' : 'medium'}.jpg`);
  }
  return url;
}

function fmtTime(sec) {
  if (!isFinite(sec) || sec <= 0) return '0:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
const fmtDate = (ts) => {
  try { return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); }
  catch { return ''; }
};

// A small offline alias layer fixes the most common untranslated catalogue
// names without calling another service. Official English titles still win;
// these only fill gaps where metadata provides romaji as the canonical title.
const ENGLISH_TITLE_ALIASES = {
  'boku no hero academia': 'My Hero Academia',
  'boku no hero academia 2': 'My Hero Academia Season 2',
  'boku no hero academia 3': 'My Hero Academia Season 3',
  'hunter x hunter (2011)': 'Hunter x Hunter',
  'naruto: shippuuden': 'Naruto: Shippuden',
  'naruto shippuuden': 'Naruto: Shippuden',
  'kimi no na wa.': 'Your Name.',
  'kimi no na wa': 'Your Name.',
  'koe no katachi': 'A Silent Voice',
  'shigatsu wa kimi no uso': 'Your Lie in April',
  'yakusoku no neverland': 'The Promised Neverland',
  'kamisama hajimemashita': 'Kamisama Kiss',
  'ore dake level up na ken': 'Solo Leveling',
  'kimetsu no yaiba': 'Demon Slayer: Kimetsu no Yaiba',
  'shingeki no kyojin': 'Attack on Titan',
};

// The catalogue does not agree with itself on capitalisation: MAL ships one
// title with a capital "With" while a provider's own record has a lowercase
// "with", so the same show could appear twice across shelves with two
// spellings. The card only ever renders this one string per title, so the fix
// belongs here rather than at each shelf — the alias and casing layers are the
// single place a display title is decided.
const TITLE_CASING_FIXES = {
  'smoking behind the supermarket with you': 'Smoking Behind the Supermarket With You',
};
function englishTitle(item = {}) {
  const raw = String(item.titleEnglish || item.displayTitle || item.title || '').trim();
  const key = raw.toLowerCase();
  return ENGLISH_TITLE_ALIASES[key] || TITLE_CASING_FIXES[key] || raw;
}

// One setting, two names — used by the title page, the player and every toast,
// so the audio track is never described three different ways.
const AUDIO_SUB_LABEL = 'Japanese with subtitles';
const AUDIO_DUB_LABEL = 'English dub';
const audioLabel = (lang) => (lang === 'dub' ? AUDIO_DUB_LABEL : AUDIO_SUB_LABEL);

// ------------------------------------------------------------------- icons

const ICONS = {
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
  heart: '<path d="M12 20s-7-4.6-7-9.4A4.1 4.1 0 0 1 12 7.7a4.1 4.1 0 0 1 7 2.9C19 15.4 12 20 12 20z"/>',
  // The filled variant: same geometry as `heart`, self-filled. A title that is
  // in My list shows this instead of the outline, so the heart reads as a
  // state, not just a tinted button.
  heartFull: '<path d="M12 20s-7-4.6-7-9.4A4.1 4.1 0 0 1 12 7.7a4.1 4.1 0 0 1 7 2.9C19 15.4 12 20 12 20z" fill="currentColor" stroke="currentColor" stroke-width="1.4"/>',
  list: '<circle cx="5" cy="6.5" r="0.9" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="0.9" fill="currentColor" stroke="none"/><circle cx="5" cy="17.5" r="0.9" fill="currentColor" stroke="none"/><path d="M9.5 6.5H20M9.5 12H20M9.5 17.5H20"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.8V12l3 1.8"/>',
  spark: '<path d="M12 3.5 13.9 9 19.5 11l-5.6 2L12 18.5 10.1 13 4.5 11 10.1 9z"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/>',
  film: '<rect x="3" y="4.5" width="18" height="15" rx="2.4"/><path d="M8 4.5v15M16 4.5v15M3 12h18"/><path d="M5.3 7.4h.5M5.3 12h.5M5.3 16.6h.5M18.2 7.4h.5M18.2 12h.5M18.2 16.6h.5" stroke-width="2.1"/>',
  tv: '<rect x="3" y="6" width="18" height="12" rx="2.2"/><path d="M8.5 3.5 12 6l3.5-2.5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>',
  check: '<path d="M4.5 12.5 9.5 17.5 19.5 6.5"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.9h.01"/>',
  shield: '<path d="M12 3.5 5.5 6v6c0 4 2.9 7.2 6.5 8.5 3.6-1.3 6.5-4.5 6.5-8.5V6z"/>',
  arrow: '<path d="M5 12h13M13 6.5 18.5 12 13 17.5"/>',
  back: '<path d="M19 12H6M11 6.5 5.5 12 11 17.5"/>',
  next: '<path d="M6 5.5v13l10-6.5z" fill="currentColor" stroke="none"/><path d="M18 5v14"/>',
  prev: '<path d="M18 5.5v13L8 12z" fill="currentColor" stroke="none"/><path d="M6 5v14"/>',
  audio: '<path d="M4 10v4h3l4.5 3.5v-15L7 10z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
  layers: '<path d="M12 3.5 3.5 8 12 12.5 20.5 8z"/><path d="M3.5 13 12 17.5 20.5 13"/>',
  captions:
    '<rect x="3" y="5" width="18" height="14" rx="2.4"/><path d="M10 10.4a2.6 2.6 0 1 0 0 3.2M17.5 10.4a2.6 2.6 0 1 0 0 3.2"/>',
  bolt: '<path d="M13.5 3 5.5 13.5H11l-.5 7.5 8-10.5H13z"/>',
  power: '<path d="M12 3.5v8"/><path d="M6.8 6.8a7.5 7.5 0 1 0 10.4 0"/>',
  download: '<path d="M12 4v10"/><path d="M7.5 10.5 12 15l4.5-4.5"/><path d="M4.5 19.5h15"/>',
  music: '<path d="M9 17.8V6.2l10-1.9v11.5"/><circle cx="6.6" cy="17.8" r="2.4"/><circle cx="16.6" cy="15.8" r="2.4"/>',
  mute: '<path d="M4 10v4h3l4.5 3.5v-15L7 10z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
  plus: '<path d="M12 5.5v13M5.5 12h13"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  trash: '<path d="M4.5 7h15"/><path d="M9.5 7V5.5h5V7"/><path d="M6.8 7l.9 12.5h8.6L17.2 7"/>',
  pencil: '<path d="M4.5 19.5h3l10-10a2.1 2.1 0 0 0-3-3l-10 10z"/><path d="M14.5 6.5 17.5 9.5"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2.2"/><circle cx="10" cy="17" r="2.2"/>',
  users: '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19.5c0-3 2.5-5 5.5-5s5.5 2 5.5 5"/><path d="M16 5.6a3 3 0 0 1 0 5.8M17.5 14.8c1.9.6 3 2.2 3 4.7"/>',
  // The default-person silhouette: head and shoulders, filled — the plain
  // "no photo" avatar.
  person: '<circle cx="12" cy="8.2" r="4" fill="currentColor" stroke="none"/><path d="M4.5 20c0-3.9 3.4-6.4 7.5-6.4s7.5 2.5 7.5 6.4z" fill="currentColor" stroke="none"/>',
  // The password mirror: an open eye while the password is hidden (tap to
  // reveal), a struck-through eye once it is readable.
  eye: '<path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3.2"/>',
  eyeOff: '<path d="M4 4l16 16"/><path d="M9.7 5.9A9.6 9.6 0 0 1 12 5.8c6 0 9.5 6.2 9.5 6.2a17.2 17.2 0 0 1-3.4 4.1"/><path d="M6.3 7.7A16.4 16.4 0 0 0 2.5 12S6 18.2 12 18.2a9.3 9.3 0 0 0 3.3-.6"/><path d="M9.9 9.9a3.2 3.2 0 0 0 4.4 4.4"/>',
};
const icon = (name, size = 17) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
// ------------------------------------------------------------------- state

const state = {
  settings: {
    lang: 'sub', quality: 'best', autoplay: true, preferEnglish: true, subs: 'on',
    volume: 1, muted: false, skipFiller: false, downloadQuality: 720,
    // The main player is ani-cli; the server pins the source to match.
    provider: 'hianime',
    // Caption look, remembered across episodes like volume is. Size is a
    // percentage of the browser's own caption size; bg is background opacity
    // (0-100); pos shifts the cue box up so it clears a chyron or a watermark.
    subsSize: 100, subsBg: 55, subsPos: 'low', lightweight: false,
  },
  favorites: new Set(),
  suggestIdx: 0,
  suggestItems: [],
  // The viewer's own titled lists, beside My list.
  lists: [],
  // Who is signed in, and who else exists on this device (for "switch account").
  account: null,
  accounts: [],
  // The profiles inside the signed-in account (sub-accounts), and the public
  // Firebase config when this server has one configured (see /api/auth/config).
  profiles: [],
  firebase: null,
  party: null,
};

async function loadSettings() {
  try { state.settings = { ...state.settings, ...(await api('/api/settings')) }; } catch { /* defaults are fine */ }
}
async function loadFavorites() {
  try {
    const { favorites } = await api('/api/favorites');
    state.favorites = new Set(favorites.map((f) => String(f.malId)));
  } catch { /* stays empty */ }
}
async function loadLists() {
  try {
    const { lists } = await api('/api/lists');
    state.lists = lists || [];
  } catch { /* stays empty */ }
}
function applyLightweightMode() {
  document.documentElement.classList.toggle('lightweight-mode', state.settings.lightweight === true);
}

async function saveSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  applyLightweightMode();
  syncChrome();
  return api('/api/settings', { method: 'POST', body: JSON.stringify(state.settings) }).catch(() => {});
}
const isDub = () => state.settings.lang === 'dub';
/**
 * The track a title will actually play, which is not always the one chosen.
 *
 * "English dub" is a global preference, but most titles have no dub at all —
 * the title page already greys that button out for them. Rather than ask for a
 * track that does not exist and let the server quietly substitute the Japanese
 * one, the track is settled here: the dub only when the title offers it, the
 * subtitled original otherwise. `languages` is `{ sub, dub }` from the
 * catalogue; an unknown answer counts as "no dub", which matches the button.
 */
const effectiveLang = (languages) => (isDub() && languages && languages.dub ? 'dub' : 'sub');
const isFav = (id) => state.favorites.has(String(id));

async function toggleFav(id, title, poster) {
  const r = await api('/api/favorites/toggle', {
    method: 'POST',
    body: JSON.stringify({ malId: id, title, poster }),
  });
  if (r.added) state.favorites.add(String(id));
  else state.favorites.delete(String(id));
  toast(r.added ? 'Added to My list' : 'Removed from My list');
  return r.added;
}

// --------------------------------------------------------------- templates

function cardHtml(item, extra = {}) {
  const { ep, pct, sub, rank, lang, dub, reason, removable, href: hrefOverride } = extra;
  const poster = posterUrl(item.poster || '');
  const id = item.id ?? item.malId;
  const preferEnglish = state.settings.preferEnglish !== false;
  const title = preferEnglish ? englishTitle(item) : (item.displayTitle || item.title || englishTitle(item));
  // A Continue-watching card goes straight back into the episode — the whole
  // point of the shelf is not having to find your place again.
  //
  // Hanime has its own in-app title page and player, so its cards stay in the
  // app. The external flag remains for a catalogue entry that genuinely has
  // nowhere to open inside Yūgen.
  const external = !hrefOverride && !item.hanimeSlug && /^https?:\/\//i.test(String(item.externalUrl || ''));
  const href = hrefOverride || (external ? item.externalUrl : id != null ? `#/anime/${id}` : '#');
  return `
  <article class="card" data-href="${esc(href)}"${external ? ' data-external="1"' : ''} tabindex="0">
    <div class="poster">
      ${poster ? `<img src="${esc(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : ''}
      <span class="card-play" aria-hidden="true">${icon('play', 17)}</span>
      ${removable ? `<button class="card-del" type="button" data-remove="${esc(id)}" title="Remove from My list" aria-label="Remove ${esc(title)} from My list">${icon('x', 14)}</button>` : ''}
      ${rank ? `<span class="badge rank">#${rank}</span>` : item.hanimeSlug ? '<span class="badge hanime">HANIME</span>' : ''}
      ${lang ? `<span class="badge lang ${lang === 'dub' ? 'dub' : ''}">${lang === 'dub' ? 'DUB' : lang === 'new' ? 'NEW EP' : 'SUB'}</span>` : dub ? '<span class="badge lang dub">DUB</span>' : ''}
      ${ep ? `<span class="badge ep">EP ${esc(ep)}</span>` : ''}
      ${extra.watched ? `<span class="badge seen">${icon('check', 12)}</span>` : ''}
      ${extra.saved ? `<span class="badge saved">${icon('download', 12)}</span>` : ''}
      ${item.score ? `<span class="score-pill">★ ${esc(item.score)}</span>` : ''}
      ${pct ? `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>` : ''}
    </div>
    <h3 class="title">${esc(title)}</h3>
    ${sub || item.year || item.type ? `<div class="sub${reason ? ' card-reason' : ''}">${esc([
      sub || [item.type, item.year].filter(Boolean).join(' · '),
    ].filter(Boolean).join(' · '))}</div>` : ''}
  </article>`;
}

// The title text is its own element rather than a bare text node in the <h2>.
// On a phone the head stacks as icon + title with the subtitle beneath the
// title, and a grid cannot place a text node — every grouping has to be an
// element to get its own cell. See ".sec-title" in the narrow-width block.
function sectionHead(titleText, sub, href, iconName) {
  return `<div class="sec-head">
    <h2 class="sec-title">${iconName ? icon(iconName) : ''}<span class="sec-name">${esc(titleText)}</span>${sub ? `<span class="sec-sub">${esc(sub)}</span>` : ''}</h2>
    ${href ? `<a class="sec-more" href="${href}">See all →</a>` : ''}
  </div>`;
}

function emptyState(iconName, title, text) {
  return `<div class="empty"><div class="glyph">${icon(iconName, 54)}</div><h3>${esc(title)}</h3><p>${esc(text)}</p></div>`;
}

function errorBox(title, message, extraHtml = '') {
  return `<div class="error-box"><h3>${esc(title)}</h3><p>${esc(message)}</p>${extraHtml}</div>`;
}

function bindCards(root) {
  $$('.card[data-href]', root).forEach((c) => {
    const go = () => {
      if (c.dataset.external === '1') {
        window.open(c.dataset.href, '_blank', 'noopener,noreferrer');
        return;
      }
      location.hash = c.dataset.href;
    };
    c.addEventListener('click', go);
    c.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
  });
}

/**
 * Wire the ✕ on cards that were rendered with `removable` — the My list page
 * and the Home shelf.
 *
 * The card's own click opens the title, so the button has to stop both the
 * click and the keydown from reaching it (a real <button> fires its own click
 * on Enter, but the keydown bubbles up to the card first). Removal is
 * optimistic: the card fades out at once, and the whole view is repainted only
 * when that was the last one, so an empty My list says so instead of sitting
 * blank.
 */
function bindFavRemove(root) {
  $$('.card-del', root).forEach((b) => {
    b.addEventListener('keydown', (e) => e.stopPropagation());
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = b.dataset.remove;
      b.disabled = true;
      try {
        await api(`/api/favorites/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch {
        b.disabled = false;
        toast('Could not remove that title');
        return;
      }
      state.favorites.delete(String(id));
      const card = b.closest('.card');
      if (card) {
        card.style.transition = 'opacity 0.2s var(--ease), transform 0.2s var(--ease)';
        card.style.opacity = '0';
        card.style.transform = 'scale(0.96)';
        setTimeout(() => card.remove(), 200);
      }
      toast('Removed from My list');
      if (!root.querySelector('.card-del')) render();
    });
  });
}

function skeletonRow(count = 7) {
  return `<div class="sk-row">${Array.from({ length: count }, () => '<div class="skeleton sk-card"></div>').join('')}</div>`;
}

// ------------------------------------------------------------------ router

const routes = {
  '': homeView,
  home: homeView,
  discover: discoverView,
  movies: moviesView,
  music: musicView,
  favorites: favoritesView,
  list: listView,
  history: historyView,
  anime: animeView,
  watch: watchView,
  search: searchView,
  studio: studioView,
  stats: statsView,
  calendar: calendarView,
};

let viewSeq = 0;

async function render() {
  const seq = ++viewSeq;
  document.body.classList.remove('login-mode');
  // Leaving a page tears down whatever that page left running. A playing
  // episode keeps its hls.js worker and <video> pipeline alive until the
  // element is replaced — navigating Home without this keeps the audio going
  // over the shelf and holds the network. Every nav funnels through here.
  destroyPlayer();
  const hash = location.hash.replace(/^#\/?/, '');
  const [pathPart, queryPart] = hash.split('?');
  const params = new URLSearchParams(queryPart || '');
  const [route, arg1, arg2] = pathPart.split('/');
  const view = routes[route] || homeView;
  // The room stream outlives route changes so the global watcher bar stays
  // current everywhere; playback state is applied only while a watch view exists.
  partyContext = null;
  if (state.party && !partyStream) openPartyStream();
  $$('#tabs a').forEach((a) =>
    a.classList.toggle('active', (a.dataset.tab || 'home') === (route || 'home'))
  );
  // Keeps the current tab visible in the sideways-scrolling row.
  if (navScrollSync) navScrollSync();
  // The top bar tells the truth about where you are: the words you searched for
  // are the words in the box, and every other page starts empty rather than
  // carrying a stale query that looks like a filter still in effect.
  const searchBox = $('#searchInput');
  if (searchBox) {
    if (route === 'search') searchBox.value = params.get('q') || '';
    else if (document.activeElement !== searchBox) searchBox.value = '';
  }
  $('#app').innerHTML = '<div class="loader"><div class="spin"></div></div>';
  try {
    await view(arg1, arg2, params, seq);
  } catch (err) {
    $('#app').innerHTML = errorBox('Something went wrong', err.message || String(err));
  }
  window.scrollTo(0, 0);
  paintPartyBar();
  if (remoteRestoreFocus) remoteRestoreFocus();
}

// ------------------------------------------------------------------- home

// The landing page is the one route worth painting twice: its payload is kept
// so returning to Home is instant, and a shaped skeleton holds the layout while
// the first request is in flight.
const homeCache = { data: null };

// The title page currently on screen and the payload it rendered — the live
// ticker's reference point for spotting an upstream change. See animeView.
let animeLive = null;

function paintHome(data) {
  const continuing = data.continuing || [];
  const saved = data.saved || [];
  const popular = data.popular || [];
  const genres = data.genres || [];
  const airing = data.airing || [];
  const recent = data.recent || [];

  let html = '<div class="page">';

  // --- featured pick
  const featured = popular[0];
  if (featured) {
    const id = featured.id ?? featured.malId;
    html += `
    <section class="featured">
      ${featured.poster ? `<img class="featured-bg" src="${esc(posterUrl(featured.poster, 'hero'))}" alt="" decoding="async" fetchpriority="high" referrerpolicy="no-referrer" />` : ''}
      <div class="featured-body">
        <span class="featured-eyebrow">${icon('spark', 15)} Featured anime <i>注目作品</i></span>
        <h1>${esc(englishTitle(featured))}</h1>
        ${state.settings.preferEnglish === false && featured.titleEnglish && featured.titleEnglish !== featured.title ? `<div class="featured-alt"><span class="original-label">Original title</span> ${esc(featured.title)}</div>` : ''}
        ${featured.synopsis ? `<p class="featured-synopsis">${esc(featured.synopsis)}</p>` : ''}
        <div class="meta-strip">
          ${featured.score ? `<span class="score">★ ${esc(featured.score)}</span>` : ''}
          ${featured.type ? `<span>${esc(featured.type)}</span>` : ''}
          ${featured.year ? `<span>${esc(featured.year)}</span>` : ''}
          ${featured.episodes ? `<span>${esc(featured.episodes)} episodes</span>` : ''}
        </div>
        <div class="hero-actions">
          <a class="btn" href="#/anime/${id}">${icon('play', 16)} Watch now</a>
          <a class="btn ghost" href="#/discover">${icon('grid', 16)} Browse all</a>
        </div>
      </div>
      <div class="featured-poster">${featured.poster ? `<img src="${esc(posterUrl(featured.poster, 'hero'))}" alt="" decoding="async" referrerpolicy="no-referrer" />` : ''}</div>
    </section>`;
  }

  // Fresh episodes from the current season — placed above the genre shelves
  // so the top of Home reads: NEW → picks → genres.
  if (airing.length) {
    html += sectionHead('New episodes', 'airing this season', '#/calendar', 'spark');
    html += `<div class="row">${airing.map((it) =>
      cardHtml(it, { lang: 'new' })
    ).join('')}</div>`;
  }

  // This slot is filled after the fast home payload paints. The recommendation
  // engine is intentionally a second request so a slow metadata lookup never
  // blocks the hero or the shelves that follow it.
  html += `<div id="aiPicksSlot" class="ai-slot">
    ${sectionHead('Picks for you', 'from this shelf', null, 'spark')}
    <div class="ai-loading"><span class="ai-orb">${icon('spark', 16)}</span><span>Finding picks…</span></div>
  </div>`;

  if (!featured && !continuing.length && !saved.length) {
    html += emptyState(
      'film',
      'Start your shelf',
      'Search for a title above, or open Browse to pick a genre. Saved titles and watch progress show up here automatically.'
    );
  }

  for (const g of genres) {
    html += sectionHead(`${g.name} anime`, 'highest scored', `#/discover/${g.id}`, 'layers');
    html += `<div class="row">${g.items.map((it) => cardHtml(it)).join('')}</div>`;
  }

  if (popular.length > 1) {
    html += sectionHead('Trending anime', '今話題の作品', null, 'spark');
    html += `<div class="row">${popular.slice(1).map((it, i) => cardHtml(it, { rank: i + 2 })).join('')}</div>`;
  }

  // Only the private-shelf profile receives this array at all (see
  // homePayload in server.js), so the row cannot appear on anyone else's Home.
  const hiddenShelf = data.hiddenShelf || [];
  if (hiddenShelf.length) {
    html += sectionHead('Private shelf', 'hidden catalogue', null, 'film');
    html += `<div class="row">${hiddenShelf.map((it) => cardHtml(it)).join('')}</div>`;
  }

  if (recent.length) {
    html += sectionHead('Recently watched', null, '#/history', 'clock');
    html += `<div class="row">${recent
      .map((h) => cardHtml(h, {
        ep: h.ep,
        sub: h.finished ? 'all episodes watched' : fmtDate(h.ts),
      }))
      .join('')}</div>`;
  }

  // Filled in after the fast payload paints: a device listing is a disk read,
  // never an upstream one, but it still should not hold up the hero.
  html += '<div id="dlSlot"></div>';

  // Continue watching closes the page, after every shelf above it. The episode
  // in progress is reachable from the player and from Browse, so Home's top is
  // left to the shelves that are about finding something to start.
  if (continuing.length) {
    html += sectionHead('Continue watching', `${continuing.length} in progress`, null, 'clock');
    html += '<div class="row">';
    for (const h of continuing) {
      const pct = h.duration ? Math.min(100, Math.round((h.position / h.duration) * 100)) : null;
      const sub = h.duration ? `${fmtTime(h.position)} of ${fmtTime(h.duration)}` : `at ${fmtTime(h.position)}`;
      html += cardHtml(h, {
        ep: h.ep,
        pct,
        sub: `Episode ${h.ep} · ${sub}`,
        href: `#/watch/${h.malId}/${h.ep}`,
      });
    }
    html += '</div>';
  }

  html += '</div>';
  $('#app').innerHTML = html;
  bindCards($('#app'));
  bindFavRemove($('#app'));
}

/** A skeleton shaped like the real page, so nothing jumps when it lands. */
function homeSkeleton() {
  return `<div class="page">
    <div class="featured sk-featured skeleton"></div>
    ${sectionHead('Top rated', 'Loading…', null, 'layers')}
    ${skeletonRow(7)}
    <div id="homeContSection">
      ${sectionHead('Continue watching', 'Loading…', null, 'clock')}
      ${skeletonRow(6)}
    </div>
  </div>`;
}

/**
 * Put the viewer's own Continue watching row on screen before the rest of Home.
 *
 * `/api/home` also waits on popular, airing and five genre rows from upstream —
 * seconds on a cold cache. Progress is a disk read (`/api/continue`), so it
 * should not queue behind any of that. The full payload repaints the page when
 * it lands, and the slot check makes a late answer a no-op then.
 */
async function paintContinueEarly(seq) {
  if (!$('#homeContSection')) return;
  const cont = await api('/api/continue?limit=14').catch(() => null);
  if (!cont || seq !== viewSeq) return;
  const section = $('#homeContSection');
  if (!section) return; // the full Home payload has already painted
  const items = cont.items || [];
  if (!items.length) return; // an empty shelf is the full payload's call to make
  section.outerHTML = sectionHead('Continue watching', `${items.length} in progress`, null, 'clock')
    + '<div class="row" id="homeContRow">'
    + items.map((h) => {
        const pct = h.duration ? Math.min(100, Math.round((h.position / h.duration) * 100)) : null;
        const at = h.duration ? `${fmtTime(h.position)} of ${fmtTime(h.duration)}` : `at ${fmtTime(h.position)}`;
        return cardHtml(h, {
          ep: h.ep,
          pct,
          sub: `Episode ${h.ep} · ${at}`,
          href: `#/watch/${h.malId}/${h.ep}`,
        });
      }).join('')
    + '</div>';
  bindCards($('#homeContRow'));
}

/**
 * Re-ask for the home payload and repaint only when it actually moved.
 *
 * Shared by returning to Home (so the shelf is never a stale snapshot) and by
 * the live ticker (so a tab left open on Home keeps up on its own). The
 * recommendations slot is refreshed regardless — it is a separate, cheap call
 * and the one shelf that is most obviously "yours".
 */
async function refreshHome(seq) {
  let fresh = null;
  try {
    fresh = await api('/api/home');
  } catch {
    // A provider hiccup: keep showing what is already on screen. The shelves
    // below still refresh from local data.
  }
  if (seq !== viewSeq) return; // the user moved on before this landed
  if (fresh) {
    const changed = JSON.stringify(fresh) !== JSON.stringify(homeCache.data);
    homeCache.data = fresh;
    if (changed) paintHome(fresh);
    loadRecommendations(seq);
  }
  // The saved-episode shelf is deliberately re-read every time (it is a disk
  // listing, not a cached API payload): a download that finished a moment ago
  // must show up, not the snapshot taken before it started.
  loadDownloadShelf(seq);
}

async function homeView(_a, _b, _c, seq) {
  onLiveReload(() => refreshHome(seq));
  if (homeCache.data) {
    // Paint the snapshot instantly, then bring it current — refreshHome fills
    // the picks and saved shelves too, and repaints the rest only if it moved.
    paintHome(homeCache.data);
    // Picks are their own request, so fire it now rather than queueing it
    // behind the home refresh: the cached answer (if any) paints in the same
    // frame, and a fresh one arrives while the shelves are still updating.
    loadRecommendations(seq);
    refreshHome(seq);
    return;
  }

  $('#app').innerHTML = homeSkeleton();
  // The progress shelf is a disk read; do not make it wait for the provider
  // rows in /api/home.
  paintContinueEarly(seq);
  const data = await api('/api/home').catch(() => ({}));
  if (seq !== viewSeq) return; // the user moved on before this landed
  homeCache.data = data;
  paintHome(data);
  loadRecommendations(seq);
  loadDownloadShelf(seq);
}

/** Draw the Picks-for-you row (or a quiet state when there is nothing to show). */
function paintRecommendations(data) {
  const slot = $('#aiPicksSlot');
  if (!slot) return;
  const items = (data && data.items) || [];
  if (!items.length) {
    // An empty shelf keeps its heading and says why, instead of silently
    // deleting a section the viewer was just looking at.
    slot.innerHTML = `${sectionHead('Picks for you', 'nothing to suggest yet', null, 'spark')}
      <div class="ai-loading"><span class="ai-orb">${icon('spark', 16)}</span><span>Watch or save a few titles and this shelf fills itself in.</span></div>`;
    return;
  }
  const intro = data.mode === 'taste'
    ? 'picked from what you watch and save'
    : 'popular right now';
  slot.innerHTML = `${sectionHead('Picks for you', intro, null, 'spark')}
    <div class="row ai-row">${items.map((item) => cardHtml(item, { sub: item.reason, reason: true })).join('')}</div>`;
  bindCards(slot);
}

// The picks shelf is personal and costs upstream work, so it gets a short
// per-account cache and one in-flight request. Coming back to Home paints the
// last answer immediately and refreshes it behind the scenes, instead of
// showing "Finding picks…" on every visit.
const PICKS_TTL = 5 * 60 * 1000;
let picksCache = null; // { key, data, ts }
let picksInflight = null;
const picksCacheKey = () => (state.account ? state.account.id : 'local');

/** A retryable state: the shelf is an enhancement, not the page. */
function picksErrorHtml(message) {
  return `<div class="ai-loading ai-error"><span class="ai-orb">${icon('spark', 16)}</span><span>${esc(message)}</span><button type="button" class="btn ghost small" id="picksRetry">Try again</button></div>`;
}

async function loadRecommendations(seq, { force = false } = {}) {
  const slot = $('#aiPicksSlot');
  if (!slot) return;
  const key = picksCacheKey();
  if (!force && picksCache && picksCache.key === key && Date.now() - picksCache.ts < PICKS_TTL) {
    paintRecommendations(picksCache.data);
    return;
  }
  // One request per shelf, however many times Home asks.
  if (picksInflight) return;
  // A row already on screen stays put while its replacement loads; only a cold
  // slot shows the orb.
  if (!slot.querySelector('.card')) {
    slot.innerHTML = `${sectionHead('Picks for you', 'reading your shelf', null, 'spark')}
      <div class="ai-loading"><span class="ai-orb">${icon('spark', 16)}</span><span>Finding picks…</span></div>`;
  }
  picksInflight = api('/api/recommendations?limit=12');
  let data = null;
  try {
    data = await picksInflight;
  } catch {
    // A provider outage or a slow metadata lookup must not turn Home into an
    // error page — the shelf just gets a retry.
    data = null;
  } finally {
    picksInflight = null;
  }
  if (seq !== viewSeq) return; // the viewer moved on before this landed
  if (!data) {
    const live = $('#aiPicksSlot');
    if (!live) return;
    live.innerHTML = `${sectionHead('Picks for you', null, null, 'spark')}${picksErrorHtml('The picks shelf could not load.')}`;
    const retry = $('#picksRetry');
    if (retry) retry.addEventListener('click', () => loadRecommendations(viewSeq, { force: true }));
    return;
  }
  picksCache = { key, data, ts: Date.now() };
  paintRecommendations(data);
}

// --------------------------------------------------------------- discover

// The genre catalogue is a fixed list on the server, so Browse asks for it once
// per session. A return to Browse can then paint its controls without waiting
// on a request at all.
let browseGenresCache = null;
// Bumped by every Browse render. A genre or catalogue answer that lands after
// the viewer moved to another genre (or another page) is dropped.
let browsePaintToken = 0;

/** A Browse shell whose progress shelf can be filled before the grid is known. */
function browseSkeleton() {
  return `<div class="page">
    <div class="page-head"><div><h1 class="page-title">Browse</h1><p class="page-sub" id="browseSub">Loading genres…</p></div></div>
    <div id="browseContSlot">
      ${sectionHead('Continue watching', 'Loading…', null, 'clock')}
      ${skeletonRow(6)}
    </div>
    <div id="browseMain">
      <div class="skeleton" style="height:34px;max-width:320px;margin:18px 0;border-radius:8px"></div>
      <div class="grid">${Array.from({ length: 12 }, () => '<div class="skeleton sk-card"></div>').join('')}</div>
    </div>
  </div>`;
}

/**
 * Fill Browse's progress shelf before the genre grid is ready.
 *
 * `/api/continue` is a disk read; the genre list and the first catalogue page
 * are separate requests. The shelf used to be part of a Promise.all with the
 * genre list, so opening Browse showed nothing until both answered. The slot
 * check also makes a late answer a no-op once another page has taken over.
 */
async function paintBrowseContinue() {
  if (!$('#browseContSlot')) return;
  const cont = await api('/api/continue?limit=14').catch(() => null);
  if (!cont) return;
  const slot = $('#browseContSlot');
  if (!slot) return;
  const items = cont.items || [];
  if (!items.length) {
    slot.innerHTML = ''; // the full page has nothing to add here either
    return;
  }
  const at = (h) => (h.duration ? `${fmtTime(h.position)} of ${fmtTime(h.duration)}` : `at ${fmtTime(h.position)}`);
  slot.innerHTML = sectionHead('Continue watching', 'pick up where you left off', null, 'clock')
    + '<div class="row" id="browseContRow">'
    + items.map((h) => cardHtml(h, {
        ep: h.ep,
        pct: h.duration ? Math.min(100, Math.round((h.position / h.duration) * 100)) : null,
        sub: `Episode ${h.ep} · ${at(h)}`,
        href: `#/watch/${h.malId}/${h.ep}`,
      })).join('')
    + '</div>';
  bindCards($('#browseContRow'));
}

async function discoverView(genreIdArg) {
  const token = ++browsePaintToken;
  // Paint the page and the viewer's progress first. The genre list is static
  // and cached after one visit, but the grid behind it is a catalogue request;
  // neither should hold the resume shelf back.
  $('#app').innerHTML = browseSkeleton();
  paintBrowseContinue().catch(() => {});

  let genres = browseGenresCache;
  if (!genres) {
    try {
      ({ genres } = await api('/api/genres'));
    } catch {
      genres = [];
    }
    if (token !== browsePaintToken) return;
    if (genres.length) browseGenresCache = genres;
  }
  const main = $('#browseMain');
  if (!main) return; // the user moved on
  if (!genres.length) {
    main.innerHTML = errorBox('Could not load genres', 'The catalogue did not return a genre list. Try again in a moment.');
    return;
  }
  const genreId = parseInt(genreIdArg, 10) || genres[0].id;
  const genreName = (genres.find((g) => g.id === genreId) || {}).name || '';
  const sub = $('#browseSub');
  if (sub) sub.textContent = `Top rated ${genreName} titles, ranked by score.`;

  // One toolbar rather than three loose controls stacked with different
  // heights: genre, filter, sort and the count sit on one line on a desktop
  // and wrap into two tidy rows on a phone.
  let html = `<div class="browse-bar">
    <div class="browse-genre-control">
      <label for="browseGenre">Genre</label>
      <select id="browseGenre" aria-label="Browse by genre">
        ${genres.map((g) => `<option value="${esc(g.id)}" ${Number(g.id) === Number(genreId) ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
      </select>
    </div>
    <div class="browse-filter">
      ${icon('search', 16)}
      <input id="discFilter" type="search" placeholder="Filter loaded titles…" aria-label="Filter loaded anime titles" autocomplete="off" />
      <button class="browse-clear" id="discFilterClear" type="button" aria-label="Clear title filter" hidden>×</button>
    </div>
    <label class="browse-sort"><span>Sort</span>
      <select id="discSort" aria-label="Sort anime titles">
        <option value="score">Top rated</option>
        <option value="title">Title A–Z</option>
        <option value="year">Newest</option>
      </select>
    </label>
    <span class="browse-count" id="discCount" aria-live="polite">Loading titles…</span>
  </div>
  <p class="browse-hint">${genres.length} genres · filtered from the titles already loaded · scroll for more</p>
    <div class="grid" id="discGrid">${Array.from({ length: 12 }, () => '<div class="skeleton sk-card"></div>').join('')}</div>`;
  html += '<div style="text-align:center;margin-top:26px"><button class="btn ghost" id="discMore" hidden>Load more</button></div>';
  html += '<div id="discSentinel" style="height:1px"></div>';
  main.innerHTML = html;
  // The progress shelf was bound when it painted; this binds the grid.
  bindCards(main);

  const grid = $('#discGrid');
  const moreBtn = $('#discMore');
  const sentinel = $('#discSentinel');
  let page = 1;
  let loading = false;
  let done = false;
  // Same guard as the shared pager: a live-ranked catalogue can hand the same
  // title over on two consecutive pages, and the wall shows it once.
  const seen = new Set();
  let loadedItems = [];
  const filterInput = $('#discFilter');
  const clearFilter = $('#discFilterClear');
  const sortSelect = $('#discSort');
  const countLabel = $('#discCount');
  const titleOf = (item) => String(
    state.settings.preferEnglish === false
      ? item.displayTitle || item.title || englishTitle(item)
      : englishTitle(item)
  );
  const updateGrid = () => {
    const query = (filterInput.value || '').trim().toLocaleLowerCase();
    clearFilter.hidden = !query;
    const filtered = loadedItems.filter((item) =>
      `${titleOf(item)} ${item.year || ''} ${item.type || ''}`.toLocaleLowerCase().includes(query)
    );
    const sort = sortSelect.value;
    if (sort === 'title') filtered.sort((a, b) => titleOf(a).localeCompare(titleOf(b)));
    else if (sort === 'year') filtered.sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0));
    else filtered.sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
    countLabel.textContent = query
      ? `${filtered.length} match${filtered.length === 1 ? '' : 'es'} · ${loadedItems.length} loaded`
      : `${loadedItems.length} loaded`;
    grid.innerHTML = filtered.length
      ? filtered.map((item) => cardHtml(item)).join('')
      : loadedItems.length
        ? '<div class="browse-empty"><strong>No matches in loaded titles</strong><span>Try another title or clear your filter.</span></div>'
        : '<div class="browse-empty"><strong>No titles to show yet</strong><span>Try another genre, or check back when the catalogue is available.</span></div>';
    bindCards(grid);
  };
  filterInput.addEventListener('input', updateGrid);
  sortSelect.addEventListener('change', updateGrid);
  clearFilter.addEventListener('click', () => {
    filterInput.value = '';
    filterInput.focus();
    updateGrid();
  });

  $('#browseGenre').addEventListener('change', (event) => {
    const nextGenre = event.currentTarget.value;
    if (nextGenre && Number(nextGenre) !== Number(genreId)) location.hash = `#/discover/${encodeURIComponent(nextGenre)}`;
  });
  moreBtn.addEventListener('click', loadPage);

  async function loadPage() {
    if (loading || done) return;
    loading = true;
    moreBtn.disabled = true;
    moreBtn.textContent = 'Loading…';
    try {
      const r = await api(`/api/discover?genre=${genreId}&page=${page}`);
      if (page === 1) {
        loadedItems = [];
        grid.innerHTML = '';
      }
      const fresh = (r.items || []).filter((it) => {
        const key = String(it.malId ?? it.id ?? it.title ?? '');
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      loadedItems.push(...fresh);
      updateGrid();
      page += 1;
      done = !r.hasNext; // the source is out of pages — stop asking
      moreBtn.hidden = done;
      moreBtn.textContent = 'Load more';
      moreBtn.disabled = false;
    } catch (err) {
      if (page === 1) grid.innerHTML = '';
      grid.insertAdjacentHTML('beforeend', `<div class="ep-note">${esc(err.message)}</div>`);
      moreBtn.hidden = true;
      done = true;
    } finally {
      loading = false;
    }
  }
  await loadPage();

  // Auto-load: when the sentinel scrolls into view (and more pages exist)
  // fetch the next page without a click. Falls apart gracefully — the
  // Load-more button remains for browsers without IntersectionObserver.
  let io = null;
  if ('IntersectionObserver' in window) {
    io = new IntersectionObserver(
      (entries) => {
        // loading/done make repeat intersections safe; disconnect only once the
        // source has no more pages.
        if (entries.some((e) => e.isIntersecting) && !done && !loading) {
          loadPage().then(() => { if (done) io.disconnect(); });
        }
      },
      { rootMargin: '600px 0px' } // start fetching well before it is visible
    );
    io.observe(sentinel);
  }
  // Passive fallback: some environments throttle IntersectionObserver/rAF
  // (backgrounded tabs, WebView embeds). A scroll tick costs nothing when the
  // observer is doing the work, and keeps auto-load working everywhere.
  const onScrollTick = () => {
    if (done) return;
    if (loading) return;
    const top = sentinel.getBoundingClientRect().top;
    if (top < window.innerHeight + 600) loadPage();
  };
  window.addEventListener('scroll', onScrollTick, { passive: true });
  onPageCleanup(() => {
    window.removeEventListener('scroll', onScrollTick);
    if (io) io.disconnect();
  });
}

// ---------------------------------------------------------------- paged grid
//
// Browse and Movies are the same surface twice: a grid of cards, a page of
// rows at a time, fetched again as the sentinel scrolls near. Written once so a
// third catalogue is a two-line view rather than another copy of this.

async function paginateGrid({ grid, more, sentinel, fetchPage, firstPage }) {
  let page = 1;
  let loading = false;
  let done = false;
  // The catalogues are ranked live, so a title can hop pages between two
  // fetches and arrive twice. Everything already on the wall is remembered and
  // repeats are dropped — the grid may run one card short of the page size,
  // which is the honest price of never showing the same show twice.
  const seen = new Set();
  const dedupeKey = (it) => String(it.malId ?? it.id ?? it.title ?? '');

  async function load() {
    if (loading || done) return;
    loading = true;
    more.disabled = true;
    more.textContent = 'Loading…';
    try {
      const r = await fetchPage(page);
      if (page === 1) grid.innerHTML = '';
      const fresh = (r.items || []).filter((it) => {
        const key = dedupeKey(it);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      grid.insertAdjacentHTML('beforeend', fresh.map((it) => cardHtml(it)).join(''));
      bindCards(grid);
      if (page === 1 && firstPage) firstPage(r);
      page += 1;
      done = !r.hasNext; // the catalogue is out of pages — stop asking
      more.hidden = done;
      more.disabled = false;
      more.textContent = 'Load more';
    } catch (err) {
      if (page === 1) grid.innerHTML = '';
      grid.insertAdjacentHTML('beforeend', `<div class="ep-note">${esc(err.message)}</div>`);
      more.hidden = true;
      done = true;
    } finally {
      loading = false;
    }
  }
  more.addEventListener('click', load);
  await load();

  let io = null;
  if ('IntersectionObserver' in window) {
    io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !done && !loading) {
          load().then(() => { if (done) io.disconnect(); });
        }
      },
      { rootMargin: '600px 0px' }
    );
    io.observe(sentinel);
  }
  // Passive fallback for environments that throttle the observer.
  const onScroll = () => {
    if (done) return;
    if (!loading && sentinel.getBoundingClientRect().top < window.innerHeight + 600) load();
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  // Leaving the page stops the pager for good — the observer disconnects and
  // the scroll listener comes off the window, so nothing of this view outlives
  // its grid.
  onPageCleanup(() => {
    window.removeEventListener('scroll', onScroll);
    if (io) io.disconnect();
  });
}

// ---------------------------------------------------------------- movies
//
// Films are a real shelf here, not a filter: `type=movie` is a catalogue-side
// property, so this is genuinely theatrical anime rather than one-long-episode
// specials. They open the ordinary title page and play through the ordinary
// source stack — gogoanime and the ani-cli source both carry films.

async function moviesView() {
  let html = '<div class="page">';
  html += `<div class="page-head"><div>
    <h1 class="page-title">Movies</h1>
    <p class="page-sub" id="movieSub">Anime films, ranked by popularity — every one plays like an episode.</p>
  </div></div>`;
  html += `<div class="grid" id="movieGrid">${Array.from({ length: 12 }, () => '<div class="skeleton sk-card"></div>').join('')}</div>`;
  html += '<div style="text-align:center;margin-top:26px"><button class="btn ghost" id="movieMore" hidden>Load more</button></div>';
  html += '<div id="movieSentinel" style="height:1px"></div></div>';
  $('#app').innerHTML = html;

  await paginateGrid({
    grid: $('#movieGrid'),
    more: $('#movieMore'),
    sentinel: $('#movieSentinel'),
    fetchPage: (page) => api(`/api/movies?page=${page}`),
    firstPage: (r) => {
      const sub = $('#movieSub');
      if (sub && !r.items.length) sub.textContent = 'The film catalogue is quiet right now — try again in a moment.';
    },
  });
}

// ---------------------------------------------------------------- studios
//
// The answer to "what did they make": one studio's or production house's whole
// filmography, best-rated first, in the same grid as every other shelf — the
// cards open the ordinary title page and play through the ordinary sources.

async function studioView(studioId) {
  if (!studioId) { location.hash = '#/'; return; }
  $('#app').innerHTML = `
  <div class="page">
    <div class="page-head"><div>
      <h1 class="page-title" id="studioName">Studio</h1>
      <p class="page-sub" id="studioSub">Loading the filmography…</p>
    </div></div>
    <div class="grid" id="studioGrid">${Array.from({ length: 12 }, () => '<div class="skeleton sk-card"></div>').join('')}</div>
    <div style="text-align:center;margin-top:26px"><button class="btn ghost" id="studioMore" hidden>Load more</button></div>
    <div id="studioSentinel" style="height:1px"></div>
  </div>`;

  await paginateGrid({
    grid: $('#studioGrid'),
    more: $('#studioMore'),
    sentinel: $('#studioSentinel'),
    fetchPage: (page) => api(`/api/studio/${encodeURIComponent(studioId)}?page=${page}`),
    firstPage: (r) => {
      const name = $('#studioName');
      const sub = $('#studioSub');
      const studio = r.studio || {};
      if (name && studio.name) name.textContent = studio.name;
      if (!sub) return;
      if (!(r.items || []).length) {
        sub.textContent = 'Nothing is indexed for this one yet.';
        return;
      }
      const kind = studio.isAnimationStudio === false ? 'Production house' : 'Animation studio';
      const favourites = studio.favourites
        ? ` · ${studio.favourites.toLocaleString()} favourites on AniList`
        : '';
      sub.textContent = `${kind} — everything it made, best rated first${favourites}`;
    },
  });
}

// ---------------------------------------------------------------- music
//
// Openings and endings, played as the theme video itself. Every track on this
// page is one <video> in the bar at the bottom: the list is the queue, so a
// click plays and "next" walks down what you can see. The bar lives inside the
// view — render() wipes #app on the way out — so nothing keeps playing offscreen.
//
// Four things share this machinery: Browse (the shelf and search), Saved (the
// songs you liked), Playlists, and one playlist open. All four hand the player a
// flat track list, so the queue, the bar and the shortcuts are written once and
// the views differ only in what they put in the list.

/** Browse | Saved | Playlists — the Music tab's own little nav. */
function musicTabs(active) {
  const tabs = [
    ['browse', '#/music', 'Browse'],
    ['saved', '#/music/saved', 'Saved'],
    ['playlists', '#/music/playlists', 'Playlists'],
  ];
  return `<div class="subtabs" role="tablist">${tabs
    .map(([key, href, label]) =>
      `<a role="tab" aria-selected="${active === key}" class="${active === key ? 'active' : ''}" href="${href}">${label}</a>`)
    .join('')}</div>`;
}

const isSongSaved = (id) => (state.songs || []).some((s) => String(s.id) === String(id));

/**
 * The menu behind a track's "add to playlist" button.
 *
 * Built on demand so it always reflects current playlists, and it has two
 * modes: the list of playlists (a ✓ marks the ones already holding this track),
 * and a one-field form for creating one. "New playlist…" had to be here rather
 * than on the Playlists page, because the moment you want a new playlist is the
 * moment you are looking at a song that does not fit any of yours.
 */
function trackMenuHtml(track, mode = 'list') {
  if (mode === 'new') {
    return `<div class="menu-row menu-stack">
      <input type="text" class="menu-input" data-newlist-input placeholder="Playlist name" maxlength="60" aria-label="New playlist name" />
      <button type="button" data-newlist-create>Create and add</button>
    </div>`;
  }
  const lists = state.playlists || [];
  return `${
    lists.length
      ? lists
          .map((p) => {
            const on = (p.tracks || []).some((t) => String(t.id) === String(track.id));
            return `<button type="button" data-addto="${esc(p.id)}" class="${on ? 'on' : ''}">${esc(p.name)}${on ? ' ✓' : ''}</button>`;
          })
          .join('')
      : '<div class="menu-note">No playlists yet</div>'
  }
  <button type="button" data-newlist>+ New playlist…</button>`;
}

/**
 * How a theme's episode range reads.
 *
 * AnimeThemes stores an OPEN-ENDED range for a show that is still airing: this
 * season's OP1 is literally `"1-"`, meaning "from episode 1". Printed raw that
 * looks like a truncated value — every theme of every airing show read as
 * `eps 1-`, which reads as a bug rather than as a fact. The missing end is
 * spelled out instead; a completed range keeps its plain `14-25` form.
 */
function themeRange(t) {
  const s = String((t && t.episodes) || '').trim();
  if (!s) return '';
  const open = s.match(/^(\d+)\s*[-–—]\s*$/);
  return open ? `from ep ${open[1]}` : `eps ${s}`;
}

/**
 * One track row.
 *
 * The play affordance is its own <button> rather than the row itself: a row
 * that is one big button cannot contain the save and playlist buttons, and
 * nesting them inside it is invalid — and in practice makes them unclickable in
 * some browsers.
 */
function trackRowHtml(t, i, opts = {}) {
  const anime = t.anime || {};
  const bits = [anime.name, [t.kind, themeRange(t)].filter(Boolean).join(' · ')].filter(Boolean);
  const saved = isSongSaved(t.id);
  return `<div class="track" data-i="${i}">
    <button type="button" class="track-hit" data-play="${i}" aria-label="Play ${esc(t.title)}">
      <span class="track-art">
        ${anime.poster ? `<img src="${esc(anime.poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : ''}
        <span class="track-art-play">${icon('play', 16)}</span>
      </span>
      <span class="track-body">
        <span class="track-title">${esc(t.title)}</span>
        <span class="track-sub">${esc([t.artist, ...bits].filter(Boolean).join(' · '))}</span>
      </span>
      <span class="track-tag">${esc(t.label || t.kind)}</span>
      <span class="track-span">${esc(t.video && t.video.resolution ? `${t.video.resolution}p` : '')}</span>
    </button>
    <span class="track-acts">
      ${opts.removable ? `<button type="button" class="tact" data-remove="${esc(t.id)}" title="Remove from this playlist" aria-label="Remove from this playlist">${icon('x', 15)}</button>` : ''}
      <button type="button" class="tact save${saved ? ' on' : ''}" data-save="${esc(t.id)}" aria-pressed="${saved}" title="${saved ? 'Saved' : 'Save song'}" aria-label="Save song">${icon(saved ? 'heartFull' : 'heart', 15)}</button>
      <span class="menu-wrap">
        <button type="button" class="tact" data-addmenu title="Add to a playlist" aria-label="Add to a playlist">${icon('plus', 15)}</button>
        <div class="menu hidden" data-menu></div>
      </span>
    </span>
  </div>`;
}

/**
 * Create a playlist, optionally dropping a track straight into it.
 *
 * One request, because "new playlist" and "put this song in it" is one action
 * to the person doing it — the alternative is an empty playlist you then have to
 * find and click into.
 */
async function createPlaylist(name, track) {
  try {
    const r = await api('/api/music/playlists', {
      method: 'POST',
      body: JSON.stringify({ name, track: track || undefined }),
    });
    state.playlists = r.playlists || [];
    toast(track ? `Added to “${r.playlist.name}”` : `Playlist “${r.playlist.name}” created`);
    return r.playlist;
  } catch (err) {
    toast(err.message || 'Could not create that playlist');
    return null;
  }
}

/** Add or remove one track from one playlist, keeping local state in step. */
async function toggleInPlaylist(playlistId, track) {
  const r = await api(`/api/music/playlists/${encodeURIComponent(playlistId)}/tracks`, {
    method: 'POST',
    body: JSON.stringify({ track }),
  }).catch(() => null);
  if (!r) return null;
  const i = (state.playlists || []).findIndex((p) => String(p.id) === String(playlistId));
  if (i >= 0) state.playlists[i] = r.playlist;
  toast(r.added ? `Added to “${r.playlist.name}”` : `Removed from “${r.playlist.name}”`);
  return r;
}

/** Save or unsave a song, then repaint every heart that shows it. */
async function toggleSong(track) {
  const r = await api('/api/music/saved', {
    method: 'POST',
    body: JSON.stringify({ track }),
  }).catch(() => null);
  if (!r) return null;
  state.songs = r.songs || [];
  const on = isSongSaved(track.id);
  const sel = `[data-save="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(String(track.id)) : String(track.id)}"]`;
  $$(sel).forEach((b) => {
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    b.title = on ? 'Saved' : 'Save song';
    // The glyph follows: filled when saved, outline when not.
    const svg = b.querySelector('svg');
    if (svg) svg.outerHTML = icon(on ? 'heartFull' : 'heart', 15);
  });
  toast(r.added ? 'Saved to your songs' : 'Removed from Saved');
  return r;
}

/**
 * The buttons inside one add-to-playlist menu.
 *
 * `getTrack()` supplies the track the menu was opened for, because the player
 * bar rebuilds its menu each time the playing track changes.
 */
function wireTrackMenu(menu, getTrack, onChanged) {
  menu.addEventListener('click', async (e) => {
    const addTo = e.target.closest('[data-addto]');
    if (addTo) {
      const track = getTrack();
      if (track) await toggleInPlaylist(addTo.dataset.addto, track);
      menu.classList.add('hidden');
      if (onChanged) onChanged();
      return;
    }
    const newBtn = e.target.closest('[data-newlist]');
    if (newBtn) {
      menu.innerHTML = trackMenuHtml(null, 'new');
      const input = menu.querySelector('[data-newlist-input]');
      if (input) input.focus();
      return;
    }
    const createBtn = e.target.closest('[data-newlist-create]');
    if (createBtn) {
      const input = menu.querySelector('[data-newlist-input]');
      const name = ((input && input.value) || '').trim();
      if (!name) {
        if (input) input.focus();
        return;
      }
      const track = getTrack();
      if (track) await createPlaylist(name, track);
      menu.classList.add('hidden');
      if (onChanged) onChanged();
    }
  });
}

/** Shut every open track menu. Bound to the document once, not per view. */
let musicMenuCloserBound = false;
/** The playlist delete-confirm strip is injected, so it needs delegation too. */
let musicPlaylistConfirmBound = false;

/**
 * Row-level actions for every track list: open the menu, add/remove, save, and
 * take a track out of the playlist being viewed. Delegated, so one listener
 * covers a list of any length — and the rows a repaint adds.
 */
function wireMusicRowActions(tracks, { playlistId = null } = {}) {
  const list = $('#trackList');
  if (!list) return;
  const trackFor = (el) => {
    const row = el.closest('.track');
    return row ? tracks[Number(row.dataset.i)] : null;
  };
  if (!musicMenuCloserBound) {
    musicMenuCloserBound = true;
    document.addEventListener('click', (e) => {
      if (e.target.closest('.menu-wrap')) return;
      $$('[data-menu]').forEach((m) => m.classList.add('hidden'));
    });
  }

  list.addEventListener('click', async (e) => {
    const closeMenus = () => $$('[data-menu]').forEach((m) => m.classList.add('hidden'));

    const addBtn = e.target.closest('[data-addmenu]');
    if (addBtn) {
      const menu = addBtn.closest('.menu-wrap').querySelector('[data-menu]');
      const track = trackFor(addBtn);
      closeMenus();
      menu.innerHTML = trackMenuHtml(track);
      menu.classList.remove('hidden');
      return;
    }
    const addTo = e.target.closest('[data-addto]');
    if (addTo) {
      const track = trackFor(addTo);
      if (track) await toggleInPlaylist(addTo.dataset.addto, track);
      closeMenus();
      return;
    }
    const newBtn = e.target.closest('[data-newlist]');
    if (newBtn) {
      const menu = newBtn.closest('[data-menu]');
      menu.innerHTML = trackMenuHtml(null, 'new');
      const input = menu.querySelector('[data-newlist-input]');
      if (input) input.focus();
      return;
    }
    const createBtn = e.target.closest('[data-newlist-create]');
    if (createBtn) {
      const menu = createBtn.closest('[data-menu]');
      const input = menu.querySelector('[data-newlist-input]');
      const name = ((input && input.value) || '').trim();
      if (!name) {
        if (input) input.focus();
        return;
      }
      const track = trackFor(createBtn);
      if (track) await createPlaylist(name, track);
      closeMenus();
      return;
    }
    const saveBtn = e.target.closest('[data-save]');
    if (saveBtn) {
      const track = trackFor(saveBtn);
      if (track) await toggleSong(track);
      return;
    }
    const rm = e.target.closest('[data-remove]');
    if (rm && playlistId) {
      const track = trackFor(rm);
      if (track) {
        await toggleInPlaylist(playlistId, track);
        // Repaint so the row actually leaves the list; the queue is this list.
        musicView('list', playlistId);
      }
    }
  });
}

/** One playlist as a card: a cover mosaic, the name, and its controls. */
function playlistCardHtml(p) {
  const tracks = p.tracks || [];
  const covers = tracks.map((t) => (t.anime && t.anime.poster) || '').filter(Boolean).slice(0, 4);
  return `<div class="pl-card" data-pl="${esc(p.id)}">
    <a class="pl-open" href="#/music/list/${esc(p.id)}">
      <span class="pl-mosaic">${
        covers.length
          ? covers.map((c) => `<img src="${esc(c)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`).join('')
          : `<span class="pl-mosaic-empty">${icon('music', 22)}</span>`
      }</span>
      <span class="pl-name">${esc(p.name)}</span>
      <span class="pl-meta">${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}</span>
    </a>
    <div class="pl-acts">
      <button type="button" class="tact" data-rename="${esc(p.id)}" title="Rename" aria-label="Rename playlist">${icon('pencil', 15)}</button>
      <button type="button" class="tact" data-delete="${esc(p.id)}" title="Delete playlist" aria-label="Delete playlist">${icon('trash', 15)}</button>
    </div>
    <form class="pl-rename hidden" data-renameform="${esc(p.id)}" autocomplete="off">
      <input type="text" value="${esc(p.name)}" maxlength="60" aria-label="Playlist name" />
      <button class="btn small" type="submit">Save</button>
    </form>
  </div>`;
}

function playlistsHtml() {
  const lists = state.playlists || [];
  let html = `<form class="music-search" id="plForm" autocomplete="off">
    ${icon('list', 17)}
    <input id="plName" type="text" placeholder="Name a new playlist…" maxlength="60" aria-label="New playlist name" />
    <button class="btn small" type="submit">Create</button>
  </form>`;
  html += sectionHead(
    'Your playlists',
    lists.length ? `${lists.length} ${lists.length === 1 ? 'list' : 'lists'}` : null,
    null,
    'list'
  );
  html += lists.length
    ? `<div class="pl-grid">${lists.map(playlistCardHtml).join('')}</div>`
    : emptyState(
        'list',
        'No playlists yet',
        'Name one above — or, the better way: hit ＋ on any track and skip straight to "New playlist".'
      );
  return html;
}

async function musicView(a, b, params) {
  const query = ((params && params.get('q')) || '').trim();
  const mode = a === 'saved' || a === 'playlists' || a === 'list' ? a : 'browse';

  // Saved songs and playlists load for every Music view, not just their own:
  // the heart on a row and the ＋ menu need both, so a view that skipped them
  // would render rows full of dead controls.
  const [saved, lists] = await Promise.all([
    api('/api/music/saved').catch(() => ({ songs: [] })),
    api('/api/music/playlists').catch(() => ({ playlists: [] })),
  ]);
  state.songs = saved.songs || [];
  state.playlists = lists.playlists || [];

  let tracks = [];
  let body = '';
  let removable = false;
  let playlist = null;

  if (mode === 'browse') {
    // "Picks for you" is asked for alongside the shelf, not before it: the
    // suggestion is the slow half (it costs metadata), and the tab's own rows
    // must not wait on it. A failed suggestion is simply no rows.
    const [data, picked] = await Promise.all([
      api(`/api/music${query ? `?q=${encodeURIComponent(query)}` : ''}`),
      // Bounded: a suggestion that has not arrived in nine seconds is not worth
      // making the Music tab wait for, and the server caches what it fetched.
      query ? Promise.resolve(null) : api('/api/music/picks', { timeout: 9000 }).catch(() => null),
    ]);
    const shelf = data.tracks || [];
    const pickRows = (picked && picked.rows) || [];
    // One queue for the whole page: the picks are numbered first and the shelf
    // continues from there, so the player's next/prev walk everything on screen
    // in the order it is drawn — which is what the row indices already mean.
    tracks = [];
    body += `<form class="music-search" id="musicForm" role="search" autocomplete="off">
      ${icon('search', 17)}
      <input id="musicInput" type="search" value="${esc(query)}" placeholder="Search a series — Attack on Titan, Jujutsu Kaisen…" aria-label="Search themes" enterkeyhint="search" />
      <button class="btn small" type="submit">Search</button>
    </form>`;
    for (const row of pickRows) {
      if (!row.tracks || !row.tracks.length) continue;
      body += sectionHead(row.genre, picked.mode === 'popular' ? 'popular right now' : 'for you', null, 'spark');
      const start = tracks.length;
      tracks.push(...row.tracks);
      body += `<div class="track-list">${row.tracks.map((t, i) => trackRowHtml(t, start + i)).join('')}</div>`;
    }
    // The queue is picks-then-shelf, in the order the page draws them.
    const shelfStart = tracks.length;
    tracks.push(...shelf);
    const heading = query
      ? `Themes for “${query}”`
      : pickRows.length
        ? data.mode === 'shelf'
          ? 'The rest of your shelf'
          : 'Popular series'
        : data.mode === 'shelf'
          ? 'Themes from your shelf'
          : 'Popular series';
    // The shelf is paged by series, and the count says so — "8 of 31 shows" is
    // the honest version of a list that stops and can be asked to continue,
    // where a bare "themes" implied the shelf had been fully read.
    const left = data.nextOffset == null ? 0 : data.total - data.nextOffset;
    const sub = query
      ? `${shelf.length} found`
      : data.total
        ? `${data.shown || shelf.length} of ${data.total} shows`
        : 'openings & endings';
    body += sectionHead(heading, sub, null, 'music');
    if (shelf.length) {
      body += `<div class="track-list" id="trackList">${shelf.map((t, i) => trackRowHtml(t, shelfStart + i)).join('')}</div>`;
      if (data.nextOffset != null) {
        body += `<button type="button" class="btn ghost music-more" id="musicMore" data-offset="${data.nextOffset}">
          ${icon('plus', 15)} Load more themes
          <span class="music-more-note">${left} ${left === 1 ? 'show' : 'shows'} left</span>
        </button>`;
      }
    } else if (query) {
      body += emptyState(
        'music',
        'No themes for that',
        'AnimeThemes indexes romaji titles, so “Shingeki no Kyojin” finds more than “Attack on Titan”. Try the other name.'
      );
    } else {
      body += emptyState(
        'music',
        'Nothing to play yet',
        'Watch a series or save it to My list and its openings show up here — or search for one above.'
      );
    }
  } else if (mode === 'saved') {
    tracks = state.songs;
    body += sectionHead('Saved songs', tracks.length ? `${tracks.length} saved` : null, null, 'heart');
    body += tracks.length
      ? `<div class="track-list" id="trackList">${tracks.map((t, i) => trackRowHtml(t, i)).join('')}</div>`
      : emptyState(
          'heart',
          'Nothing saved yet',
          'The heart on any track — or in the player bar — keeps a song here. Saved songs play straight from this list.'
        );
  } else if (mode === 'playlists') {
    body += playlistsHtml();
  } else {
    playlist = (state.playlists || []).find((p) => String(p.id) === String(b)) || null;
    if (!playlist) {
      body += emptyState('list', 'That playlist is gone', 'It may have been deleted on another device. Open Playlists to see what is left.');
    } else {
      tracks = playlist.tracks || [];
      removable = true;
      body += `<div class="pl-head">
        <a class="back-link" href="#/music/playlists">${icon('back', 15)} All playlists</a>
        ${sectionHead(playlist.name, tracks.length ? `${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}` : null, null, 'list')}
      </div>`;
      body += tracks.length
        ? `<div class="track-list" id="trackList">${tracks.map((t, i) => trackRowHtml(t, i, { removable })).join('')}</div>`
        : emptyState('music', 'This playlist is empty', 'Open Browse or Saved and use ＋ on a track to add it here.');
    }
  }

  let html = '<div class="page music-page">';
  html += `<div class="page-head"><div>
    <h1 class="page-title">Music</h1>
    <p class="page-sub">Opening and ending themes, straight from the AnimeThemes archive — the theme video, not a clip.</p>
  </div></div>`;
  html += musicTabs(mode);
  html += body;
  html += '</div>';

  const hasQueue = tracks.length > 0;
  html += `<div class="music-bar" id="musicBar" hidden>
    <div class="music-video"><video id="musicVideo" playsinline preload="metadata"></video></div>
    <div class="music-meta">
      <div class="music-now" id="musicNow">—</div>
      <div class="music-now-sub" id="musicNowSub"></div>
      <div class="music-seek">
        <span id="musicCur">0:00</span>
        <input type="range" id="musicSeek" min="0" max="1000" value="0" step="1" aria-label="Seek" />
        <span id="musicDur">0:00</span>
      </div>
    </div>
    <div class="music-controls">
      <button type="button" class="mctl" id="musicSave" aria-label="Save song" title="Save song">${icon('heartFull', 16)}</button>
      <span class="menu-wrap">
        <button type="button" class="mctl" id="musicAdd" aria-label="Add to a playlist" title="Add to a playlist">${icon('plus', 16)}</button>
        <div class="menu hidden" id="musicAddMenu"></div>
      </span>
      <button type="button" class="mctl" id="musicPrev" aria-label="Previous theme" title="Previous theme">${icon('prev', 16)}</button>
      <button type="button" class="mctl main" id="musicPlay" aria-label="Play" title="Play / pause">${icon('play', 18)}</button>
      <button type="button" class="mctl" id="musicNext" aria-label="Next theme" title="Next theme">${icon('next', 16)}</button>
      <span class="music-vol">
        <button type="button" class="mctl" id="musicMute" aria-label="Mute" title="Mute">${icon('audio', 16)}</button>
        <input type="range" id="musicVol" min="0" max="100" step="1" value="${Math.round((state.settings.muted ? 0 : Number(state.settings.volume) || 0) * 100)}" aria-label="Volume" title="Volume" />
      </span>
    </div>
  </div>`;
  $('#app').innerHTML = html;

  const form = $('#musicForm');
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const v = ($('#musicInput').value || '').trim();
      location.hash = v ? `#/music?q=${encodeURIComponent(v)}` : '#/music';
    });
  }
  const plForm = $('#plForm');
  if (plForm) {
    plForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      await createPlaylist(($('#plName').value || '').trim(), null);
      musicView('playlists');
    });
  }

  // Rename and delete live on the playlist cards, and both are small enough to
  // keep the page: renaming swaps in a one-field form, deleting asks once.
  $$('[data-renameform]').forEach((f) => {
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = (f.querySelector('input').value || '').trim();
      if (!name) return;
      await api(`/api/music/playlists/${encodeURIComponent(f.dataset.renameform)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      }).catch(() => {});
      toast('Playlist renamed');
      musicView('playlists');
    });
  });
  $$('[data-rename]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const card = btn.closest('.pl-card');
      const rf = card && card.querySelector('[data-renameform]');
      if (!rf) return;
      rf.classList.toggle('hidden');
      if (!rf.classList.contains('hidden')) rf.querySelector('input').focus();
    })
  );
  // Deleting a playlist asks on the card itself rather than in a native dialog:
  // a confirm() blocks the whole page (and the player with it), and this app has
  // no other modal to be consistent with. Two clicks, no new endpoint, and the
  // songs stay in Saved either way — only the list goes.
  $$('[data-delete]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const card = btn.closest('.pl-card');
      const acts = card.querySelector('.pl-acts');
      if (!acts) return;
      acts.innerHTML = `<button type="button" class="tact danger" data-delete-yes="${esc(btn.dataset.delete)}" title="Delete for good" aria-label="Confirm delete">${icon('check', 15)}</button>
        <button type="button" class="tact" data-delete-no title="Keep it" aria-label="Cancel">${icon('x', 15)}</button>`;
    })
  );
  // The confirm strip is *injected* into the card, so its buttons cannot be
  // bound when the view renders — the nodes they would be bound to are replaced
  // a moment later. Delegate from #app, which survives every re-render, and bind
  // once (this view is re-entered on each action).
  if (!musicPlaylistConfirmBound) {
    musicPlaylistConfirmBound = true;
    $('#app').addEventListener('click', async (e) => {
      if (e.target.closest('[data-delete-no]')) {
        musicView('playlists');
        return;
      }
      const yes = e.target.closest('[data-delete-yes]');
      if (!yes) return;
      const r = await api(`/api/music/playlists/${encodeURIComponent(yes.dataset.deleteYes)}`, {
        method: 'DELETE',
      }).catch(() => null);
      if (!r) return;
      state.playlists = r.playlists || [];
      toast('Playlist deleted — the songs are still in Saved');
      musicView('playlists');
    });
  }

  // Track rows: play, save, add-to-playlist, remove-from-playlist. The list is
  // rendered once per view, so one delegation here covers every row on screen —
  // including the ones a re-render adds.
  wireMusicRowActions(tracks, { playlistId: playlist && playlist.id });

  // ---- "Load more themes": the rest of the shelf, on request
  //
  // The rows are appended into the SAME array the player and the row actions
  // closed over, so `data-i` keeps indexing the right track and a queue that
  // grew by a page is playable end to end — next/prev simply walk further.
  const moreBtn = $('#musicMore');
  if (moreBtn) {
    moreBtn.addEventListener('click', async () => {
      const offset = Number(moreBtn.dataset.offset);
      const listEl = $('#trackList');
      if (!listEl || !Number.isFinite(offset)) return;
      moreBtn.disabled = true;
      const label = moreBtn.innerHTML;
      moreBtn.textContent = 'Loading…';
      try {
        const next = await api(`/api/music?offset=${offset}`);
        const fresh = next.tracks || [];
        const start = tracks.length;
        listEl.insertAdjacentHTML('beforeend', fresh.map((t, i) => trackRowHtml(t, start + i)).join(''));
        tracks.push(...fresh);
        if (next.nextOffset == null) {
          moreBtn.remove();
        } else {
          const left = next.total - next.nextOffset;
          moreBtn.dataset.offset = String(next.nextOffset);
          moreBtn.innerHTML = label.replace(/\d+\s+shows? left/, `${left} ${left === 1 ? 'show' : 'shows'} left`);
          moreBtn.disabled = false;
        }
        // The bar's own heart/＋ read the playing track, which did not change;
        // only the queue length did.
      } catch {
        moreBtn.innerHTML = label;
        moreBtn.disabled = false;
        toast('Could not fetch more themes just now.', null, 2800);
      }
    });
  }

  if (!hasQueue) return;

  // ---- the player bar
  const video = $('#musicVideo');
  const bar = $('#musicBar');
  const nowEl = $('#musicNow');
  const nowSub = $('#musicNowSub');
  const playBtn = $('#musicPlay');
  const muteBtn = $('#musicMute');
  const volEl = $('#musicVol');
  const saveBtn = $('#musicSave');
  const addBtn = $('#musicAdd');
  const addMenu = $('#musicAddMenu');
  const seek = $('#musicSeek');
  const curEl = $('#musicCur');
  const durEl = $('#musicDur');
  let index = -1;
  let saveTimer = null;

  // Same remembered volume and mute as the episode player: walking into this
  // page must not undo a setting you chose while watching. The slider is that
  // setting's second face — muted reads as 0, and dragging it up unmutes, so the
  // two controls can never disagree about what you hear.
  const vol = Number(state.settings.volume);
  video.volume = Number.isFinite(vol) && vol >= 0 && vol <= 1 ? vol : 1;
  video.muted = state.settings.muted === true;
  paintAudio();

  function paintAudio() {
    muteBtn.innerHTML = icon(video.muted ? 'mute' : 'audio', 16);
    muteBtn.classList.toggle('off', video.muted);
    muteBtn.setAttribute('aria-label', video.muted ? 'Unmute' : 'Mute');
    volEl.value = String(Math.round((video.muted ? 0 : video.volume) * 100));
  }
  function persistAudio() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveSettings({ volume: video.volume, muted: video.muted }), 400);
  }
  // Two bars for pause, the play triangle otherwise. The pause mark is the one
  // glyph the icon set does not carry, so it is drawn here rather than added as
  // a general icon nothing else would use.
  const PAUSE_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>';
  function paintTransport() {
    playBtn.innerHTML = video.paused ? icon('play', 18) : PAUSE_ICON;
    playBtn.setAttribute('aria-label', video.paused ? 'Play' : 'Pause');
    $$('#trackList .track').forEach((el) => el.classList.toggle('playing', Number(el.dataset.i) === index));
  }
  /** The bar's own heart and ＋ follow whatever is playing. */
  function paintBarActions() {
    const t = tracks[index];
    const on = Boolean(t && isSongSaved(t.id));
    saveBtn.disabled = !t;
    addBtn.disabled = !t;
    saveBtn.classList.toggle('on', on);
    saveBtn.setAttribute('aria-pressed', String(on));
    saveBtn.title = on ? 'Saved' : 'Save song';
    saveBtn.setAttribute('aria-label', on ? 'Saved' : 'Save song');
    // The glyph fills with the state, like every other heart.
    const svg = saveBtn.querySelector('svg');
    if (svg) svg.outerHTML = icon(on ? 'heartFull' : 'heart', 16);
  }

  function play(i) {
    if (i < 0 || i >= tracks.length) return;
    index = i;
    const t = tracks[i];
    bar.hidden = false;
    nowEl.textContent = t.title;
    nowSub.textContent = [t.artist, t.anime && t.anime.name, [t.kind, themeRange(t)].filter(Boolean).join(' · ')]
      .filter(Boolean)
      .join(' · ');
    video.src = proxyUrl(t.video.url);
    video.play().catch(() => toast('This theme would not start — the audio may be blocked until you click play.', null, 2800));
    paintTransport();
    paintBarActions();
    addMenu.classList.add('hidden');
  }
  const step = (d) => {
    const next = index + d;
    if (next < 0) return;
    if (next >= tracks.length) { video.pause(); return; }
    play(next);
  };

  // The row is a container now, so playback hangs off the inner play button.
  $('#trackList').addEventListener('click', (e) => {
    const hit = e.target.closest('[data-play]');
    if (hit) play(Number(hit.dataset.play));
  });
  playBtn.addEventListener('click', () => (video.paused ? video.play().catch(() => {}) : video.pause()));
  $('#musicNext').addEventListener('click', () => step(1));
  $('#musicPrev').addEventListener('click', () => (video.currentTime > 4 ? (video.currentTime = 0) : step(-1)));
  muteBtn.addEventListener('click', () => {
    video.muted = !video.muted;
    if (video.muted) video.setAttribute('muted', '');
    else video.removeAttribute('muted');
    paintAudio();
    persistAudio();
  });
  volEl.addEventListener('input', () => {
    const v = Math.max(0, Math.min(1, Number(volEl.value) / 100));
    video.volume = v;
    if (v > 0 && video.muted) {
      video.muted = false;
      video.removeAttribute('muted');
    }
    paintAudio();
    persistAudio();
  });
  saveBtn.addEventListener('click', async () => {
    const t = tracks[index];
    if (!t) return;
    await toggleSong(t);
    paintBarActions();
  });
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const t = tracks[index];
    if (!t) return;
    const wasHidden = addMenu.classList.contains('hidden');
    $$('[data-menu]').forEach((m) => m.classList.add('hidden'));
    if (wasHidden) {
      addMenu.innerHTML = trackMenuHtml(t);
      addMenu.classList.remove('hidden');
    }
  });
  wireTrackMenu(addMenu, () => tracks[index], paintBarActions);
  seek.addEventListener('input', () => {
    if (Number.isFinite(video.duration) && video.duration > 0) video.currentTime = (Number(seek.value) / 1000) * video.duration;
  });
  video.addEventListener('play', paintTransport);
  video.addEventListener('pause', paintTransport);
  video.addEventListener('loadedmetadata', () => {
    durEl.textContent = fmtTime(video.duration);
    paintTransport();
  });
  video.addEventListener('timeupdate', () => {
    curEl.textContent = fmtTime(video.currentTime);
    if (Number.isFinite(video.duration) && video.duration > 0 && !seek.matches(':active')) {
      seek.value = String(Math.round((video.currentTime / video.duration) * 1000));
    }
  });
  // Any volume change repaints both the mute button and the slider, so the two
  // cannot drift apart (the keyboard shortcuts change volume behind them).
  video.addEventListener('volumechange', paintAudio);
  // The queue rolls on into the next theme, but stops cleanly at the end
  // instead of wrapping to the top — this is an album, not a loop.
  video.addEventListener('ended', () => step(1));
  video.addEventListener('error', () => toast('That theme could not be loaded from AnimeThemes.', null, 2600));

  bindPlayerKeys({
    ' ': () => (video.paused ? video.play().catch(() => {}) : video.pause()),
    k: () => (video.paused ? video.play().catch(() => {}) : video.pause()),
    ArrowRight: () => { video.currentTime = Math.min(video.duration || 0, video.currentTime + 10); },
    ArrowLeft: () => { video.currentTime = Math.max(0, video.currentTime - 10); },
    ArrowUp: () => { video.volume = Math.min(1, video.volume + 0.05); video.muted = false; persistAudio(); },
    ArrowDown: () => { video.volume = Math.max(0, video.volume - 0.05); persistAudio(); },
    m: () => { video.muted = !video.muted; paintAudio(); persistAudio(); },
    n: () => step(1),
    p: () => step(-1),
  });
}

// -------------------------------------------------------- list / history

async function favoritesView() {
  const [{ favorites }, lists] = await Promise.all([api('/api/favorites'), loadLists().then(() => state.lists)]);
  let html = '<div class="page">';
  html += `<div class="page-head"><div><h1 class="page-title">My list</h1><p class="page-sub">${favorites.length} saved title${favorites.length === 1 ? '' : 's'} — synced across every device on your network.</p></div></div>`;
  html += favorites.length
    ? `<div class="grid">${favorites.map((f) => cardHtml(f, { removable: true })).join('')}</div>`
    : emptyState('heart', 'Nothing saved yet', 'Tap the heart on any title page and it lands here.');
  // The viewer's own titled lists live on this page rather than in the nav: the
  // tab row scrolls enough already, and a list without My list next to it would
  // be an island.
  if (lists.length) {
    html += sectionHead('Your lists', null, null, 'list');
    html += `<div class="lists-strip">${lists.map((l) => `
      <a class="list-chip" href="#/list/${esc(l.id)}">
        <span class="list-chip-name">${esc(l.name)}</span>
        <small>${l.items.length}</small>
      </a>`).join('')}</div>`;
  }
  html += '</div>';
  $('#app').innerHTML = html;
  bindCards($('#app'));
  bindFavRemove($('#app'));
}

/** One titled list, as a wall of cards with the list's own controls. */
async function listView(listId) {
  await loadLists();
  const list = state.lists.find((l) => String(l.id) === String(listId));
  if (!list) {
    $('#app').innerHTML = `<div class="page">${emptyState('list', 'That list is gone', 'It may have been deleted on another device. My list shows what is left.')}</div>`;
    return;
  }
  let html = '<div class="page">';
  html += `<div class="page-head"><div><h1 class="page-title">${esc(list.name)}</h1><p class="page-sub">${list.items.length} title${list.items.length === 1 ? '' : 's'} in this list.</p></div>`;
  html += '<div class="head-acts">';
  html += `<a class="btn ghost small" href="#/favorites">${icon('back', 14)} My list</a>`;
  html += `<button class="btn ghost small" id="renameList">${icon('pencil', 14)} Rename</button>`;
  html += `<button class="btn ghost small" id="deleteList">${icon('trash', 14)} Delete</button>`;
  html += '</div></div>';
  html += list.items.length
    ? `<div class="grid">${list.items.map((it) => cardHtml({ ...it, id: it.malId }, { removable: true, href: `#/anime/${esc(it.malId)}` })).join('')}</div>`
    : emptyState('list', 'An empty list', 'Open a title and use Lists to file it here.');
  html += '</div>';
  $('#app').innerHTML = html;
  bindCards($('#app'));
  // The ✕ on a card here removes it from THIS list, not from My list.
  $$('.card-del[data-remove]', $('#app')).forEach((btn) =>
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await api(`/api/lists/${esc(listId)}/items`, { method: 'POST', body: JSON.stringify({ id: btn.dataset.remove }) });
      listView(listId);
    })
  );
  $('#renameList').addEventListener('click', () => {
    const name = prompt('Rename this list', list.name); // eslint-disable-line no-alert
    if (name && name.trim()) api(`/api/lists/${esc(listId)}`, { method: 'POST', body: JSON.stringify({ name: name.trim() }) }).then(() => listView(listId));
  });
  $('#deleteList').addEventListener('click', () => {
    api(`/api/lists/${esc(listId)}`, { method: 'DELETE' }).then(() => { location.hash = '#/favorites'; });
  });
}

async function historyView() {
  const { history } = await api('/api/history');
  let html = '<div class="page">';
  html += `<div class="page-head"><div><h1 class="page-title">History</h1><p class="page-sub">${history.length} title${history.length === 1 ? '' : 's'} watched — resume anywhere.</p></div>`;
  // Stats lives here rather than in the top nav: the tab row already scrolls,
  // and "your stats" is a view *of* the history, not a sibling of Home.
  html += '<div class="head-acts"><a class="btn ghost small" href="#/stats">Stats</a>';
  if (history.length) html += '<button class="btn ghost small" id="clearHist">Clear history</button>';
  html += '</div></div>';

  if (!history.length) {
    html += emptyState('clock', 'Nothing watched yet', 'Everything you play is tracked here with your exact position, so you can pick up mid-episode.');
  } else {
    html += '<div class="hist-list">';
    for (const h of history) {
      const pct = h.duration ? Math.min(100, Math.round((h.position / h.duration) * 100)) : 0;
      const prog = h.duration ? `${fmtTime(h.position)} of ${fmtTime(h.duration)}` : `at ${fmtTime(h.position)}`;
      const seen = Object.keys(h.watched || {}).length;
      const library = seen ? `${seen}${h.total ? ` of ${h.total}` : ''} watched` : '';
      // Resuming means the next episode you have not seen, not the last one you
      // finished — that was the whole point of tracking this.
      const target = h.nextEp || h.ep;
      html += `
      <div class="hist-item" data-href="#/watch/${esc(h.malId)}/${esc(target)}" tabindex="0">
        ${h.poster ? `<img src="${esc(h.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : '<img alt="" />'}
        <div class="hi">
          <div class="t">${esc(h.title)}</div>
          <div class="s">Episode ${esc(target)}${h.position > 10 && !h.nextEp ? ` · ${prog}` : ''}${h.position > 10 && h.nextEp ? ` · up next` : ''}${seen ? ` · ${library}` : ''}${h.finished ? ' · all episodes watched' : ''}${h.position <= 10 && !seen ? ` · watched ${esc(fmtDate(h.ts))}` : ''}</div>
          ${h.position > 10 && !h.nextEp ? `<div class="progress"><i style="width:${pct}%"></i></div>` : ''}
        </div>
        <button class="del" data-del="${esc(h.malId)}" title="Remove from history" aria-label="Remove from history">✕</button>
      </div>`;
    }
    html += '</div>';
  }
  html += '</div>';
  $('#app').innerHTML = html;

  $$('.hist-item').forEach((item) => {
    const go = () => { location.hash = item.dataset.href; };
    item.addEventListener('click', (e) => { if (!e.target.closest('[data-del]')) go(); });
    item.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  });
  $$('[data-del]').forEach((b) =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      await api(`/api/history/${b.dataset.del}`, { method: 'DELETE' });
      toast('Removed from history');
      historyView();
    })
  );
  const clearBtn = $('#clearHist');
  if (clearBtn) {
    clearBtn.addEventListener('click', async () => {
      if (!confirm('Clear all watch history?')) return;
      await api('/api/history', { method: 'DELETE' });
      historyView();
    });
  }
}

// ------------------------------------------------------------------ title

async function animeView(malId, _b, _c, seq, prefetched = null) {
  if (!malId) { location.hash = '#/'; return; }
  // A caller that already holds this title's payload (Undo) passes it back in,
  // so the progress repaint is a local render rather than a second catalogue
  // round trip. Every other entry point fetches as before.
  let data = prefetched || null;
  if (!data) {
    try {
      data = await api(`/api/anime/${malId}`);
    } catch (err) {
      if (seq != null && seq !== viewSeq) return; // the user moved on
      // A link, not a button with an inline onclick: the CSP forbids inline
      // handlers, so that button used to render and then do nothing.
      $('#app').innerHTML = `<div class="page">${errorBox('Could not load this title', err.message, '<a class="btn" href="#/">Back home</a>')}</div>`;
      return;
    }
  }
  // The metadata fetch can outlive the page: pressing Home (or clicking
  // another title) mid-request must not paint this title over the new page.
  if (seq != null && seq !== viewSeq) return;

  const info = data.info || {};
  const primary = englishTitle({
    titleEnglish: data.titles && data.titles.primary,
    title: info.title,
  });
  const alt = (data.titles && data.titles.alt) || '';
  const showOriginal = state.settings.preferEnglish === false;
  const langs = data.languages || { sub: true, dub: false };
  // The track that will actually play. The server falls back to the Japanese
  // track for a title with no dub; the page should not claim otherwise, so the
  // buttons, the episode list and the hint all speak for what really plays.
  const dubHere = effectiveLang(langs) === 'dub';
  const allEps = data.episodes || [];
  // Every title gets a season list: providers may return a full franchise graph,
  // while the safe fallback below still gives one selectable current season.
  const rawSeasons = Array.isArray(info.seasons) && info.seasons.length
    ? info.seasons
    : [{ id: malId, malId, title: primary, titleEnglish: primary, relation: 'Current', current: true, seasonNumber: 1 }];
  const seasons = [...rawSeasons].sort((a, b) => (a.seasonNumber || 999) - (b.seasonNumber || 999));
  const fav = isFav(malId);
  const dubCount = allEps.filter((e) => e.lang === 'dub').length;
  // Watch state for this title: which episodes are finished, where the viewer
  // actually is, and which episodes are already saved on this device.
  const watched = (data.history && data.history.watched) || {};
  const watchedCount = Object.keys(watched).length;
  // The episode number the shelf has saved for this title. Continue already
  // restores it; this marks it in the list so "where am I" is visible too.
  const currentEp = data.history && Number(data.history.ep) ? Number(data.history.ep) : null;
  const savedEps = new Set((data.offline || []).map(String));
  // Episodes already waiting in the pre-download queue, filled in by
  // queuedEpisodes() below. Its own set so the tiles can mark a distinct state
  // ("waiting", not "saved") without a second data source on the page.
  let queuedEps = new Set();
  // Filler/mixed episode numbers, when the stick has learned them (filler.js).
  // Missing tags are the normal case on first view, and change nothing.
  const fillerSet = new Set(((data.filler && data.filler.filler) || []).map(Number));
  const mixedSet = new Set(((data.filler && data.filler.mixed) || []).map(Number));
  const skipFiller = state.settings.skipFiller === true;
  const upNextEp = (() => {
    const hist = data.history;
    if (!hist) return 1;
    const total = allEps.length || hist.total || 0;
    const mid = hist.position > 30 && (!hist.duration || hist.position < hist.duration - 20)
      && !watched[String(Number(hist.ep))];
    if (mid) return Number(hist.ep);
    let c = Number(hist.ep) || 1;
    const limit = total || c + 1;
    // Steps over finished episodes, and — with "skip filler" on — over pure
    // filler as well. An episode that is *both* is skipped; a mixed one is not,
    // because half of it is the story.
    const blocked = (n) => Boolean(watched[String(n)]) || (skipFiller && fillerSet.has(n));
    while (blocked(c) && c < limit) c += 1;
    if (watched[String(c)] || (total && c > total)) return null;
    return c;
  })();
  const playTarget = upNextEp || (data.history ? Number(data.history.ep) || 1 : 1);
  const midEpisode = data.history && data.history.position > 30
    && (!data.history.duration || data.history.position < data.history.duration - 20)
    && !watched[String(Number(data.history.ep))];

  const meta = [
    info.year && `<span>Year <b>${esc(info.year)}</b></span>`,
    info.type && `<span>Type <b>${esc(info.type)}</b></span>`,
    info.episodes && `<span>Episodes <b>${esc(info.episodes)}</b></span>`,
    info.score && `<span class="score">★ <b>${esc(info.score)}</b></span>`,
    info.status && `<span>Status <b>${esc(info.status)}</b></span>`,
    info.studios && info.studios.length && `<span>Studio <b>${esc(info.studios[0])}</b></span>`,
  ].filter(Boolean).join('');

  let html = '<div class="page">';
  html += `
  <section class="hero">
    <div class="hero-poster">${info.poster ? `<img src="${esc(info.poster)}" alt="" referrerpolicy="no-referrer" />` : ''}</div>
    <div class="hero-body">
      <h1 class="hero-title">${esc(primary)}</h1>
      ${showOriginal && alt && alt !== primary ? `<div class="hero-alt"><span class="original-label">Original title</span> ${esc(alt)}</div>` : ''}
      <div class="meta-strip">${meta}</div>
      ${data.nextAiring && data.nextAiring.label ? `<div class="airs-line">${icon('clock', 14)} Episode ${esc(data.nextAiring.episode)} ${esc(data.nextAiring.label)}</div>` : ''}
      ${info.genres && info.genres.length ? `<div class="chips">${info.genres.map((g) => `<span class="chip plain">${esc(g)}</span>`).join('')}</div>` : ''}
      ${info.synopsis ? `<div class="synopsis" id="synopsis">
        <p class="hero-synopsis" id="synopsisText">${esc(info.synopsis)}</p>
        <button type="button" class="synopsis-toggle" id="synopsisToggle"
                aria-expanded="false" aria-controls="synopsisText" hidden></button>
      </div>` : ''}
      <div class="hero-actions">
        <a class="btn" id="playBtn" href="#/watch/${esc(malId)}/${esc(playTarget)}">${icon('play', 16)} ${data.history
          ? upNextEp
            ? (midEpisode ? `Resume episode ${esc(playTarget)}` : `Continue with episode ${esc(playTarget)}`)
            : 'Rewatch from episode 1'
          : 'Play episode 1'}</a>
        <button class="btn ghost ${fav ? 'active' : ''}" id="favBtn">${icon(fav ? 'heartFull' : 'heart', 16)} <span id="favLabel">${fav ? 'In My list' : 'My list'}</span></button>
        <span class="menu-wrap" id="listWrap">
          <button class="btn ghost" id="listBtn" aria-haspopup="true" aria-expanded="false">${icon('list', 16)} Lists ▾</button>
          <div class="menu hidden" id="listMenu"></div>
        </span>
        <span class="source-tag ${data.source ? 'ok' : 'bad'}"><span class="dot"></span>${
          data.source ? `${esc(data.source.label)}` : 'no source yet'
        }</span>
        ${info.hanimeSlug && info.externalUrl
          ? `<a class="btn ghost" href="${esc(info.externalUrl)}" target="_blank" rel="noopener noreferrer">${icon('arrow', 16)} Open on Hanime</a>`
          : ''}
      </div>
    </div>
  </section>`;

  // Franchise navigation stays on the title page so choosing another season
  // never loses the viewer's place in the catalogue. One dropdown holds every
  // season — a rail of round chips above the episode list was the same choice
  // wearing a second coat, and on a 40-season show it was a wall of circles.
  // Hanime entries are single videos, so a season picker with one option is
  // pure noise. Every other title keeps it, including single-season shows,
  // where it doubles as the series title.
  if (seasons.length > 1 || !info.hanimeSlug) html += `
  <section class="panel season-panel">
    <div class="panel-head">
      <h2 class="panel-title">${icon('layers')} Seasons</h2>
    </div>
    <label class="season-select-wrap" for="seasonSelect">
      <span class="season-select-label">${seasons.length > 1 ? 'All seasons' : 'This series'}</span>
      <select id="seasonSelect" class="season-select" aria-label="Choose anime season">
        ${seasons.map((season, i) => {
          const id = season.id ?? season.malId;
          const number = season.seasonNumber || i + 1;
          const label = englishTitle(season) || 'Untitled season';
          const relation = season.current ? 'Currently viewing' : season.relation || 'Related season';
          return `<option value="${esc(id)}" ${String(id) === String(malId) ? 'selected' : ''}>Season ${number} — ${esc(label)} · ${esc(relation)}</option>`;
        }).join('')}
      </select>
    </label>
  </section>`;

  // audio track panel — the headline feature on this page. Hanime only ships
  // the original track, so its title page skips a choice with one real option.
  if (!info.hanimeSlug) html += `
  <section class="panel">
    <div class="panel-head">
      <h2 class="panel-title">${icon('audio')} Audio track</h2>
      <span class="panel-hint">${
        langs.dub
          ? `${AUDIO_SUB_LABEL}, or the ${AUDIO_DUB_LABEL.toLowerCase()}${dubCount ? ` (${dubCount} dub episode${dubCount === 1 ? '' : 's'})` : ''}.`
          : `This title only has the Japanese track with English subtitles${isDub() ? ` — playing that instead of the ${AUDIO_DUB_LABEL.toLowerCase()}.` : '.'}`
      }</span>
    </div>
    <div class="ep-tools">
      <div class="seg" id="langSeg">
        <button data-lang="sub" title="${esc(AUDIO_SUB_LABEL)}" class="${dubHere ? '' : 'active'}">Japanese <span class="seg-note">with subtitles</span></button>
        <button data-lang="dub" title="${esc(AUDIO_DUB_LABEL)}" class="${dubHere ? 'active' : ''}" ${langs.dub ? '' : 'disabled'}>English <span class="seg-note">dub</span>${langs.dub ? '' : ' <span class="seg-note">Unavailable</span>'}</button>
      </div>
      <span class="panel-hint">Applies to playback everywhere in Yūgen.</span>
    </div>
  </section>`;

  html += `<div class="panel-head" style="margin-top:30px">
    <h2 class="panel-title">${icon('list')} Episodes <span class="panel-hint" id="epCount">${allEps.length} available</span></h2>
    ${watchedCount ? `<span class="panel-hint">${icon('check', 13)} ${watchedCount} watched${savedEps.size ? ` · ${savedEps.size} on this device` : ''}</span>` : savedEps.size ? `<span class="panel-hint">${icon('download', 13)} ${savedEps.size} on this device</span>` : ''}
    ${currentEp && (currentEp > 1 || watchedCount) ? `<span class="ep-progress">${icon('clock', 13)} On <b>episode ${esc(currentEp)}</b>
      <button type="button" class="btn ghost small" id="undoProgress" title="Take back the last finished episode and go back to it">${icon('back', 13)} Undo</button>
    </span>` : ''}
    ${allEps.length && !info.hanimeSlug ? `<span class="grow"></span><span class="menu-wrap" id="dlNextWrap">
      <button type="button" class="btn ghost small" id="dlNextBtn" title="Save the next few episodes for watching with no internet">${icon('download', 14)} <span id="dlNextLabel">Download next 5</span></button>
      <div class="menu hidden" id="dlNextMenu">
        <button data-n="3">Next 3 episodes</button>
        <button data-n="5">Next 5 episodes</button>
        <button data-n="10">Next 10 episodes</button>
      </div>
    </span>` : ''}
  </div>`;

  if (!allEps.length) {
    html += errorBox(
      'Episodes are unavailable for this title right now',
      data.sourceError || 'No source listed episodes for this title.',
      `<p class="panel-hint" style="margin-top:10px">This is per-title, not global — the live sources in the footer are still usable. Yūgen tried ${
        'every configured provider'
      } and none listed episodes for this show. Try another title, or switch the preferred source in the CLI.</p><code>${esc(data.sourceError || '')}</code>`
    );
  } else {
    // One control strip, not floating pills: the find field and the tiles
    // toggle share a single surface, one height and one focus ring, and on a
    // phone the strip folds into two full-width rows. Episode choice lives in
    // the tiles themselves — there is no jump-to dropdown here, because a
    // numbered picker beside a searchable grid of the same episodes is the
    // same choice twice.
    html += `
    <div class="ep-bar">
      <label class="ep-find">
        ${icon('search', 15)}
        <input class="ep-search" id="epFilter" type="search" placeholder="Find an episode by number or name" aria-label="Find episode" />
      </label>
      <button type="button" class="ep-toggle on" id="epToggle" aria-expanded="true">
        ${icon('grid', 15)}<span class="ep-toggle-text">Hide tiles</span>
      </button>
    </div>
    <div class="range-chips" id="epRanges" hidden></div>
    <div class="ep-grid" id="epGrid"></div>`;
  }
  html += '</div>';
  $('#app').innerHTML = html;

  setupSynopsisFold();

  // ---- undo the saved progress
  // Restore and undo are two halves of the same promise: the episode number is
  // remembered, and a mistaken advance can be taken back. Re-rendering is
  // enough here because the server's answer is the new truth for every label
  // on the page (the Continue button, the tile marks and this control).
  const undoProgressBtn = $('#undoProgress');
  if (undoProgressBtn) {
    undoProgressBtn.addEventListener('click', async () => {
      undoProgressBtn.disabled = true;
      try {
        const r = await api('/api/history/undo', { method: 'POST', body: JSON.stringify({ id: malId }) });
        // Undo is a disk write. Repaint from the payload already on screen
        // instead of re-fetching the title: making the progress marker wait on
        // a fresh catalogue and mapping round trip is what made it feel slow.
        if (r.entry) data.history = r.entry;
        toast(`Back to episode ${r.ep} — continue from there`);
        await animeView(malId, null, null, seq, data);
      } catch (err) {
        undoProgressBtn.disabled = false;
        toast(err.message || 'Nothing to undo yet', null, 4000);
      }
    });
  }

  // season navigation
  const seasonSelect = $('#seasonSelect');
  const openSeason = (id) => {
    if (id && String(id) !== String(malId)) location.hash = `#/anime/${id}`;
  };
  if (seasonSelect) seasonSelect.addEventListener('change', () => openSeason(seasonSelect.value));

  // audio segment
  $$('#langSeg button').forEach((b) =>
    b.addEventListener('click', async () => {
      if (b.disabled) return;
      await saveSettings({ lang: b.dataset.lang });
      toast(`Audio set to ${audioLabel(b.dataset.lang)}`);
      animeView(malId);
    })
  );

  const favBtn = $('#favBtn');
  favBtn.addEventListener('click', async () => {
    const added = await toggleFav(malId, primary, info.poster);
    favBtn.classList.toggle('active', added);
    // The heart itself fills: a state you can see, not just a tinted button.
    const svg = favBtn.querySelector('svg');
    if (svg) svg.outerHTML = icon(added ? 'heartFull' : 'heart', 16);
    $('#favLabel').textContent = added ? 'In My list' : 'My list';
  });

  // ---- the viewer's titled lists: check the ones holding this title, and
  // file it under a new one without leaving the page.
  const listBtn = $('#listBtn');
  const listMenu = $('#listMenu');
  const inList = (id) =>
    Boolean((state.lists.find((l) => String(l.id) === String(id)) || { items: [] }).items
      .some((it) => String(it.malId) === String(malId)));
  const paintListMenu = () => {
    listMenu.innerHTML = (state.lists.length
      ? state.lists.map((l) =>
          `<button type="button" data-list="${esc(l.id)}" class="${inList(l.id) ? 'on' : ''}">${icon(inList(l.id) ? 'check' : 'plus', 14)} ${esc(l.name)}</button>`
        ).join('')
      : '<div class="menu-note">No lists yet.</div>')
      + '<button type="button" data-newlist="1">New list…</button>';
  };
  if (listBtn && listMenu) {
    await loadLists();
    paintListMenu();
    listBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = listMenu.classList.contains('hidden');
      listMenu.classList.toggle('hidden', !opening);
      listBtn.setAttribute('aria-expanded', String(opening));
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#listWrap')) listMenu.classList.add('hidden');
    });
    listMenu.addEventListener('click', async (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.newlist) {
        listMenu.innerHTML = '<div class="menu-row menu-stack"><label class="login-label" for="newListName">Name the list</label><input id="newListName" class="acct-input" type="text" maxlength="60" placeholder="Continue watching, Comfort shows…" /></div><button type="button" class="btn small" id="newListGo">Create</button>';
        const input = $('#newListName');
        input.focus();
        const create = async () => {
          const name = (input.value || '').trim();
          if (!name) return;
          try {
            const r = await api('/api/lists', { method: 'POST', body: JSON.stringify({ name }) });
            state.lists = r.lists || state.lists;
            await api(`/api/lists/${esc(r.list.id)}/items`, { method: 'POST', body: JSON.stringify({ id: malId, title: primary, poster: info.poster }) });
            await loadLists();
            paintListMenu();
            toast(`Saved to “${name}”`);
          } catch (err) {
            toast(err.message || 'Could not create that list.');
          }
        };
        input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); create(); } });
        $('#newListGo').addEventListener('click', create);
        return;
      }
      try {
        const r = await api(`/api/lists/${esc(b.dataset.list)}/items`, {
          method: 'POST',
          body: JSON.stringify({ id: malId, title: primary, poster: info.poster }),
        });
        await loadLists();
        paintListMenu();
        toast(r.added ? 'Added to the list' : 'Removed from the list');
      } catch (err) {
        toast(err.message || 'Could not update the list.');
      }
    });
  }

  // episodes
  const grid = $('#epGrid');
  if (!grid) return;

  // MAL's own episode titles for this title, keyed "1", "2", …. The range
  // chips below are labeled from these when they exist. Reassignable: a
  // late-arriving name map replaces it so the page can relabel itself (see the
  // auto-fetch at the end of this view).
  let epTitles = data.episodeTitles || {};
  const RANGE = 50;
  const rangeLabel = (from, to) => {
    const first = epTitles[String(from)];
    if (!first) return `${from}–${to}`;
    const shown = first.length > 24 ? `${first.slice(0, 24)}…` : first;
    return `${from} - (${shown})`;
  };
  const isDubTrack = dubHere;
  // When a provider tags episodes per track, show the track that will play.
  let list = allEps;
  if (dubCount) {
    const filtered = allEps.filter((e) => (isDubTrack ? e.lang === 'dub' : e.lang !== 'dub'));
    list = filtered.length ? filtered : allEps;
  }

  let currentRange = 0;
  const ranges = Math.ceil(list.length / RANGE);
  const rangeWrap = $('#epRanges');
  const filterInput = $('#epFilter');

  // The tiles ARE the episode picker now, so they are open on every screen.
  // Folding them by default used to be safe because a dropdown stood beside
  // them; with that gone, a phone would open on a search box and no episodes.
  // The toggle survives as a "get these out of my way" control, not as the
  // only door to the list.
  const epToggle = $('#epToggle');
  const epToggleText = epToggle && epToggle.querySelector('.ep-toggle-text');
  let gridOpen = true;
  const paintGrid = () => {
    grid.hidden = !gridOpen;
    // The range chips page the tile grid, so they follow it: with the tiles
    // folded away there is nothing left for them to page.
    if (rangeWrap) rangeWrap.hidden = !gridOpen || !rangeWrap.children.length;
    if (epToggle) {
      if (epToggleText) epToggleText.textContent = gridOpen ? 'Hide tiles' : 'Show tiles';
      epToggle.classList.toggle('on', gridOpen);
      epToggle.setAttribute('aria-expanded', String(gridOpen));
    }
  };
  if (epToggle) epToggle.addEventListener('click', () => { gridOpen = !gridOpen; paintGrid(); });
  paintGrid();

  const draw = () => {
    const q = filterInput.value.trim();
    let slice = list;
    if (q) {
      // Match episode numbers *or* episode names — searching "puppet" finds
      // "The Puppet Master" even though its number is nowhere in the query.
      const ql = q.toLowerCase();
      slice = list.filter((e) => String(e.number).includes(q) || (epTitles[String(e.number)] || '').toLowerCase().includes(ql));
    } else if (ranges > 1) {
      slice = list.slice(currentRange * RANGE, (currentRange + 1) * RANGE);
    }
    const seen = list.filter((e) => watched[String(Number(e.number))]).length;
    const fillerCount = list.filter((e) => fillerSet.has(Number(e.number))).length;
    $('#epCount').textContent = `${list.length} available${isDubTrack && langs.dub ? ' · dub' : ''}${seen ? ` · ${seen} watched` : ''}${fillerCount ? ` · ${fillerCount} filler` : ''}`;
    grid.innerHTML = slice.length
      ? slice.map((e) => {
          const t = epTitles[String(e.number)] || '';
          const img = (data.episodeImages || {})[String(e.number)] || '';
          // The tile carries the number in bold on its own line, so the name is
          // not repeated behind a "1 - (…)" prefix — that format belongs where
          // number and title share one run of text: the player's picker and its
          // header line.
          const name = t ? `<span class="ep-name">${esc(t)}</span>` : '';
          const n = Number(e.number);
          const isSeen = Boolean(watched[String(n)]);
          const isSaved = savedEps.has(String(n));
          const isCurrent = currentEp != null && n === currentEp;
          const badge = isCurrent
            ? `<span class="ep-badge here" title="You are on this episode">${icon('play', 11)}</span>`
            : isSeen
              ? `<span class="ep-badge seen" title="Watched">${icon('check', 12)}</span>`
              : isSaved
                ? `<span class="ep-badge saved" title="Saved on this device">${icon('download', 12)}</span>`
                : queuedEps.has(String(n))
                  ? `<span class="ep-badge queued" title="Waiting to download">${icon('clock', 12)}</span>`
                  : '';
          // Filler marks. F is pure filler (skippable in a binge); M is mixed,
          // which is deliberately not skipped — half of it is the story.
          const fillBadge = fillerSet.has(n)
            ? '<span class="ep-filler" title="Filler episode — nothing from the manga">F</span>'
            : mixedSet.has(n)
              ? '<span class="ep-filler mixed" title="Mixed: half canon, half filler">M</span>'
              : '';
          return `<button class="ep ${img ? 'has-thumb' : ''} ${isSeen ? 'watched' : ''} ${isCurrent ? 'current' : ''} ${fillerSet.has(n) ? 'is-filler' : ''}" data-ep="${esc(e.number)}"${isCurrent ? ' aria-current="true"' : ''} ${t ? `title="${esc(t)}"` : ''}>${img ? `<img src="${esc(img)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : ''}${badge}${fillBadge}<b>${esc(e.number)}</b>${name}</button>`;
        }).join('')
      : '<div class="ep-note">No episode matches that number.</div>';
    $$('.ep', grid).forEach((b) =>
      b.addEventListener('click', () => { location.hash = `#/watch/${malId}/${b.dataset.ep}`; })
    );
  };

  // The range chips are labelled from the episode names, so they are rebuilt
  // too when those names arrive late — otherwise the tiles would gain titles
  // while the chips above them stayed anonymous.
  const paintRanges = () => {
    if (ranges <= 1) {
      rangeWrap.innerHTML = '';
      rangeWrap.hidden = true;
      return;
    }
    rangeWrap.innerHTML = Array.from({ length: ranges }, (_, i) => {
      const from = i * RANGE + 1;
      const to = Math.min(list.length, (i + 1) * RANGE);
      return `<button class="chip ${i === currentRange ? 'active' : ''}" data-range="${i}">${rangeLabel(from, to)}</button>`;
    }).join('');
    $$('.chip[data-range]', rangeWrap).forEach((c) =>
      c.addEventListener('click', () => {
        currentRange = +c.dataset.range;
        filterInput.value = '';
        $$('.chip[data-range]', rangeWrap).forEach((x) => x.classList.toggle('active', x === c));
        draw();
      })
    );
    rangeWrap.hidden = !gridOpen;
  };
  paintRanges();
  filterInput.addEventListener('input', () => {
    // Typing a filter is a request to see matches, so it un-folds the tiles —
    // otherwise the search looks broken on a phone, where they start folded.
    if (filterInput.value.trim() && !gridOpen) { gridOpen = true; paintGrid(); }
    draw();
  });
  draw();

  // The queue is device-wide, so a title page opened *after* the queue was
  // filled somewhere else should still say which episodes are waiting. A failed
  // read leaves every tile unmarked, which is the honest default.
  const refreshQueued = () =>
    queuedEpisodes(malId)
      .then((waiting) => { queuedEps = waiting; draw(); })
      .catch(() => {});
  refreshQueued();

  // ---- pre-download: put the next few episodes in the queue in one go
  // "Download the next eight" is the actual stick workflow: fill the queue from
  // the title page, then leave it. Only episodes that are not watched or already
  // saved are offered, so the count in the toast is work that will really happen.
  const dlNextBtn = $('#dlNextBtn');
  const dlNextMenu = $('#dlNextMenu');
  if (dlNextBtn && dlNextMenu) {
    dlNextBtn.addEventListener('click', (e) => { e.stopPropagation(); dlNextMenu.classList.toggle('hidden'); });
    document.addEventListener('click', (e) => { if (!e.target.closest('#dlNextWrap')) dlNextMenu.classList.add('hidden'); });
    $$('#dlNextMenu button').forEach((b) =>
      b.addEventListener('click', async () => {
        dlNextMenu.classList.add('hidden');
        const n = Number(b.dataset.n) || 5;
        const from = upNextEp || playTarget || 1;
        const picks = list
          .filter((ep) => Number(ep.number) >= from && !watched[String(Number(ep.number))] && !savedEps.has(String(Number(ep.number))))
          .slice(0, n);
        if (!picks.length) {
          toast('Nothing left to queue — every episode from here is watched or already saved');
          return;
        }
        dlNextBtn.disabled = true;
        try {
          const added = await queueEpisodes(
            picks.map((ep) => ({
              id: malId,
              ep: ep.number,
              title: primary,
              episodeTitle: epTitles[String(ep.number)] || '',
              poster: info.poster,
            })),
            // Queue the track that will actually play, height ceiling included:
            // the queue saves the same bytes the Download button would.
            { lang: effectiveLang(langs), height: Number(state.settings.downloadQuality) || 720 }
          );
          toast(added
            ? `Queued ${added} episode${added === 1 ? '' : 's'} — they save in the background`
            : 'Those episodes are already queued or saved');
          refreshQueued();
        } catch (err) {
          toast(`Could not queue downloads: ${err.message}`, null, 5000);
        } finally {
          dlNextBtn.disabled = false;
        }
      })
    );
  }

  // Episode names arrive last. `/api/anime` races the metadata backend against
  // a 3s timer so a slow upstream cannot stall the page — which means a title
  // opened during a hiccup used to render bare numbers with no way back except
  // a reload. Ask the (now cached) endpoint once more and relabel everything in
  // place: the tiles and the range chips. The player already did this; the
  // title page should too, because its episode list is the one people choose
  // from.
  const named = Object.keys(epTitles).length;
  if (named < list.length) {
    api(`/api/anime/${encodeURIComponent(malId)}`)
      .then((full) => {
        // Merge, never replace: the local map can already carry
        // provider-numbered names the metadata backend does not know about.
        const merged = { ...(full.episodeTitles || {}), ...epTitles };
        if (Object.keys(merged).length <= named) return;
        epTitles = merged;
        paintRanges();
        draw();
      })
      .catch(() => {});
  }

  // ---- live title refresh -------------------------------------------------
  // A page left open on a title should pick up a corrected synopsis, a new
  // episode count or a status change without a reload. The payload is
  // remembered so an identical answer repaints nothing, and a real change
  // re-runs the page with the scroll position put back, so nobody is thrown to
  // the top. One title is on screen at a time, so one remembered payload is
  // enough — and cheaper than hashing every title the shelf ever visited.
  const liveSeq = seq != null ? seq : viewSeq;
  animeLive = { id: String(malId), hash: JSON.stringify(data) };
  onLiveReload(async () => {
    if (liveSeq !== viewSeq) return;
    const fresh = await api(`/api/anime/${encodeURIComponent(malId)}`).catch(() => null);
    if (!fresh || liveSeq !== viewSeq) return;
    const next = JSON.stringify(fresh);
    if (animeLive && animeLive.id === String(malId) && next === animeLive.hash) return;
    const y = window.scrollY;
    await animeView(malId, null, null, liveSeq);
    window.scrollTo(0, y);
  });
}

// ---------------------------------------------------------------- search

// The result payload is small and the same words are often asked twice (the
// suggestion dropdown, then the results page, then Back). Keep the last few
// answers in the tab; the server has its own 15-minute catalogue cache, and a
// short browser HTTP cache sits underneath that.
const searchCache = new Map();
const SEARCH_CLIENT_TTL = 2 * 60 * 1000;
let searchAbort = null;

const searchCacheKey = (q) => `${state.account ? state.account.id : 'local'}:${String(q).toLowerCase()}`;

function searchSkeletonGrid(count = 10) {
  return Array.from({ length: count }, () => '<div class="skeleton sk-card"></div>').join('');
}

function paintSearchResults(items, error, q) {
  const grid = $('#searchGrid');
  if (!grid) return;
  const meta = $('#searchMeta');
  const stateBox = $('#searchState');
  grid.removeAttribute('aria-busy');
  if (!items.length) {
    grid.innerHTML = '';
    if (stateBox) {
      stateBox.innerHTML = emptyState(
        'search',
        error ? 'Search failed' : 'No results',
        error || `Nothing matched “${q}”. Try a shorter or alternate name.`
      );
    }
    if (meta) meta.textContent = '0 titles';
    return;
  }
  grid.innerHTML = items.map((it) => cardHtml(it)).join('');
  bindCards(grid);
  if (meta) meta.textContent = `${items.length} title${items.length === 1 ? '' : 's'} · ranked by relevance`;
}

async function searchView(_a, _b, params, seq) {
  const q = (params.get('q') || '').trim();
  if (!q) { location.hash = '#/'; return; }

  // A new query supersedes the last one: stop its request instead of letting
  // three metadata services finish work whose answer can no longer be painted.
  if (searchAbort) searchAbort.abort();
  const controller = new AbortController();
  searchAbort = controller;
  onPageCleanup(() => {
    controller.abort();
    if (searchAbort === controller) searchAbort = null;
  });

  const key = searchCacheKey(q);
  const cached = searchCache.get(key);
  const fresh = cached && Date.now() - cached.ts < SEARCH_CLIENT_TTL;
  const resultCount = fresh ? cached.items.length : null;
  const html = `<div class="page search-page">
    <div class="page-head">
      <div><h1 class="page-title">Results for “${esc(q)}”</h1>
      <p class="page-sub" id="searchMeta" aria-live="polite">${fresh ? `${resultCount} title${resultCount === 1 ? '' : 's'} · ranked by relevance` : 'Searching the catalogue…'}</p></div>
      ${fresh ? '<button class="btn ghost small" id="searchRefresh" type="button">Refresh</button>' : ''}
    </div>
    <div class="grid" id="searchGrid" aria-busy="${fresh ? 'false' : 'true'}">${fresh ? '' : searchSkeletonGrid()}</div>
    <div id="searchState"></div>
  </div>`;
  $('#app').innerHTML = html;

  const refresh = $('#searchRefresh');
  if (refresh) {
    refresh.addEventListener('click', () => {
      searchCache.delete(key);
      render();
    });
  }

  if (fresh) {
    paintSearchResults(cached.items, cached.error, q);
    return;
  }

  try {
    const data = await api(`/api/search?q=${encodeURIComponent(q)}`, { signal: controller.signal });
    if (seq != null && seq !== viewSeq) return; // user moved on mid-search
    const items = data.items || [];
    searchCache.set(key, { ts: Date.now(), items, error: data.error || '' });
    if (searchCache.size > 30) searchCache.delete(searchCache.keys().next().value);
    paintSearchResults(items, data.error, q);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    if (seq != null && seq !== viewSeq) return;
    paintSearchResults([], err.message, q);
  }
}

// ---------------------------------------------------------------- player

async function watchView(malId, epStr, params = {}, seq) {
  const ep = parseInt(epStr, 10);
  if (!malId || !ep) { location.hash = '#/'; return; }
  // Sources already tried for THIS episode view. There is no stream chooser in
  // the interface any more, but a failed stream still steps to the next source
  // on its own; the list is view-local so the next title starts fresh.
  let swapped = Array.isArray(params.skip) ? params.skip.map(String).filter(Boolean) : [];

  $('#app').innerHTML = `
  <div class="page player-shell">
    <div class="player-top">
      <button class="icon-btn" id="plBack" aria-label="Back to title">${icon('back', 17)}</button>
      <h1 id="plTitle">Episode ${esc(ep)}</h1>
      <label class="ep-picker" title="Jump to another episode">
        <span class="ep-picker-label">Episode</span>
        <select class="ep-select" id="plEpSelect" aria-label="Choose an episode"></select>
      </label>
      <span class="ep-label" id="plSub">Finding a source…</span>
      <span class="spacer"></span>
      <button class="icon-btn party-btn" id="plParty" aria-label="Watch party" title="Watch party">${icon('users', 17)}</button>
      <div class="seg" id="plLang">
        <button data-lang="sub" title="${esc(AUDIO_SUB_LABEL)}" class="${isDub() ? '' : 'active'}">Sub</button>
        <button data-lang="dub" title="${esc(AUDIO_DUB_LABEL)}" class="${isDub() ? 'active' : ''}">Dub</button>
      </div>
      <div class="menu-wrap" id="ccWrap" hidden>
        <button class="btn ghost small" id="ccBtn">${icon('captions', 14)} Subtitles ▾</button>
        <div class="menu hidden" id="ccMenu"></div>
      </div>
      <div class="menu-wrap" id="qWrap" hidden>
        <button class="btn ghost small" id="qBtn">Quality ▾</button>
        <div class="menu hidden" id="qMenu"></div>
      </div>
    </div>
    <div class="video-frame">
      <video id="video" controls autoplay playsinline webkit-playsinline></video>
      <!-- Phones refuse to autoplay with sound until the page has been touched,
           and some refuse even muted playback. Rather than leave a black
           rectangle, the player offers a tap target and starts silently. -->
      <button type="button" class="tap-play hidden" id="tapPlay">
        <span class="tap-play-icon" aria-hidden="true">\u25b6</span>
        <span>Tap to play</span>
      </button>
      <button type="button" class="tap-sound hidden" id="tapSound">${icon('audio', 14)} Tap for sound</button>
      <div class="player-msg" id="plMsg"><div class="inner">
        <div class="big" id="plMsgBig">Preparing your episode…</div>
        <div class="small" id="plMsgSmall"></div>
      </div></div>
    </div>
    <div class="player-bar">
      <button class="btn ghost" id="btnPrev">${icon('prev', 15)} Previous</button>
      <button class="btn ghost" id="btnUndo" title="Step the saved episode back and take back its finished mark">${icon('back', 15)} Undo</button>
      <button class="btn" id="btnNext">Next episode ${icon('next', 15)}</button>
      <span class="grow"></span>
      <button class="btn ghost" id="btnFav">${icon(isFav(malId) ? 'heartFull' : 'heart', 15)} <span id="plFavLabel">${isFav(malId) ? 'In My list' : 'My list'}</span></button>
      <button class="btn ghost" id="btnDownload">${icon('download', 15)} <span id="dlLabel">Download</span></button>
      <button class="btn ghost" id="btnWatched" title="Mark this episode as watched">${icon('check', 15)} <span id="watchLabel">Watched?</span></button>
      <div class="menu-wrap" id="playWrap">
        <button class="btn ghost" id="playBtn">${icon('sliders', 15)} Playback ▾</button>
        <div class="menu hidden" id="playMenu">
          <label class="menu-row"><input type="checkbox" id="chkAuto" /> Autoplay next episode</label>
          <label class="menu-row"><input type="checkbox" id="chkSkipFiller" /> Skip filler episodes in a binge</label>
          <label class="menu-row"><input type="checkbox" id="chkLightweight" /> Lightweight mode (less motion and background work)</label>
          <label class="menu-row menu-stack">
            <span>Download quality</span>
            <select id="dlQuality">
              <option value="1080">1080p — largest</option>
              <option value="720">720p — balanced</option>
              <option value="480">480p — smallest</option>
            </select>
          </label>
          <label class="menu-row menu-stack">
            <span>Subtitle size</span>
            <select id="subSize">
              <option value="80">Small</option>
              <option value="100">Medium</option>
              <option value="130">Large</option>
              <option value="170">Extra large</option>
            </select>
          </label>
          <label class="menu-row menu-stack">
            <span>Subtitle background</span>
            <select id="subBg">
              <option value="85">Solid</option>
              <option value="55">Dim</option>
              <option value="0">None</option>
            </select>
          </label>
          <label class="menu-row menu-stack">
            <span>Subtitle position</span>
            <select id="subPos">
              <option value="low">Bottom</option>
              <option value="mid">Higher</option>
              <option value="high">Highest</option>
            </select>
          </label>
          <div class="menu-note">Shortcuts: <b>space</b> play · <b>← →</b> seek · <b>f</b> fullscreen · <b>?</b> all</div>
        </div>
      </div>
    </div>
    <div class="player-meta" id="plMeta"></div>
    <div class="ep-rail" id="plEpRail" hidden></div>
    <div class="keys-panel hidden" id="keysPanel">
      <h3>${icon('bolt', 16)} Keyboard</h3>
      <dl>
        <dt>space / k</dt><dd>play or pause</dd>
        <dt>← / →</dt><dd>back 10s · forward 10s</dd>
        <dt>j / l</dt><dd>back 10s · forward 30s</dd>
        <dt>↑ / ↓</dt><dd>volume</dd>
        <dt>m</dt><dd>mute (remembered)</dd>
        <dt>f</dt><dd>fullscreen</dd>
        <dt>n / p</dt><dd>next · previous episode</dd>
        <dt>c</dt><dd>subtitles on or off</dd>
        <dt>?</dt><dd>this list &nbsp;·&nbsp; <b>esc</b> to close</dd>
      </dl>
    </div>
  </div>`;

  const video = $('#video');
  const msg = $('#plMsg');
  const msgBig = $('#plMsgBig');
  const msgSmall = $('#plMsgSmall');
  const setMsg = (big, small = '', err = false) => {
    msgBig.innerHTML = big;
    msgSmall.innerHTML = small;
    msgBig.classList.toggle('err', err);
    msg.classList.remove('hidden');
  };

  let data;
  try {
    data = await api('/api/play', {
      method: 'POST',
      body: JSON.stringify({ id: malId, ep, lang: state.settings.lang, skip: swapped }),
    });
  } catch (err) {
    if (seq != null && seq !== viewSeq) return; // user left the player mid-resolve
    // A phone whose saved key is no longer the server's key gets the pairing
    // instructions, not "no playable source" — they are completely different
    // problems and the old message sent people hunting for a broken stream.
    if (err.status === 401 || err.status === 403) {
      setMsg(
        'This device is not paired with Yūgen',
        'The access key saved in this browser is not the one the server is using now. On the computer running Yūgen, scan the QR code or open the full pairing link from the console — the link carries the key, and this browser will remember it.',
        true
      );
      return;
    }
    const detail = err.body || {};
    const blocked = (detail.blockedHosts || []).filter(
      (h) => h.reason === 'intercepted' || h.reason === 'dns' || h.reason === 'blocked'
    );
    // The attempts log and the blocked hostnames are deliberately not printed:
    // the server scrubs them, and which upstreams were tried is plumbing the
    // viewer cannot act on anyway.
    setMsg(
      'No playable source right now',
      [
        esc(err.message),
        blocked.length
          ? '<br><br><b>Blocked by this network</b><br><span class="panel-hint">A filter on this network is answering for this stream\'s hosts instead of the real server, so Yūgen cannot play it here. Try another network, or turn the filter off for this app.</span>'
          : '',
        detail.externalUrl
          ? `<div style="margin-top:16px"><a class="btn small" href="${esc(detail.externalUrl)}" target="_blank" rel="noopener noreferrer">Open on Hanime ↗</a><div class="panel-hint" style="margin-top:8px">The Hanime CDN could not be reached through this server. The title still opens on Hanime itself.</div></div>`
          : '<div style="margin-top:16px"><button class="btn small" id="tryNextSource">Try the next source</button></div>',
      ]
        .filter(Boolean)
        .join(''),
      true
    );
    const btn = $('#tryNextSource');
    if (btn) {
      btn.addEventListener('click', () => {
        // Walk the chain for this episode by skipping what already failed.
        // The preferred source is not rewritten — that choice stays put.
        const tried = Array.isArray(swapped) ? swapped.slice() : [];
        for (const name of (err.body && err.body.triedProviders) || []) {
          if (!tried.includes(name)) tried.push(name);
        }
        swapped = tried;
        toast('Trying the next source…');
        watchView(malId, ep, { skip: tried });
      });
    }
    return;
  }

  // The stream resolve can outlive the page: Home (or another episode) pressed
  // mid-request means this player no longer exists. Never paint over the new
  // route — and never touch its DOM.
  if (seq != null && seq !== viewSeq) return;

  const info = data.info || {};
  const title = (data.titles && data.titles.primary) || info.title || '';
  const episodes = data.episodes || [];
  const idx = episodes.findIndex((e) => Number(e.number) === Number(ep));
  const prevEp = idx > 0 ? episodes[idx - 1] : null;
  const nextEp = idx >= 0 && idx < episodes.length - 1 ? episodes[idx + 1] : null;
  // Watch state and what is saved on this device, so the episode list can mark
  // both and Next can skip what has already been seen.
  const watched = (data.history && data.history.watched) || {};
  const savedEps = new Set((data.offlineEps || []).map(String));
  // Filler tags for this title, when the stick has them. The player reads the
  // cache only — it must never wait on animefillerlist.com to start an episode.
  const fillerSet = new Set(((data.filler && data.filler.filler) || []).map(Number));
  const skipFiller = state.settings.skipFiller === true;
  const isEpWatched = (n) => Boolean(watched[String(Number(n) || 0)]);
  /** The provider's stream id for an episode number — the key resume positions
   *  and watched marks are written under. */
  const epIdOf = (n) => {
    if (data.episode && Number(data.episode.number) === Number(n)) return String(data.episode.id);
    const found = episodes.find((e) => Number(e.number) === Number(n));
    return found && found.id != null ? String(found.id) : String(n);
  };

  $('#plTitle').textContent = title;
  // Watch-party wiring: the leader's player reports, a follower's follows. The
  // context is set here because this is the first moment the episode, the title
  // and the <video> element are all known at once.
  wireLeaderSync(malId, ep, video, title);
  // The preview image tracks the chosen episode: the still published for this
  // number (AniList), falling back to the show's poster.
  const epStill = (data.episodeImages || {})[String(ep)];
  if (epStill || info.poster) video.poster = epStill || info.poster;
  // The header's "Episode 5 - (The Puppet Master)" line, in one place so a
  // late-arriving name can repaint it without rebuilding the page.
  const paintSub = (name) => {
    // Episode and audio track only — the backend behind the stream is not the
    // viewer's business (see lib/privacy.js).
    $('#plSub').textContent = `Episode ${ep}${name ? ` - (${name})` : ''} · ${audioLabel(data.lang)}`;
  };
  paintSub((data.episodeTitles || {})[String(ep)] || '');

  // Episode numbers live in a dropdown: one native picker on a phone instead of
  // a wall of buttons to scroll past, and a labelled jump-to on a desktop.
  const epSelect = $('#plEpSelect');
  let epTitlesAll = data.episodeTitles || {};
  // Two marks, one prefix: finished episodes and episodes saved on this device.
  const markEp = (n) => `${isEpWatched(n) ? '✓ ' : ''}${savedEps.has(String(Number(n))) ? '⇩ ' : ''}${fillerSet.has(Number(n)) ? 'F ' : ''}`;
  /** Rebuild the dropdown. Called again after a watched toggle or a late-arriving
   *  list of episode names, so the marks never go stale mid-episode. */
  function paintEpOptions() {
    if (!epSelect) return;
    if (!episodes.length) {
      epSelect.innerHTML = `<option>${esc(ep)}</option>`;
      epSelect.disabled = true;
      return;
    }
    epSelect.innerHTML = episodes
      .map((e) => {
        const name = epTitlesAll[String(e.number)] || '';
        return `<option value="${esc(e.number)}"${Number(e.number) === Number(ep) ? ' selected' : ''}>${markEp(e.number)}${esc(e.number)}${name ? ` - ${esc(name)}` : ''}</option>`;
      })
      .join('');
  }
  paintEpOptions();
  if (epSelect) {
    epSelect.addEventListener('change', () => {
      if (epSelect.value && Number(epSelect.value) !== Number(ep)) {
        location.hash = `#/watch/${malId}/${epSelect.value}`;
      }
    });
    // The play payload carries episode names only when the metadata backend
    // answered inside the player's short patience window. Rather than show bare
    // numbers for the whole episode, ask the (cached) title endpoint once and
    // relabel in place — "12 - (The Puppet Master)" is what makes a 60-episode
    // dropdown usable, and the header should gain the name too, since a name map
    // can also arrive partially filled and cover only some episodes.
    if (Object.keys(epTitlesAll).length < episodes.length) {
      api(`/api/anime/${encodeURIComponent(malId)}`)
        .then((full) => {
          const merged = { ...(full.episodeTitles || {}), ...epTitlesAll };
          if (Object.keys(merged).length <= Object.keys(epTitlesAll).length) return;
          epTitlesAll = merged;
          paintEpOptions();
          paintSub(epTitlesAll[String(ep)] || '');
        })
        .catch(() => {});
    }
  }
  $('#btnPrev').disabled = !prevEp;
  $('#btnNext').disabled = !nextEp;

  // ---- playback menu: the settings that change how an episode runs
  const playMenu = $('#playMenu');
  // The bar lives under the player, so it is usually somewhere near the bottom
  // of the window and a list that only opens downward runs off the screen. Open
  // it toward whichever side has the room, and cap the height to the space that
  // is visible so the list scrolls inside the menu instead of past the window.
  const placePlayMenu = () => {
    const gap = 9;
    const btn = $('#playBtn').getBoundingClientRect();
    const below = window.innerHeight - btn.bottom - gap - 12;
    const above = btn.top - gap - 12;
    const openUp = below < 260 && above > below;
    playMenu.classList.toggle('open-up', openUp);
    const room = Math.min(window.innerHeight * 0.46, openUp ? above : below);
    playMenu.style.maxHeight = `${Math.round(Math.max(150, room))}px`;
  };
  $('#playBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const show = playMenu.classList.contains('hidden');
    if (show) placePlayMenu();
    playMenu.classList.toggle('hidden', !show);
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#playWrap')) playMenu.classList.add('hidden'); });
  playMenuPlace = () => { if (!playMenu.classList.contains('hidden')) placePlayMenu(); };
  if (!playMenuResizeBound) {
    playMenuResizeBound = true;
    window.addEventListener('resize', () => { if (playMenuPlace) playMenuPlace(); });
  }
  $('#chkAuto').checked = state.settings.autoplay !== false;
  const lightweight = $('#chkLightweight');
  if (lightweight) {
    lightweight.checked = state.settings.lightweight === true;
    lightweight.addEventListener('change', () => {
      saveSettings({ lightweight: lightweight.checked });
      toast(lightweight.checked ? 'Lightweight mode on' : 'Full visuals restored');
    });
  }
  const dlQuality = $('#dlQuality');
  dlQuality.value = String(Number(state.settings.downloadQuality) || 720);
  $('#chkAuto').addEventListener('change', (e) => saveSettings({ autoplay: e.target.checked }));
  const chkFiller = $('#chkSkipFiller');
  if (chkFiller) {
    chkFiller.checked = state.settings.skipFiller === true;
    chkFiller.addEventListener('change', (e) => {
      saveSettings({ skipFiller: e.target.checked });
      toast(e.target.checked
        ? 'Next episode will step over filler (mixed episodes still play)'
        : 'Filler episodes will play normally again');
    });
  }
  dlQuality.addEventListener('change', () => saveSettings({ downloadQuality: Number(dlQuality.value) || 720 }));
  // Caption look lives in subtitles.js: the three selects and the CSS variables
  // they drive are that file's whole job.
  bindSubtitleStyle(video);
  $('#btnFav').addEventListener('click', async () => {
    const added = await toggleFav(malId, title, info.poster);
    // The heart fills while the title is in My list, same as the title page.
    const favSvg = $('#btnFav svg');
    if (favSvg) favSvg.outerHTML = icon(added ? 'heartFull' : 'heart', 15);
    $('#plFavLabel').textContent = added ? 'In My list' : 'My list';
  });
  $('#plBack').addEventListener('click', () => { location.hash = `#/anime/${malId}`; });
  $('#plParty').addEventListener('click', openPartyPanel);
  $('#btnPrev').addEventListener('click', () => { if (prevEp) location.hash = `#/watch/${malId}/${prevEp.number}`; });
  // ---- watched, by hand
  // Auto-marking covers the common case (the credits rolled); this is the
  // correction for when it is wrong — started the wrong episode, fell asleep,
  // rewatched an arc — and it is what makes the checkmarks trustworthy.
  const watchBtn = $('#btnWatched');
  const watchLabel = $('#watchLabel');
  const paintWatched = () => {
    const on = isEpWatched(ep);
    watchLabel.textContent = on ? 'Watched' : 'Watched?';
    watchBtn.classList.toggle('active', on);
    watchBtn.title = on ? 'Watched — click to mark this episode unwatched' : 'Mark this episode as watched';
  };
  paintWatched();
  watchBtn.addEventListener('click', async () => {
    const next = !isEpWatched(ep);
    if (next) watched[String(Number(ep))] = { ts: Date.now() };
    else delete watched[String(Number(ep))];
    paintWatched();
    paintEpOptions();
    try {
      await api('/api/history/watched', {
        method: 'POST',
        body: JSON.stringify({ id: malId, ep, watched: next, episodeId: epIdOf(ep) }),
      });
      toast(next ? `Episode ${ep} marked watched` : `Episode ${ep} no longer marked watched`);
    } catch {
      toast('Could not save that right now');
    }
  });

  // ---- undo: take back the last finished episode
  // The automatic advance at the credits is convenient exactly until it is
  // wrong — fell asleep, started the wrong episode, someone else pressed next.
  // This moves the saved episode back and removes its finish mark, so the
  // title page's Continue lands where the viewer actually is.
  const undoBtn = $('#btnUndo');
  let autoNextTimer = null;
  if (undoBtn) {
    undoBtn.addEventListener('click', async () => {
      // "I did not mean to go on": stop a pending auto-advance before it can
      // replace the episode we are restoring.
      clearTimeout(autoNextTimer);
      undoBtn.disabled = true;
      try {
        const r = await api('/api/history/undo', { method: 'POST', body: JSON.stringify({ id: malId }) });
        // The server's finish map is the truth; copy it so the checkmarks here
        // agree with the episode the bookmark went back to.
        if (r.entry && r.entry.watched) {
          for (const key of Object.keys(watched)) delete watched[key];
          Object.assign(watched, r.entry.watched);
        }
        paintWatched();
        paintEpOptions();
        const target = Number(r.ep) || 0;
        if (target && target !== Number(ep)) {
          toast(r.removed
            ? `Back to episode ${target} — its finish was taken back`
            : `Back to episode ${target}`);
          location.hash = `#/watch/${malId}/${target}`;
          return;
        }
        toast(target && r.removed
          ? `Episode ${target} is no longer marked finished`
          : 'Nothing left to undo for this title');
        undoBtn.disabled = false;
      } catch (err) {
        undoBtn.disabled = false;
        toast(err.message || 'Nothing to undo yet', null, 4000);
      }
    });
  }

  // ---- next episode: the first one you have not seen
  // "Next" is the next number while you are going in order, and the next
  // *unwatched* one the moment you skip around — which is what makes finishing a
  // season and rolling into the next one work without hunting for your place.
  const firstUnwatchedAfter = (from) => {
    const after = episodes.filter((e) => Number(e.number) > Number(from));
    if (!skipFiller) return after.find((e) => !isEpWatched(e.number)) || after[0] || null;
    // Filler is skipped, but never at the cost of stranding the viewer: if the
    // tail of the list is filler, play it rather than nothing.
    return (
      after.find((e) => !isEpWatched(e.number) && !fillerSet.has(Number(e.number)))
      || after.find((e) => !fillerSet.has(Number(e.number)))
      || after[0]
      || null
    );
  };
  const upNext = nextEp ? (firstUnwatchedAfter(ep) || nextEp) : null;
  if (upNext && nextEp && Number(upNext.number) !== Number(nextEp.number)) {
    $('#btnNext').innerHTML = `${icon('next', 15)} Up next: EP ${esc(upNext.number)}`;
  }
  $('#btnNext').addEventListener('click', () => { if (upNext) location.hash = `#/watch/${malId}/${upNext.number}`; });
  $$('#plLang button').forEach((b) =>
    b.addEventListener('click', async () => {
      if (b.classList.contains('active')) return;
      await saveSettings({ lang: b.dataset.lang });
      // Tear down HLS, event listeners and pending position reports before the
      // new track replaces the player DOM; rerunning watchView alone strands
      // the previous media pipeline in the background.
      destroyPlayer();
      watchView(malId, ep, { skip: swapped }, viewSeq);
    })
  );
  if (data.langFallback) {
    toast(data.requestedLang === 'dub' ? `No ${AUDIO_DUB_LABEL} here — playing ${AUDIO_SUB_LABEL.toLowerCase()}` : 'Playing the only available track');
    // The switch was automatic, so the player's own track buttons have to agree
    // with it. Leaving "Dub" lit while the Japanese track plays is the thing
    // that made the fallback look like a mislabelled stream.
    $$('#plLang button').forEach((b) => b.classList.toggle('active', b.dataset.lang === data.lang));
  }

  $('#plMeta').innerHTML = [
    // Which backend is playing this is plumbing; the viewer only needs to know
    // that a source is live (see lib/privacy.js server-side).
    `<span>${icon('shield', 14)} Source: <b>${data.provider === 'offline' ? 'saved on this device' : 'online stream'}</b></span>`,
    `<span>${icon('audio', 14)} Audio: <b>${audioLabel(data.lang)}</b></span>`,
    data.viaFallback && data.offlineBackup
      ? `<span style="color:var(--warn)">${icon('download', 14)} Every online source had lost this episode — playing the copy saved on this stick</span>`
      : data.viaFallback
        ? `<span style="color:var(--warn)">${icon('layers', 14)} Your preferred stream could not play this episode — <b>a backup source is playing it</b> instead</span>`
        : '',
    data.stream && data.stream.embed
      ? `<span>${icon('info', 14)} Played in the <b>source's own player</b> — quality and resume controls live there</span>`
      : '',
    data.unverified
      ? `<span style="color:var(--warn)">${icon('info', 14)} Not verified on this network — if the player stays black, use <b>Try the next source</b> or the link above</span>`
      : '',
  ].filter(Boolean).join('');
  if (data.stream && data.stream.embed) {
    $('#plMeta').insertAdjacentHTML(
      'beforeend',
      `<a class="chip" href="${esc(data.stream.url)}" target="_blank" rel="noopener noreferrer">Open in source player ↗</a>`
    );
  }

  // Episode switcher rail: every episode with a still becomes a thumbnail
  // button. Picking one navigates to that episode — the player re-resolves
  // and its preview image updates to the new still.
  const epImages = data.episodeImages || {};
  const rail = $('#plEpRail');
  const railEntries = episodes
    .map((e) => ({ num: e.number, img: epImages[String(e.number)] || '' }))
    .filter((e) => e.img);
  if (railEntries.length) {
    rail.hidden = false;
    rail.innerHTML =
      `<div class="ep-rail-title">${icon('play', 14)} Episodes</div><div class="ep-rail-row">` +
      railEntries
        .map(
          (e) => `<button class="ep-thumb ${Number(e.num) === Number(ep) ? 'active' : ''}" data-ep="${esc(e.num)}" title="Episode ${esc(e.num)}">
            <img src="${esc(e.img)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
            <span>${esc(e.num)}</span>
          </button>`
        )
        .join('') +
      '</div>';
    $$('.ep-thumb', rail).forEach((b) =>
      b.addEventListener('click', () => {
        location.hash = `#/watch/${malId}/${b.dataset.ep}`;
      })
    );
  }

  const qWrap = $('#qWrap');
  const qMenu = $('#qMenu');
  $('#qBtn').addEventListener('click', (e) => { e.stopPropagation(); qMenu.classList.toggle('hidden'); });
  document.addEventListener('click', (e) => { if (!e.target.closest('#qWrap')) qMenu.classList.add('hidden'); });
  const ccWrap = $('#ccWrap');
  const ccMenu = $('#ccMenu');
  $('#ccBtn').addEventListener('click', (e) => { e.stopPropagation(); ccMenu.classList.toggle('hidden'); });
  document.addEventListener('click', (e) => { if (!e.target.closest('#ccWrap')) ccMenu.classList.add('hidden'); });

  /**
   * Attach the source's subtitle files to the video.
   *
   * A direct playlist can come with real WebVTT tracks (the ani-cli source
   * returns the whole language set for a show), and they are served from the
   * stream host, so every one is routed through the proxy like the video is.
   * English is switched on by default — the point of a subtitle track here is
   * watching a subtitled episode, not hunting for the menu.
   */
  const attachSubtitles = (tracks) => {
    const list = (tracks || []).filter((t) => t && t.url);
    if (!list.length) return;
    const english = (t) => /^(en|eng|english)/i.test(t.lang || t.label || '');
    const ordered = [...list].sort((a, b) => Number(english(b)) - Number(english(a)) || Number(b.default) - Number(a.default));
    const els = ordered.map((t, i) => {
      const el = document.createElement('track');
      el.kind = 'subtitles';
      el.label = t.label || t.lang || `Track ${i + 1}`;
      el.srclang = (t.lang || 'en').slice(0, 2).toLowerCase() || 'en';
      // A captured caption lives on this disk next to the video, so it is not
      // proxied (the proxy allowlist is for upstream CDNs and would refuse a
      // same-origin path). `local` is set by the server for offline tracks.
      el.src = t.local ? t.url : proxyUrl(t.url, data.stream.referer || '');
      if (i === 0) el.default = true;
      video.appendChild(el);
      return el;
    });
    const show = (index) => {
      for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = i === index ? 'showing' : 'disabled';
      }
      $$('#ccMenu button').forEach((b, i) => b.classList.toggle('on', i === index + 1));
      $('#ccBtn').innerHTML = `${icon('captions', 14)} ${index < 0 ? 'Subtitles ▾' : esc(ordered[index].label || 'Subtitles') + ' ▾'}`;
    };
    ccMenu.innerHTML = ['Off', ...ordered.map((t) => t.label || t.lang || 'Track')]
      .map((label, i) => `<button data-cc="${i - 1}">${esc(label)}</button>`)
      .join('');
    $$('#ccMenu button').forEach((b) =>
      b.addEventListener('click', () => {
        const idx = +b.dataset.cc;
        show(idx);
        // Remember the whole choice for later episodes and other devices — both
        // on/off and WHICH language, so picking a track other than the first
        // no longer quietly reverts to English next episode.
        saveSettings({
          subs: idx < 0 ? 'off' : 'on',
          subsLang: idx < 0 ? '' : (ordered[idx].srclang || ordered[idx].label || ''),
        });
        ccMenu.classList.add('hidden');
      })
    );
    ccWrap.hidden = false;
    // The saved preference picks the default: the language chosen last time if
    // this episode carries it, otherwise the first track (English first), and
    // off entirely for anyone who switched subtitles off before.
    const savedLang = String(state.settings.subsLang || '').trim().toLowerCase();
    const savedHit = savedLang
      ? ordered.findIndex((t) => String(t.srclang || '').toLowerCase() === savedLang || String(t.label || '').toLowerCase() === savedLang)
      : -1;
    const initial = state.settings.subs === 'off' ? -1 : savedHit >= 0 ? savedHit : 0;
    // Tracks load asynchronously; apply the default once it is ready.
    els[0].addEventListener('load', () => show(initial));
    setTimeout(() => show(initial), 400);
  };

  // ---- embedded player sources (third-party player page, no raw m3u8)
  if (data.stream && data.stream.embed) {
    msg.classList.add('hidden');
    video.style.display = 'none';
    qWrap.hidden = true;
    ccWrap.hidden = true;
    const frame = document.createElement('iframe');
    frame.className = 'embed-frame';
    frame.src = data.stream.url;
    frame.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
    frame.setAttribute('allowfullscreen', '');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('scrolling', 'no');
    video.parentElement.insertBefore(frame, msg);
    return;
  }

  // A saved episode is served from this same origin, so it must NOT be routed
  // through the stream proxy: the proxy allowlist is for upstream CDNs, and a
  // local path would be refused (correctly) as a loopback target.
  const streamUrl = data.stream.local
    ? data.stream.url
    : proxyUrl(data.stream.url, data.stream.referer || '');
  // Not every HLS source ends in `.m3u8`: Hanime hands out a signed
  // token path, so the server marks the stream instead of the player guessing
  // from a filename it does not have. Guessing wrong is not cosmetic — the
  // browser then receives a text playlist as a video file and refuses it.
  const isHls = Boolean(data.stream.hls) || /m3u8/i.test(data.stream.url);
  // Hanime hands over one complete playlist per resolution instead of a master
  // playlist, so its quality menu is built from these rather than hls.js levels
  // (which would show a single level). Other sources leave this empty and keep
  // the existing Auto/level menu.
  const qualityChoices = (Array.isArray(data.stream.variants) ? data.stream.variants : [])
    .filter((v) => v && v.url)
    .map((v) => ({ url: v.url, label: String(v.label || (v.height ? `${v.height}p` : 'Auto')) }));
  let currentQuality = qualityChoices.length ? String(data.stream.quality || qualityChoices[0].label) : '';

  // ---- audio: volume and mute are remembered, not reset every episode
  // Browsers restore neither, so a volume you set last night — or a mute you
  // turned on to watch quietly — would otherwise be gone by the next episode.
  const applyAudio = () => {
    const v = Number(state.settings.volume);
    if (Number.isFinite(v) && v >= 0 && v <= 1) video.volume = v;
    video.muted = state.settings.muted === true;
    // The *attribute* as well as the property: iOS decides whether an autoplay
    // attempt is allowed partly from the element's markup, and a muted
    // attribute is what lets a phone start the episode by itself.
    if (video.muted) video.setAttribute('muted', '');
    else video.removeAttribute('muted');
  };
  applyAudio();
  let audioSaveTimer = null;
  let temporaryAutoplayMute = false;
  video.addEventListener('volumechange', () => {
    clearTimeout(audioSaveTimer);
    // A browser-induced autoplay fallback is not a user preference. Keep it
    // temporary until the viewer turns sound on; native mute/unmute controls
    // still persist normally once the temporary state ends.
    if (temporaryAutoplayMute && video.muted) return;
    if (temporaryAutoplayMute && !video.muted) temporaryAutoplayMute = false;
    audioSaveTimer = setTimeout(() => saveSettings({ volume: video.volume, muted: video.muted }), 400);
  });
  // hls.js can replace media properties on attach. Do not undo a temporary
  // muted-autoplay fallback when reasserting the saved sound preference.
  setTimeout(() => { if (!temporaryAutoplayMute) applyAudio(); }, 400);

  // ---- resume position, per episode
  // Per episode, not per show: coming back to episode 3 after watching episode
  // 5 should return you to where *episode 3* was left. The title-level position
  // stays as the fallback for history written before this existed.
  const episodeKey = epIdOf(ep);
  const saved = (() => {
    const hist = data.history || null;
    if (!hist) return null;
    const per = hist.positions ? hist.positions[episodeKey] : null;
    // The episode number is part of the check: an old shelf may still carry a
    // title-level pointer whose `episodeId` was refreshed by a new play while
    // its position still belonged to the episode before it.
    if (per && typeof per.position === 'number' && (per.ep == null || Number(per.ep) === Number(ep))) return per;
    if (String(hist.episodeId) === episodeKey && Number(hist.ep) === Number(ep) && typeof hist.position === 'number') return hist;
    return null;
  })();
  const resumePos = saved && saved.position > 20 ? saved.position : 0;
  let resumed = false;
  const applyResume = () => {
    if (resumed || !resumePos) return;
    if (!video.duration || video.readyState < 1) return;
    resumed = true;
    // Landing 30 seconds before the credits is not a feature, it is a bug with
    // a friendly toast: start such an episode from the top instead.
    if (video.duration - resumePos < 30) return;
    video.currentTime = resumePos;
    toast(`Resumed from ${fmtTime(resumePos)}`);
  };

  // ---- starting playback
  // The `autoplay` attribute alone is not enough on a phone: iOS Safari and
  // Android Chrome both refuse media that starts with sound until the page has
  // been touched, and the failure is silent — a black player, a page that looks
  // broken. So playback is started explicitly, and if the browser refuses, it is
  // started *muted* (which they allow) with the sound offered back one tap away.
  const tapPlay = $('#tapPlay');
  const tapSound = $('#tapSound');
  const wantsSound = () => state.settings.muted !== true;
  let playing = false;
  const showTapPlay = () => {
    if (!tapPlay) return;
    const label = tapPlay.querySelector('span:last-child');
    if (label) label.textContent = 'Tap to play';
    tapPlay.classList.remove('hidden');
  };
  const showTapSound = () => tapSound && tapSound.classList.remove('hidden');
  const kick = async () => {
    if (playing) return;
    try {
      await video.play();
      playing = true;
      return;
    } catch {
      /* refused: fall through to the muted attempt */
    }
    const wanted = wantsSound();
    temporaryAutoplayMute = wanted;
    video.muted = true;
    video.setAttribute('muted', '');
    try {
      await video.play();
      playing = true;
      syncSoundPrompt();
    } catch {
      // Even muted playback needs a gesture here. Put the gesture on screen.
      video.muted = !wanted;
      if (!video.muted) video.removeAttribute('muted');
      showTapPlay();
    }
  };
  if (tapPlay) {
    tapPlay.addEventListener('click', async () => {
      tapPlay.classList.add('hidden');
      temporaryAutoplayMute = false;
      video.muted = !wantsSound();
      try {
        await video.play();
        playing = true;
        syncSoundPrompt();
      } catch {
        showTapPlay();
      }
    });
  }
  if (tapSound) {
    tapSound.addEventListener('click', () => {
      video.muted = false;
      video.removeAttribute('muted');
      tapSound.classList.add('hidden');
      saveSettings({ muted: false });
      toast('Sound on');
    });
  }
  const syncSoundPrompt = () => {
    if (!tapSound) return;
    // Autoplay's temporary mute is not a saved preference. Native controls,
    // keyboard shortcuts and our own button all converge here.
    tapSound.classList.toggle('hidden', !(playing && wantsSound() && video.muted));
    if (playing && !video.muted && state.settings.muted === true) saveSettings({ muted: false });
  };
  video.addEventListener('volumechange', syncSoundPrompt);
  video.addEventListener('playing', () => {
    playing = true;
    if (tapPlay) tapPlay.classList.add('hidden');
    syncSoundPrompt();
  });
  video.addEventListener('pause', () => {
    playing = false;
    if (tapSound) tapSound.classList.add('hidden');
  });
  // A stream that genuinely cannot be played should say so instead of sitting
  // on a black frame — on a phone this used to be indistinguishable from a
  // stalled network.
  video.addEventListener('error', () => {
    if (data && data.stream && data.stream.embed) return;
    setMsg(
      'This stream would not play',
      'The source gave us a file the browser rejected. Try the next episode, or open this one again from the title page.',
      true
    );
  });

  const reveal = () => {
    msg.classList.add('hidden');
    applyResume();
    kick();
  };
  // Metadata arrives at a different moment per engine (and for HLS after the
  // manifest resolves), so the seek is retried rather than attempted once into
  // a video element that is not ready yet — the reason a resume could silently
  // do nothing.
  video.addEventListener('loadedmetadata', applyResume);
  video.addEventListener('canplay', applyResume);
  if (resumePos) {
    let tries = 0;
    const resumeTimer = setInterval(() => {
      applyResume();
      if (resumed || ++tries > 20) clearInterval(resumeTimer);
    }, 700);
  }

  // hls.js is fetched here rather than at page load. It is normally already
  // warm (boot prefetches it while the browser is idle), so this rarely waits.
  if (isHls) {
    setMsg('Starting the player…', 'Loading the playback engine.');
    await loadHls().catch(() => {});
    if (seq != null && seq !== viewSeq) return; // the user moved on
  }

  if (isHls && window.Hls && Hls.isSupported()) {
    const hls = new Hls({
      enableWorker: true,
      maxBufferLength: 30,
      backBufferLength: 90,
      // The gate wants the access key on every stream request. The proxy puts
      // it into the URLs it rewrites, and this covers anything else hls.js
      // asks for directly.
      xhrSetup: (xhr) => {
      },
    });
    activeHls = hls; // render() destroys this when the user leaves the page

    // Switching a Hanime resolution means loading a different playlist while
    // keeping the place: the old buffer belongs to the old bitrate, and without
    // the seek the viewer would be thrown back to the start.
    const markQuality = () => {
      if (qualityChoices.length < 2) return;
      $$('#qMenu button').forEach((b) => b.classList.toggle('on', b.dataset.quality === currentQuality));
    };
    const applyQuality = (choice, { remember = true } = {}) => {
      if (!choice) return;
      const at = video.currentTime || 0;
      const wasPlaying = !video.paused && !video.ended;
      currentQuality = choice.label;
      if (remember) saveSettings({ streamQuality: choice.label });
      markQuality();
      hls.loadSource(proxyUrl(choice.url, data.stream.referer || ''));
      // Wait for real media before seeking: a currentTime set while the new
      // source is still parsing is discarded by the media element.
      let sought = false;
      const seek = () => {
        if (sought || video.readyState < 1) return;
        sought = true;
        video.removeEventListener('loadedmetadata', seek);
        video.removeEventListener('canplay', seek);
        if (at > 1) {
          try { video.currentTime = at; } catch { /* keep playing from the top */ }
        }
        if (wasPlaying) video.play().catch(() => {});
      };
      video.addEventListener('loadedmetadata', seek);
      video.addEventListener('canplay', seek);
      setTimeout(seek, 900);
      // The menu may be rebuilt by the manifest event before this runs; this
      // keeps the chosen label highlighted either way.
      setTimeout(markQuality, 0);
    };
    let qualityRestored = false;

    // Hanime's segment CDN is stricter than the playlist host. Two retries are
    // enough to ride out a blip; after that, show the external page instead of
    // leaving a black player that keeps retrying a blocked request.
    let networkRetries = 0;
    hls.loadSource(streamUrl);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      networkRetries = 0;
      reveal();
      qWrap.hidden = false;
      attachSubtitles(data.stream.tracks);
      if (qualityChoices.length > 1) {
        qMenu.innerHTML = qualityChoices
          .map((v) => `<button data-quality="${esc(v.label)}">${esc(v.label)}</button>`)
          .join('');
        $$('#qMenu button').forEach((b) =>
          b.addEventListener('click', () => {
            qMenu.classList.add('hidden');
            const choice = qualityChoices.find((v) => v.label === b.dataset.quality);
            if (!choice) return;
            if (choice.label === currentQuality) {
              markQuality();
              return;
            }
            applyQuality(choice);
          })
        );
        markQuality();
        // The resolution chosen last time follows the viewer to the next title.
        // Applied once, after the menu exists, so it cannot fight the label.
        if (!qualityRestored) {
          qualityRestored = true;
          const saved = String(state.settings.streamQuality || '');
          const remembered = qualityChoices.find((v) => v.label === saved);
          if (remembered && remembered.label !== currentQuality) {
            applyQuality(remembered, { remember: false });
          }
        }
      } else {
        qMenu.innerHTML = ['Auto', ...hls.levels.map((l) => (l.height ? `${l.height}p` : `${Math.round((l.bitrate || 0) / 1000)}k`))]
          .map((label, i) => `<button data-level="${i - 1}">${esc(label)}</button>`)
          .join('');
        $$('#qMenu button').forEach((b) =>
          b.addEventListener('click', () => {
            hls.currentLevel = +b.dataset.level;
            qMenu.classList.add('hidden');
            $$('#qMenu button').forEach((x) => x.classList.toggle('on', x === b));
          })
        );
        $('#qMenu button')?.classList.add('on');
      }
    });
    hls.on(Hls.Events.ERROR, (_ev, ev) => {
      if (!ev.fatal) return;
      if (ev.type === Hls.ErrorTypes.NETWORK_ERROR) {
        networkRetries += 1;
        if (networkRetries <= 2) {
          hls.startLoad();
          return;
        }
        if (data.info && data.info.hanimeSlug && data.info.externalUrl) {
          setMsg(
            'Hanime could not load here',
            `The video CDN is not reachable through this server. <a class="btn small" href="${esc(data.info.externalUrl)}" target="_blank" rel="noopener noreferrer">Open on Hanime ↗</a>`,
            true
          );
          return;
        }
        hls.startLoad();
      } else if (ev.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
      } else {
        setMsg('Playback error', 'The stream dropped out. Try the next episode or another source.', true);
      }
    });
  } else {
    video.src = streamUrl;
    video.addEventListener('loadedmetadata', reveal);
    attachSubtitles(data.stream.tracks);
  }

  // ---- resume + history
  let lastSave = 0;
  const report = (position, duration, opts = {}) => {
    return api('/api/history/progress', {
      method: 'POST',
      keepalive: opts.keepalive === true,
      body: JSON.stringify({
        id: malId,
        ep,
        episodeId: episodeKey,
        position: Math.floor(position || 0),
        duration: Math.floor(duration || 0),
        finished: opts.finished === true,
        // Which track is playing. The stats page splits sub from dub with it,
        // and it is the *effective* track (a dub request fell back to sub).
        lang: data.lang || state.settings.lang,
      }),
    }).catch(() => {});
  };

  video.addEventListener('timeupdate', () => {
    if (!video.duration || video.paused) return;
    const now = Date.now();
    if (now - lastSave < 5000) return;
    lastSave = now;
    report(video.currentTime, video.duration);
  });
  video.addEventListener('pause', () => { lastSave = 0; report(video.currentTime, video.duration); });
  // Seeking is the other moment a position changes for a reason the periodic
  // save can miss entirely (a short hop forward, then straight out of the page).
  video.addEventListener('seeked', () => { lastSave = 0; report(video.currentTime, video.duration); });
  // Closing the tab or locking the phone mid-episode: the last position is the
  // one that matters, so it goes out with the unload. An episode that already
  // ended stays finished — re-reporting its final position would turn "watched"
  // back into "five seconds left".
  window.addEventListener('pagehide', () => { if (!video.ended) report(video.currentTime, video.duration, { keepalive: true }); });
  // Leaving the episode any other way — Back, searching another title, choosing
  // a different show from the rows — flushes the exact position too, rather
  // than waiting for the next 5-second heartbeat that is never coming.
  playerTeardown = () => { if (!video.ended && video.duration) report(video.currentTime, video.duration); };
  // Assigned by the ended handler below; Undo cancels it so a pending advance
  // cannot overwrite the episode being restored. It is also cleared on any
  // route change, so Back during the one-second toast is not yanked forward.
  onPageCleanup(() => clearTimeout(autoNextTimer));
  video.addEventListener('ended', () => {
    // The credits rolled: the episode is finished, and the server records that
    // as a fact rather than leaving it to a position heuristic.
    report(0, video.duration, { finished: true });
    watched[String(Number(ep))] = { ts: Date.now() };
    paintWatched();
    paintEpOptions();
    if (upNext && state.settings.autoplay) {
      toast(`Up next: episode ${upNext.number}`);
      autoNextTimer = setTimeout(() => { location.hash = `#/watch/${malId}/${upNext.number}`; }, 1200);
    }
  });

  // ---- download: keep this episode on the stick
  // A download resolves the episode the way playing it does — same source,
  // same sub/dub — copies the playlist's segments beside it, and hands the
  // player a local playlist next time. No transcoding, so what is saved is
  // exactly what was being streamed.
  const dlBtn = $('#btnDownload');
  const dlLabel = $('#dlLabel');
  let dlPoll = null;
  const paintDownload = (entry, job) => {
    if (job && job.state === 'running') {
      const pct = job.total ? Math.min(99, Math.round((job.done / job.total) * 100)) : 0;
      dlLabel.textContent = `Saving ${pct}%`;
      dlBtn.disabled = true;
      dlBtn.title = `${job.done} of ${job.total || '…'} parts`;
      return;
    }
    dlBtn.disabled = false;
    if (entry || (job && job.state === 'done')) {
      dlLabel.textContent = 'On this device';
      dlBtn.title = 'Saved to this device — plays with no internet';
      return;
    }
    dlLabel.textContent = job && job.state === 'error' ? 'Download failed' : 'Download';
    dlBtn.title = job && job.state === 'error' ? job.error : 'Save this episode to this device';
  };
  const pollDownload = async () => {
    const r = await api('/api/offline').catch(() => null);
    if (!r || (seq != null && seq !== viewSeq)) return;
    const job = (r.jobs || []).find((j) => String(j.malId) === String(malId) && Number(j.ep) === Number(ep));
    paintDownload((r.items || []).find((i) => String(i.malId) === String(malId) && Number(i.ep) === Number(ep)), job);
    if (job && job.state === 'running') {
      dlPoll = setTimeout(pollDownload, 2000);
    } else if (job && job.state === 'done') {
      savedEps.add(String(Number(ep)));
      paintEpOptions();
      toast('Saved — this episode now plays without internet');
    } else if (job && job.state === 'error') {
      toast(`Download failed: ${job.error}`, null, 6000);
    }
  };
  // Only claim "on this device" when the copy on disk is the track being
  // watched: the dub can be streaming while the sub sits saved.
  const savedHere = data.offline && data.offline.lang === (data.lang || state.settings.lang) ? data.offline : null;
  paintDownload(savedHere, null);
  dlBtn.addEventListener('click', async () => {
    if (dlLabel.textContent === 'On this device') {
      toast('Already saved — remove it from Home → On this device');
      return;
    }
    dlBtn.disabled = true;
    dlLabel.textContent = 'Starting…';
    try {
      await api('/api/offline', {
        method: 'POST',
        body: JSON.stringify({ id: malId, ep, lang: data.lang || state.settings.lang, height: Number(state.settings.downloadQuality) || 720 }),
      });
      clearTimeout(dlPoll);
      pollDownload();
    } catch (err) {
      dlBtn.disabled = false;
      dlLabel.textContent = 'Download';
      toast(`Could not start the download: ${err.message}`, null, 5000);
    }
  });

  // ---- keyboard shortcuts
  // Bound per player view and torn down on navigation (destroyPlayer), so Home
  // never answers to `space` or `n`.
  const step = (delta) => {
    if (!Number.isFinite(video.duration)) return;
    video.currentTime = Math.max(0, Math.min(video.currentTime + delta, video.duration - 0.5));
    toast(`${delta > 0 ? '\u2192' : '\u2190'} ${Math.abs(delta)}s`, null, 1200);
  };
  const setVolume = (v) => {
    const next = Math.max(0, Math.min(1, Math.round(v * 100) / 100));
    video.volume = next;
    if (next > 0 && video.muted) {
      video.muted = false;
      video.removeAttribute('muted');
    }
    saveSettings({ volume: next, muted: video.muted });
    toast(`Volume ${Math.round(next * 100)}%`, null, 1200);
  };
  const toggleMute = () => {
    video.muted = !video.muted;
    if (video.muted) video.setAttribute('muted', '');
    else video.removeAttribute('muted');
    saveSettings({ muted: video.muted });
    toast(video.muted ? 'Muted — remembered for every episode' : 'Sound on', null, 1600);
  };
  const toggleFullscreen = () => {
    const frame = $('.video-frame');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (frame && frame.requestFullscreen) frame.requestFullscreen().catch(() => {});
  };
  const cycleSubtitles = () => {
    const tracks = video.textTracks ? [...video.textTracks] : [];
    if (!tracks.length) {
      toast('This source has no subtitle track', null, 2200);
      return;
    }
    const showing = tracks.findIndex((t) => t.mode === 'showing');
    const next = showing + 1 >= tracks.length ? -1 : showing + 1;
    tracks.forEach((t, i) => { t.mode = i === next ? 'showing' : 'disabled'; });
    $$('#ccMenu button').forEach((b, i) => b.classList.toggle('on', i === next + 1));
    if ($('#ccBtn')) {
      const label = next < 0 ? 'Subtitles \u25be' : `${tracks[next].label || 'Track'} \u25be`;
      $('#ccBtn').innerHTML = `${icon('captions', 14)} ${esc(label)}`;
    }
    saveSettings({ subs: next < 0 ? 'off' : 'on' });
    toast(next < 0 ? 'Subtitles off' : `Subtitles: ${tracks[next].label || `track ${next + 1}`}`, null, 1600);
  };
  const toggleKeys = () => $('#keysPanel').classList.toggle('hidden');
  bindPlayerKeys({
    ' ': () => { if (video.paused) video.play().catch(() => {}); else video.pause(); },
    k: () => { if (video.paused) video.play().catch(() => {}); else video.pause(); },
    ArrowLeft: () => step(-10),
    ArrowRight: () => step(10),
    j: () => step(-10),
    l: () => step(30),
    ArrowUp: () => setVolume(video.volume + 0.05),
    ArrowDown: () => setVolume(video.volume - 0.05),
    m: toggleMute,
    f: toggleFullscreen,
    n: () => { if (upNext) location.hash = `#/watch/${malId}/${upNext.number}`; },
    p: () => { if (prevEp) location.hash = `#/watch/${malId}/${prevEp.number}`; },
    c: cycleSubtitles,
    '?': toggleKeys,
    Escape: () => $('#keysPanel').classList.add('hidden'),
  }, { ownsArrows: true }); // this player IS the page: its arrows are the page's

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) report(video.currentTime, video.duration);
  });
}

// ----------------------------------------------------------- autocomplete

let suggestTimer = null;
let suggestSeq = 0; // only the newest keystroke may paint the dropdown
let suggestAbort = null; // the in-flight suggestion request, if any
// Set once the user arrow-navigates the dropdown; Enter then picks that item
// instead of opening the full results page.
state.suggestKbd = false;

/** Navigate to the results page. Same query twice must still re-run it. */
function submitSearch(input, box, close) {
  const q = input.value.trim();
  if (!q) return;
  const target = `#/search?q=${encodeURIComponent(q)}`;
  // Setting the same hash fires no hashchange event, so a second identical
  // search looked dead — the user had to click the bar again to see anything
  // happen. Detect the no-op and re-render explicitly.
  if (location.hash === target) {
    close();
    render();
  } else {
    location.hash = target;
  }
  input.blur();
}
const suggestCache = new Map(); // query -> items (this session's repeats are instant)

/**
 * One dropdown, two kinds of answer: the titles, then the studios that match.
 *
 * Titles lead because that is what a search box is usually for, and studios are
 * capped at three so a query that happens to be a studio name does not bury the
 * show of the same name underneath a list of companies.
 */
function mergeSuggestions(items, studios) {
  const out = items.slice(0, 6).map((it) => ({ ...it, kind: 'anime' }));
  for (const s of studios.slice(0, 3)) {
    out.push({ kind: 'studio', id: s.id, title: s.name, isAnimationStudio: s.isAnimationStudio, favourites: s.favourites });
  }
  return out;
}

function suggestStudioSub(s) {
  const kind = s.isAnimationStudio === false ? 'Production house' : 'Animation studio';
  const fav = s.favourites ? `${s.favourites.toLocaleString()} favourites` : '';
  return [kind, fav, 'see everything they made'].filter(Boolean).join(' · ');
}

/**
 * Title matches already on the current Home payload. This is the zero-network
 * first suggestion: popular/airing cards a viewer is looking at are exactly
 * what they are likely to type. The live catalogue replaces this list as soon
 * as the debounced request lands.
 */
function localSuggestions(q) {
  const data = homeCache.data;
  if (!data) return [];
  const needle = q.toLowerCase();
  const pool = [];
  for (const key of ['popular', 'airing', 'continuing', 'saved', 'recent']) {
    pool.push(...(data[key] || []));
  }
  for (const row of data.genres || []) pool.push(...(row.items || []));
  const seen = new Set();
  return pool
    .filter((it) => {
      if (!it) return false;
      const id = String(it.malId ?? it.id ?? '');
      if (!id || seen.has(id)) return false;
      const haystack = `${it.titleEnglish || ''} ${it.title || ''} ${englishTitle(it)}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
      seen.add(id);
      return true;
    })
    .slice(0, 6);
}

function setupSearch() {
  const input = $('#searchInput');
  const box = $('#suggest');
  const abortSuggest = () => {
    if (suggestAbort) { suggestAbort.abort(); suggestAbort = null; }
  };
  const close = () => {
    abortSuggest();
    box.classList.add('hidden');
    state.suggestItems = [];
    state.suggestIdx = 0;
  };

  input.addEventListener('input', () => {
    clearTimeout(suggestTimer);
    abortSuggest();
    const q = input.value.trim();
    if (q.length < 2) { close(); return; }
    // Repeats (fixing a typo, backspacing) answer from the page itself — no
    // debounce, no request. The server caches for 5 minutes on top of this.
    const cached = suggestCache.get(q.toLowerCase());
    if (cached) {
      state.suggestItems = cached;
      state.suggestIdx = 0;
      state.suggestKbd = false;
      renderSuggest(cached);
      return;
    }
    // Paint titles already on Home immediately, then let the live catalogue
    // replace them. The first suggestion no longer has to wait for the network.
    const quick = localSuggestions(q);
    if (quick.length) {
      state.suggestItems = quick;
      state.suggestIdx = 0;
      state.suggestKbd = false;
      renderSuggest(quick);
    }
    suggestTimer = setTimeout(async () => {
      const seq = ++suggestSeq;
      const controller = new AbortController();
      suggestAbort = controller;
      try {
        // Titles and studios come back together: a search box that answers
        // "MAPPA" with nothing but unrelated titles is answering the wrong
        // question. The studio half is a nicety, so its failure costs nothing.
        const [found, studios] = await Promise.all([
          api(`/api/search?q=${encodeURIComponent(q)}`, { signal: controller.signal }),
          api(`/api/studios?q=${encodeURIComponent(q)}`, { signal: controller.signal }).catch(() => ({ studios: [] })),
        ]);
        if (controller.signal.aborted || seq !== suggestSeq) return; // superseded
        const items = mergeSuggestions(found.items || [], studios.studios || []);
        suggestCache.set(q.toLowerCase(), items);
        if (suggestCache.size > 60) suggestCache.delete(suggestCache.keys().next().value);
        state.suggestItems = items;
        state.suggestIdx = 0;
        state.suggestKbd = false;
        renderSuggest(items);
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        close();
      } finally {
        if (suggestAbort === controller) suggestAbort = null;
      }
    }, 230);
  });

  function renderSuggest(items) {
    if (!items.length) { close(); return; }
    box.innerHTML = items
      .map((it, i) =>
        it.kind === 'studio'
          ? `
        <div class="suggest-item studio ${i === 0 ? 'sel' : ''}" data-i="${i}" role="option">
          <span class="suggest-ic" aria-hidden="true">${icon('users', 18)}</span>
          <div>
            <div class="t">${esc(it.title)}</div>
            <div class="m">${esc(suggestStudioSub(it))}</div>
          </div>
        </div>`
          : `
        <div class="suggest-item ${i === 0 ? 'sel' : ''}" data-i="${i}" role="option">
          ${it.poster ? `<img src="${esc(it.poster)}" alt="" referrerpolicy="no-referrer" />` : '<img alt="" />'}
          <div>
            <div class="t">${esc(englishTitle(it))}</div>
            <div class="m">${esc([it.type, it.year, it.score ? `★ ${it.score}` : ''].filter(Boolean).join(' · '))}</div>
          </div>
        </div>`
      )
      .join('');
    box.classList.remove('hidden');
    $$('.suggest-item', box).forEach((el) => {
      el.addEventListener('click', () => goTo(el.dataset.i));
      el.addEventListener('mousemove', () => {
        state.suggestIdx = +el.dataset.i;
        $$('.suggest-item', box).forEach((x) => x.classList.toggle('sel', x === el));
      });
    });
  }

  function goTo(i) {
    const it = state.suggestItems[i];
    if (!it) return;
    location.hash = it.kind === 'studio' ? `#/studio/${it.id}` : `#/anime/${it.id ?? it.malId}`;
    input.value = '';
    close();
  }

  // Form submission is the mainline path — Enter, the mobile Go/Search
  // button, and assistive-tech activation all land here.
  $('#searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.suggestKbd && box.classList.contains('hidden') === false && state.suggestItems.length) {
      goTo(state.suggestIdx);
      state.suggestKbd = false;
      return;
    }
    submitSearch(input, box, close);
  });

  input.addEventListener('keydown', (e) => {
    const open = !box.classList.contains('hidden') && state.suggestItems.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!open) return;
      e.preventDefault();
      const next = Math.min(Math.max(state.suggestIdx + (e.key === 'ArrowDown' ? 1 : -1), 0), state.suggestItems.length - 1);
      state.suggestIdx = next;
      state.suggestKbd = true; // only arrow navigation makes submit pick an item
      $$('.suggest-item', box).forEach((x, i) => x.classList.toggle('sel', i === next));
      $(`.suggest-item[data-i="${next}"]`, box)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Escape') {
      close();
    }
    // Enter needs no handling here: it submits the form, whose handler owns
    // the "results page vs picked suggestion" decision.
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== input) {
      e.preventDefault();
      input.focus();
    }
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.search-wrap')) close(); });
}

// ---------------------------------------------------------- header chrome

function syncChrome() {
  // The audio choice is no longer a bar-wide switch — it lives on the title
  // page's panel and in the player bar. Both paint their own active state when
  // they render, but a settings change made while one of them is on screen has
  // to be reflected there too, so this syncs whichever exists.
  $$('#plLang button, #langSeg button').forEach((b) =>
    b.classList.toggle('active', b.dataset.lang === state.settings.lang)
  );
}

// The tab row scrolls sideways rather than wrapping or squashing, which means
// two things have to be honest about it. The edge fade is only drawn on a side
// that actually has more to show (`can-left` / `can-right`), so a bar that fits
// looks like nothing special; and a vertical wheel scrolls the row, because a
// mouse without a horizontal wheel should not need to discover a trackpad swipe
// to reach the tabs past the edge. `render()` calls the returned sync after it
// moves the active tab, so the current section is scrolled into view on arrival.
let navScrollSync = null;

/**
 * The bar gets out of the way while you read a shelf.
 *
 * On a phone the header is three rows (~176px) pinned to the top of a ~700px
 * screen, which is about a whole row of covers spent on chrome nobody is using
 * mid-scroll. So scrolling down hides it and the first upward scroll brings it
 * back — the shape every streaming shelf uses, and the reason is always the
 * same: reading down is the common case, navigating is the rare one.
 *
 * Four things must NOT hide it, and each is a real case rather than a guard
 * for its own sake:
 *   • the top of the page, where the bar is genuinely wanted;
 *   • anything focused inside it (typing in search also opens the suggestion
 *     list, which hangs off the bar and would otherwise vanish mid-word);
 *   • the moment a tab is tapped — hash navigation can shuffle scroll position,
 *     and a bar that disappears as you tap it looks broken;
 *   • a page too short to scroll, where "down" only ever means an overscroll
 *     bounce.
 */
function setupSmartBar() {
  const bar = document.querySelector('.topbar');
  if (!bar) return;
  const TOP = 140;   // stay put above this: you are still at the top of the page
  const NUDGE = 8;   // px of travel before a direction counts, so a bounce cannot flicker
  let last = Math.max(0, window.scrollY);
  let holdUntil = 0; // the tap guard: a deliberate move keeps the bar put until this
  let queued = false;

  /**
   * Is the bar in use right now? Asked of the document rather than tracked with
   * focus/blur bookkeeping, because those events are exactly the thing that
   * goes out of sync — a filtered focusout mid-tab-through, or the browser
   * suppressing focus events while the window is unfocused, leaves a boolean
   * hold saying "in use" long after it isn't (or the reverse). activeElement is
   * the truth. The suggestion list hangs off the bar, so an open list counts
   * too: it must not slide away mid-word.
   */
  const busy = () => {
    if (bar.contains(document.activeElement)) return true;
    const s = $('#suggest');
    return Boolean(s && !s.classList.contains('hidden'));
  };

  const reveal = (holdMs = 0) => {
    if (holdMs) holdUntil = Math.max(holdUntil, Date.now() + holdMs);
    const y = Math.max(0, window.scrollY);
    bar.classList.remove('away');
    bar.classList.toggle('detached', y > TOP);
  };

  const paint = () => {
    queued = false;
    const y = Math.max(0, window.scrollY);
    const delta = y - last;
    // Below the nudge the movement is ignored — and `last` is left alone — so a
    // few pixels of travel accumulate instead of being thrown away.
    if (Math.abs(delta) < NUDGE) return;
    last = y;
    // A hold is never released by scrolling. It used to be, and that was wrong
    // in the one case the hold exists for: focusing the search box opens the
    // on-screen keyboard, which scrolls the viewport, which hid the very field
    // being typed into.
    const away = delta > 0 && y > TOP && !busy() && Date.now() >= holdUntil;
    bar.classList.toggle('away', away);
    bar.classList.toggle('detached', !away && y > TOP);
  };

  window.addEventListener(
    'scroll',
    () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(paint);
    },
    { passive: true }
  );

  // Reaching for the bar is a use of the bar: focusing a control brings it back
  // at once rather than waiting for the next scroll to notice.
  bar.addEventListener('focusin', () => { if (busy()) reveal(); });

  window.addEventListener('hashchange', () => {
    // A tapped tab is a deliberate move, not a scroll, and hash navigation can
    // shuffle the scroll position afterwards — so hold the bar put briefly.
    reveal(400);
    last = Math.max(0, window.scrollY);
  });

  reveal();
}

// ------------------------------------------------------------ remote control

/*
 * Remote-control (D-pad) navigation.
 *
 * A TV remote has four arrows, an OK, and a Back. That is the entire input
 * surface, and none of it is a mouse, so the app has to be drivable with focus
 * alone: arrows step to the nearest control in that direction, OK activates
 * whatever has focus (the browser already does that for real buttons and
 * links), and Back leaves the current view instead of the app.
 *
 * The move is GEOMETRIC, not document-order. DOM order and visual order
 * disagree the moment a shelf scrolls sideways or a layout folds into columns,
 * and "the next card" to a viewer means the one to the right on screen — not
 * the next one in the markup, which on a wrapped grid can be a whole row away.
 *
 * Nothing here activates until a remote key is actually seen: on a desktop the
 * layer stays out of the way and native Tab and arrow behaviour is untouched.
 * That is also why focus is only restored after a render once remote mode is
 * on — silently focusing the first card on a mouse click would be rude.
 */

const REMOTE_FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), video[controls], [tabindex]:not([tabindex="-1"])';

const REMOTE_DIRS = {
  ArrowLeft: { dx: -1, dy: 0 },
  ArrowRight: { dx: 1, dy: 0 },
  ArrowUp: { dx: 0, dy: -1 },
  ArrowDown: { dx: 0, dy: 1 },
};

/** Everything a remote can land on, in document order, that is really on screen. */
function remoteFocusables() {
  return $$(REMOTE_FOCUSABLE).filter((el) => {
    if (el.closest('.hidden, [hidden], [aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect();
    // A zero-sized control cannot be seen, so it cannot be landed on. This is
    // also what filters the tabs of a view that has not rendered yet. The
    // off-document test matters too: the "skip to content" link is moved to
    // left:-9999px rather than hidden, so it keeps a real size and would
    // otherwise be the first thing a remote lands on — invisibly.
    return r.width > 1 && r.height > 1 && r.right > 0 && r.bottom > 0;
  });
}

function remoteCentre(el) {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

/**
 * The nearest focusable strictly in `dir` from `from`.
 *
 * Distance is weighted: travel along the axis you pressed counts once, travel
 * across it counts twice. Pressing Down therefore prefers the card directly
 * below over a card two rows down that happens to be further to one side, and
 * pressing Right prefers the next card in this shelf over anything in the next
 * section — which is what makes a grid feel like a grid.
 */
function remoteNext(from, dir) {
  const list = remoteFocusables();
  if (!list.length) return null;
  const d = REMOTE_DIRS[dir];
  const origin = from && list.includes(from) ? remoteCentre(from) : null;
  if (!origin) {
    // Nothing focused yet. The first press should land in the content rather
    // than on the wordmark, and at the edge the arrow is pointing away from:
    // pressing Up as the first key has to arrive at the bottom, not the top.
    const app = $('#app');
    const content = app ? list.filter((el) => app.contains(el)) : [];
    const pool = content.length ? content : list;
    return d.dx < 0 || d.dy < 0 ? pool[pool.length - 1] : pool[0];
  }

  let best = null;
  let bestScore = Infinity;
  for (const el of list) {
    if (el === from) continue;
    const c = remoteCentre(el);
    const primary = (c.x - origin.x) * d.dx + (c.y - origin.y) * d.dy;
    // 4px of slack absorbs borders and 1px rounding without letting a control
    // count as "in that direction" when it is actually beside or behind you.
    if (primary <= 4) continue;
    const secondary = Math.abs(d.dx ? c.y - origin.y : c.x - origin.x);
    const score = primary + secondary * 2;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

let remoteRestoreFocus = null;

function setupRemoteNav() {
  let remoteMode = false;

  /**
   * Turn on "every focus is deliberate" styling.
   *
   * `:focus-visible` is the browser's guess about whether a ring is warranted,
   * and it is made from real user interaction. On a TV the move is made by this
   * handler and the focus after a render is restored by hand, so the guess is
   * often "no" and the viewer is left with no idea what is selected. Marking
   * the document takes the guess out of it.
   */
  const markRemote = () => {
    document.documentElement.classList.add('remote-focus');
  };

  const land = (el) => {
    if (!el) return false;
    el.focus({ preventScroll: true });
    // The browser only scrolls the viewport for a focus it initiates, so a card
    // the viewer arrows onto has to be brought into view by hand — and the
    // shelf it lives in scrolled sideways too (`inline`).
    if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  };

  /**
   * The video a transport key should drive: the music bar's when it is showing,
   * otherwise the episode player's. A remote's own play/next buttons send these
   * keys, and honouring them costs nothing.
   */
  const activeVideo = () => {
    const bar = $('#musicBar');
    if (bar && !bar.hidden && $('#musicVideo')) return $('#musicVideo');
    return $('#video') || $('.video-frame video');
  };

  const mediaKey = (key) => {
    if (key === 'MediaPlayPause') {
      const v = activeVideo();
      if (!v || !v.src) return false;
      if (v.paused) v.play().catch(() => {});
      else v.pause();
      return true;
    }
    const bar = $('#musicBar');
    const music = bar && !bar.hidden;
    const btn = music
      ? $(key === 'MediaTrackNext' ? '#musicNext' : '#musicPrev')
      : $(key === 'MediaTrackNext' ? '#btnNext' : '#btnPrev');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  };

  /**
   * Back: leave the view, not the app.
   *
   * Escape only counts when nothing else wants it — the search suggestion list
   * closes on Escape without marking the event handled, and swallowing that
   * would mean one press both closed the list and threw the viewer off the
   * page. Backspace is excluded inside text fields, or editing a search box
   * would navigate away on every delete.
   */
  const backKey = (key, el, isText) => {
    if (key === 'Backspace' && isText) return false;
    if (key === 'Escape') {
      const box = $('#suggest');
      if (box && !box.classList.contains('hidden')) return false;
    }
    const hash = location.hash || '#/';
    if (hash === '#/' || hash === '#') return true; // already home: let the device handle it
    if (window.history.length > 1) window.history.back();
    else location.hash = '#/';
    return true;
  };

  document.addEventListener('keydown', (e) => {
    // The page gets first refusal on every key: a player hotkey, an open
    // suggestion list or a native control that already claimed the press owns
    // it, and this layer must not fight it.
    if (e.defaultPrevented) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;

    const el = document.activeElement || document.body;
    const tag = String(el.tagName || '').toLowerCase();
    const isSelect = tag === 'select';
    const isRange = tag === 'input' && String(el.getAttribute('type') || '').toLowerCase() === 'range';
    const isText = tag === 'input' && !isRange;
    const videoEl = tag === 'video' ? el : null;

    if (e.key === 'MediaPlayPause' || e.key === 'MediaTrackNext' || e.key === 'MediaTrackPrevious') {
      if (!mediaKey(e.key)) return;
      remoteMode = true;
      markRemote();
      e.preventDefault();
      return;
    }

    if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'BrowserBack' || e.key === 'GoBack') {
      remoteMode = true;
      markRemote();
      if (backKey(e.key, el, isText || isSelect)) e.preventDefault();
      return;
    }

    const dir = REMOTE_DIRS[e.key] ? e.key : null;
    if (!dir) return;

    // Which control owns which arrow, in one place. Every rule here answers the
    // same question — how do you get OFF this control with a remote that has no
    // Tab — and the answer is always the axis the control does not use:
    //   textarea / contenteditable  a real vertical axis: keeps all four
    //   single-line input  left/right move the caret and up/down are free,
    //     which is what stops the search box being a dead end on a TV: a remote
    //     that lands in it and cannot climb out never reaches the results
    //   <select>  up/down change the option, left/right are free
    //   <input range>  left/right change the value, up/down are free
    //   <video controls>  left/right seek, up/down are free
    const vertical = dir === 'ArrowUp' || dir === 'ArrowDown';
    const multiline = Boolean(el && (el.isContentEditable || tag === 'textarea'));
    if (multiline) return;
    if (isText && !vertical) return;
    if (isSelect && vertical) return;
    if (isRange && !vertical) return;
    if (videoEl && !vertical) return;
    // Nothing focused on a page whose player IS the page (an episode): the
    // arrows are that player's shortcuts, and they were here first. This only
    // holds until a remote key is seen and only for the watch view — see the
    // note on `playerOwnsArrows`. In remote mode the arrows navigate, and the
    // timeline is reached by putting the selection on the video, which keeps
    // its own horizontal axis two lines up.
    if (
      !remoteMode &&
      playerOwnsArrows &&
      !videoEl &&
      !isSelect &&
      !isRange &&
      el === document.body &&
      playerKeyClaim &&
      playerKeyClaim(e)
    ) {
      return;
    }

    remoteMode = true;
    markRemote();
    e.preventDefault();
    land(remoteNext(el, dir));
  });

  remoteRestoreFocus = () => {
    if (!remoteMode) return;
    // render() replaces the whole view, which drops focus onto <body>. Leaving
    // it there would strand the viewer with nothing selected and no clue which
    // arrow does what, so land on the first control of the new view.
    if (document.activeElement && document.activeElement !== document.body) return;
    const app = $('#app');
    if (!app) return;
    land(remoteFocusables().find((x) => app.contains(x)));
  };
}

/**
 * Fold a long synopsis behind a Read more / Show less toggle.
 *
 * A MAL blurb runs to a couple of hundred words — enough to push Play, the
 * season picker and the entire episode list below the fold on a phone, which is
 * the part of a title page people actually came for. So the blurb is a few
 * lines by default and the whole thing is one press away.
 *
 * The toggle is only revealed when the text is genuinely clipped, and that is
 * MEASURED rather than guessed from a character count: the same blurb is four
 * lines on a desktop and nine on a phone, so any length rule would be wrong on
 * one of them. It is re-measured on resize for the same reason.
 */
let synopsisResizeBound = false;
let synopsisMeasure = null;
/* The playback menu measures itself against the window, so it has to be
   re-measured after a resize. Bound once, like the synopsis fold above: the
   player DOM is rebuilt on every episode, so a listener added per render would
   pile up on the detached menus of episodes past. */
let playMenuPlace = null;
let playMenuResizeBound = false;

function setupSynopsisFold() {
  const box = $('#synopsis');
  const text = $('#synopsisText');
  const btn = $('#synopsisToggle');
  if (!box || !text || !btn) return;
  const say = (open) => {
    btn.textContent = open ? 'Show less' : 'Read more';
    btn.setAttribute('aria-expanded', String(open));
  };
  const measure = () => {
    // While it is open the button must stay put: it is the only way back.
    if (box.classList.contains('open')) return;
    // The clamp is applied BEFORE measuring, and that order is the whole trick.
    // A paragraph that is not clamped never overflows itself, so scrollHeight
    // and clientHeight agree and nothing would ever read as clipped — the
    // first version of this asked whether the text was clipped without
    // clipping it and concluded, every time, that it was not. So: clamp, then
    // ask whether the clamp bit. It costs one forced layout on render and on
    // resize, which is nothing, and it is the only way to tell "four lines
    // exactly" apart from "four lines and a paragraph more".
    box.classList.add('clipped');
    const overflowing = text.scrollHeight > text.clientHeight + 2;
    // Short enough to fit: release the clamp and take the control away.
    if (!overflowing) box.classList.remove('clipped');
    btn.hidden = !overflowing;
  };
  say(false);
  btn.addEventListener('click', () => {
    const open = box.classList.toggle('open');
    say(open);
    if (open) btn.hidden = false;
    else measure();
    // Collapsing must not leave the reader halfway down the page.
    if (!open) box.scrollIntoView({ block: 'nearest' });
  });

  synopsisMeasure = measure;
  if (!synopsisResizeBound) {
    synopsisResizeBound = true;
    let queued = false;
    window.addEventListener('resize', () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; if (synopsisMeasure) synopsisMeasure(); });
    });
  }
  measure();
}

function setupNavScroll() {
  const nav = $('#tabs');
  if (!nav) return;
  const sync = () => {
    const max = nav.scrollWidth - nav.clientWidth;
    const at = nav.scrollLeft;
    nav.classList.toggle('can-left', at > 2);
    nav.classList.toggle('can-right', max > 2 && at < max - 2);
  };
  const revealActive = () => {
    sync();
    const active = nav.querySelector('a.active');
    // `inline: nearest` scrolls only when the tab is actually outside the row.
    if (active && active.scrollIntoView) active.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  };
  navScrollSync = revealActive;
  nav.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', () => { sync(); revealActive(); });
  nav.addEventListener(
    'wheel',
    (e) => {
      if (nav.scrollWidth <= nav.clientWidth) return;
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d) return;
      nav.scrollLeft += d;
      e.preventDefault();
    },
    { passive: false }
  );
  revealActive();
}

function setupChrome() {
  // Fill the nav glyphs from the one ICONS map. index.html carries only the
  // icon's *name*, so a glyph is defined (and edited) in exactly one place
  // rather than duplicated as inline SVG in the markup.
  $$('.nav-ic[data-icon]').forEach((el) => { el.innerHTML = icon(el.dataset.icon, 16); });
  paintAccountChip(); // empty until a session resolves; filled again afterwards
  setupSmartBar();
  setupRemoteNav();
  setupNavScroll();
  syncChrome();
}

// ----------------------------------------------------------- watch parties
//
// One leader drives; everybody else follows. The room's state lives on the server
// against the server's clock, so followers never have to trust each other's
// clocks — they ask "where should the playhead be right now" and seek if their
// own player is more than a couple of seconds away from the answer.

// Membership survives a reload (sessionStorage) so a refresh does not turn into
// "leave and rejoin" — but not a new tab, which is a new viewer as far as a party
// is concerned.
const PARTY_MEMBER_KEY = 'hianime.partyMember';
function partyMemberId() {
  let id = '';
  try { id = sessionStorage.getItem(PARTY_MEMBER_KEY) || ''; } catch { /* private mode */ }
  if (!id) {
    id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    try { sessionStorage.setItem(PARTY_MEMBER_KEY, id); } catch { /* private mode */ }
  }
  return id;
}

// A phone locks, a tab reloads, and being thrown out of a party by that would be
// the worst kind of bug: nobody would know why the video jumped away. The room
// and the member id are remembered for the tab's lifetime so a reload rejoins.
const PARTY_ROOM_KEY = 'hianime.partyRoom';
function rememberParty(p) {
  try {
    if (p) sessionStorage.setItem(PARTY_ROOM_KEY, JSON.stringify({ code: p.code, memberId: p.memberId }));
    else sessionStorage.removeItem(PARTY_ROOM_KEY);
  } catch { /* private mode: the party still works, it just ends on reload */ }
}
function recallParty() {
  try {
    const raw = sessionStorage.getItem(PARTY_ROOM_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Rejoin the room this tab was in, if it is still running. */
async function rejoinParty() {
  const past = recallParty();
  if (!past || !past.code) return;
  try {
    const r = await api(`/api/party/${encodeURIComponent(past.code)}/join`, {
      method: 'POST',
      body: JSON.stringify({ memberId: past.memberId, name: (state.account && state.account.username) || 'Someone' }),
    });
    state.party = {
      code: r.code,
      memberId: r.memberId,
      leaderId: r.leaderId,
      isLeader: Boolean(r.isLeader),
      members: r.members,
      state: r.state,
    };
    openPartyStream();
    paintPartyBar();
  } catch {
    // The party is over (or the code was from a previous session) — forget it
    // rather than retrying forever.
    rememberParty(null);
  }
}

// Set by watchView so the party code can see what is actually playing.
let partyContext = null;
let partyStream = null;

function closePartyStream() {
  if (partyStream) { try { partyStream.close(); } catch { /* already gone */ } partyStream = null; }
}

/** A one-line bar under the player: the code, who is here, and who is driving. */
function paintPartyBar() {
  const bar = $('#partyBar');
  const btn = $('#plParty');
  if (btn) btn.classList.toggle('active', Boolean(state.party));
  if (btn && state.party) btn.title = state.party.isLeader ? 'Watch party — you control playback' : 'Watch party — following the leader';
  if (!bar) return;
  const p = state.party;
  if (!p) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  const count = (p.members || []).length;
  const leader = (p.members || []).find((m) => m.id === p.leaderId);
  bar.innerHTML = `
    <button type="button" class="party-code" id="partyOpen" title="Watch party — open the room">
      ${icon('users', 14)}<b>${esc(p.code)}</b>
      <span class="party-count">${count} watching</span>
      <span class="party-role ${p.isLeader ? 'lead' : ''}">${p.isLeader ? 'You lead' : `Following ${esc(leader?.name || 'leader')}`}</span>
    </button>`;
  const open = $('#partyOpen');
  if (open) open.addEventListener('click', openPartyPanel);
}

function paintPartyPanel() {
  const members = $('#partyMembers');
  const role = $('#partyRoleText');
  const p = state.party;
  if (!members || !role || !p) return;
  role.textContent = p.isLeader
    ? 'You are the leader: your playback controls move the room.'
    : `Following ${((p.members || []).find((member) => member.id === p.leaderId) || {}).name || 'the leader'}; playback controls are locked while volume and subtitles remain local.`;
  members.innerHTML = (p.members || []).map((m) => `<li>
    <span class="party-member-name">${esc(m.name)}${m.id === p.memberId ? ' <em>(you)</em>' : ''}</span>
    ${m.id === p.leaderId ? '<span class="chip plain">Leader</span>' : ''}
    ${p.isLeader && m.id !== p.memberId ? `<button class="btn ghost small" data-leader="${esc(m.id)}" type="button">Make leader</button>` : ''}
  </li>`).join('');
}

function applyPartyMembers(d) {
  if (!state.party) return;
  state.party.members = d.members;
  state.party.leaderId = d.leaderId;
  state.party.isLeader = d.leaderId === state.party.memberId;
  paintPartyBar();
  paintPartyPanel();
}

function openPartyStream() {
  closePartyStream();
  const p = state.party;
  if (!p) return;
  // EventSource cannot send headers, so the device key and session ride in the
  // query string. Every member listens: followers need playback state and every
  // device needs membership and leadership changes.
  const { code, memberId } = p;
  const url =
    `/api/party/${encodeURIComponent(code)}/events` +
    `?member=${encodeURIComponent(memberId)}` +
    `&s=${encodeURIComponent(SESSION)}`;
  let es;
  try { es = new EventSource(url); } catch { return; }
  partyStream = es;
  es.addEventListener('state', (e) => {
    let next;
    try { next = JSON.parse(e.data); } catch { return; }
    state.party.state = next;
    if (!state.party.isLeader) applyPartyState(next);
  });
  es.onerror = () => {};
}

function applyPartyState(s) {
  const ctx = partyContext;
  if (!ctx || !s) return;
  if (String(s.malId) !== String(ctx.malId) || Number(s.ep) !== Number(ctx.ep)) {
    // The room moved to another episode. Following is the whole point, and a
    // hash change rebuilds the player on the right one.
    location.hash = `#/watch/${s.malId}/${s.ep}`;
    return;
  }
  const v = ctx.video;
  if (!v || v.readyState < 1) return;
  const want = Number(s.position) || 0;
  if (s.playing && v.paused) {
    v.play().catch(() => { $('#tapPlay')?.classList.remove('hidden'); });
  }
  if (!s.playing) {
    if (!v.paused) v.pause();
    $('#tapPlay')?.classList.add('hidden');
  }
  // Two and a half seconds is the drift a viewer notices but does not mind; a
  // tighter threshold would make followers seek constantly on a slow connection,
  // and every seek is a visible jump.
  if (Math.abs((v.currentTime || 0) - want) > (state.settings.lightweight ? 4 : 2.5)) {
    try { v.currentTime = want; } catch { /* not seekable yet */ }
  }
}

/** The leader tells the room what its player is doing. */
async function postPartyState() {
  const p = state.party;
  const ctx = partyContext;
  if (!p || !p.isLeader || !ctx || !ctx.video) return;
  const body = {
    memberId: p.memberId,
    malId: ctx.malId,
    ep: ctx.ep,
    lang: isDub() ? 'dub' : 'sub',
    title: ctx.title || '',
    playing: !ctx.video.paused,
    position: ctx.video.currentTime || 0,
    duration: ctx.video.duration || 0,
  };
  await api(`/api/party/${encodeURIComponent(p.code)}/state`, {
    method: 'POST',
    body: JSON.stringify(body),
  }).catch(() => {});
}

function wireLeaderSync(malId, ep, video, title) {
  partyContext = { malId, ep, video, title };
  paintPartyBar();
  if (!state.party || !state.party.isLeader) return;
  let last = 0;
  const tick = () => {
    const t = Date.now();
    if (t - last < (state.settings.lightweight ? 5000 : 3000)) return;
    last = t;
    postPartyState();
  };
  const onPause = () => postPartyState();
  const onSeeked = () => postPartyState();
  video.addEventListener('pause', onPause);
  video.addEventListener('seeked', onSeeked);
  video.addEventListener('timeupdate', tick);
}

async function startParty() {
  const ctx = partyContext;
  const body = {
    memberId: partyMemberId(),
    name: (state.account && state.account.username) || 'Someone',
    state: ctx
      ? {
          malId: ctx.malId,
          ep: ctx.ep,
          lang: isDub() ? 'dub' : 'sub',
          title: ctx.title || '',
          playing: !ctx.video.paused,
          position: ctx.video.currentTime || 0,
          duration: ctx.video.duration || 0,
        }
      : {},
  };
  if (state.party) await leaveParty({ silent: true });
  const r = await api('/api/party', { method: 'POST', body: JSON.stringify(body) });
  state.party = { code: r.code, memberId: r.memberId, leaderId: r.leaderId, isLeader: true, members: r.members, state: r.state };
  rememberParty(state.party);
  openPartyStream();
  paintPartyBar();
  toast(`Watch party ${r.code} — share the code`);
  // The leader's own player is the authority from here on.
  if (partyContext) wireLeaderSync(partyContext.malId, partyContext.ep, partyContext.video, partyContext.title);
  const player = $('#video');
  if (player) { player.controls = true; player.autoplay = true; }
  paintPartyBar();
  return r;
}

async function joinParty(code) {
  if (state.party) await leaveParty({ silent: true });
  const r = await api(`/api/party/${encodeURIComponent(code)}/join`, {
    method: 'POST',
    body: JSON.stringify({ memberId: partyMemberId(), name: (state.account && state.account.username) || 'Someone' }),
  });
  state.party = {
    code: r.code,
    memberId: r.memberId,
    leaderId: r.leaderId,
    isLeader: Boolean(r.isLeader),
    members: r.members,
    state: r.state,
  };
  rememberParty(state.party);
  openPartyStream();
  paintPartyBar();
  const player = $('#video');
  if (player) player.controls = state.party.isLeader;
  if (!partyContext && state.party.state?.malId && state.party.state?.ep && !location.hash.includes('/watch/')) {
    location.hash = `#/watch/${state.party.state.malId}/${state.party.state.ep}`;
  }
  paintPartyBar();
  return r;
}

async function leaveParty({ silent = false } = {}) {
  const p = state.party;
  if (!p) return;
  state.party = null;
  closePartyStream();
  rememberParty(null);
  paintPartyBar();
  await api(`/api/party/${encodeURIComponent(p.code)}/leave`, {
    method: 'POST',
    body: JSON.stringify({ memberId: p.memberId }),
  }).catch(() => {});
  if (!silent) toast('Left the watch party');
}

/** The room panel: start, join, or see who is here and hand the party over. */
function openPartyPanel() {
  if ($('#partyDlg')) return;
  const p = state.party;
  const wrap = document.createElement('div');
  wrap.className = 'modal-overlay';
  wrap.id = 'partyDlg';
  const inside = p
    ? `
      <h2 class="modal-title">Watch party <b class="party-code-big">${esc(p.code)}</b></h2>
      <p class="login-sub" id="partyRoleText">${p.isLeader ? 'You are the leader: your playback controls move the room.' : `Following ${esc(((p.members || []).find((m) => m.id === p.leaderId) || {}).name || 'the leader')}; playback controls are locked while volume and subtitles remain local.`}</p>
      <ul class="party-members" id="partyMembers">${(p.members || [])
        .map(
          (m) => `<li>
            <span class="party-member-name">${esc(m.name)}${m.id === p.memberId ? ' <em>(you)</em>' : ''}</span>
            ${m.id === p.leaderId ? '<span class="chip plain">Leader</span>' : ''}
            ${p.isLeader && m.id !== p.memberId ? `<button class="btn ghost small" data-leader="${esc(m.id)}" type="button">Make leader</button>` : ''}
          </li>`
        )
        .join('')}</ul>
      <div class="modal-actions">
        <button class="btn ghost" type="button" id="partyLeave">Leave party</button>
        <button class="btn primary" type="button" id="partyClose">Close</button>
      </div>`
    : `
      <h2 class="modal-title">Watch party</h2>
      <p class="login-sub">Everyone in a party watches the same episode at the same moment. One person leads — play, pause and seek — and the rest follow automatically.</p>
      <div class="modal-actions" style="margin-bottom:14px">
        <button class="btn primary" type="button" id="partyStart">${icon('users', 15)} Start a party</button>
      </div>
      <form class="pair-entry" id="partyJoinForm" autocomplete="off">
        <label class="login-label" for="partyCode">Or join with a code</label>
        <input id="partyCode" class="acct-input party-code-input" type="text" maxlength="6" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="ABCD" />
        <button class="btn" type="submit" id="partyJoinGo">Join</button>
        <p class="pair-note" id="partyNote" role="status" aria-live="polite"></p>
      </form>`;
  wrap.innerHTML = `<div class="modal-card" role="dialog" aria-modal="true">${inside}</div>`;
  document.body.appendChild(wrap);
  const note = $('#partyNote');
  const say = (text, cls = '') => { if (note) { note.textContent = text; note.className = `pair-note ${cls}`; } };
  const close = () => wrap.remove();
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  document.addEventListener('keydown', function onEsc(e) {
    if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onEsc); }
  });
  if (p) {
    $('#partyClose').addEventListener('click', close);
    $('#partyLeave').addEventListener('click', async () => { close(); await leaveParty(); });
    wrap.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-leader]');
      if (!button || button.disabled) return;
      button.disabled = true;
      try {
        const handoff = await api(`/api/party/${encodeURIComponent(p.code)}/leader`, {
          method: 'POST',
          body: JSON.stringify({ memberId: p.memberId, targetId: button.dataset.leader }),
        });
        if (state.party?.code !== p.code) return;
        applyPartyMembers({ members: state.party.members, leaderId: handoff.leaderId });
      } catch (err) {
        button.disabled = false;
        toast(err.message || 'Could not hand over the party.');
      }
    });
  } else {
    $('#partyStart').addEventListener('click', async () => {
      try {
        await startParty();
        close();
      } catch (err) {
        say(err.message || 'Could not start a party.', 'bad');
      }
    });
    $('#partyJoinForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('#partyCode').value.trim().toUpperCase();
      if (!code) { $('#partyCode').focus(); return; }
      say('Joining…');
      try {
        const r = await joinParty(code);
        close();
        // Land on whatever the room is watching; this is what makes a party the
        // same *thing* on every screen rather than two people in sync by luck.
        if (r.state && r.state.malId && r.state.ep) location.hash = `#/watch/${r.state.malId}/${r.state.ep}`;
        else toast(`Joined party ${r.code}`);
      } catch (err) {
        say(err.message || 'Could not join that party.', 'bad');
      }
    });
  }
  const focus = $('#partyCode') || $('#partyStart');
  if (focus) focus.focus();
}

// ---------------------------------------------------------------- accounts
//
// The second gate. The access key pairs a *device* with the server; this pairs a
// *person* with a shelf. Everything the first person watched used to be the only
// library there was, so setup is a claim on it rather than starting from empty.

/** An avatar is a plain URL: the route needs no key and no session. */
const avatarUrl = (pfp) => String(pfp || '');

function avatarHtml(account, size = 30) {
  const url = avatarUrl(account && account.pfp);
  const name = String((account && account.username) || '?').trim() || '?';
  if (url) {
    return `<img class="avatar" src="${esc(url)}" alt="" width="${size}" height="${size}" decoding="async" />`;
  }
  // A guest never has a picture and never will: the plain default-person
  // silhouette (the shape every app uses for a no-photo account), not a letter
  // that would dress the borrowed seat up as somebody.
  if (account && account.guest) {
    return `<span class="avatar avatar-guest" style="width:${size}px;height:${size}px" aria-hidden="true">${ICONS.person ? icon('person', Math.round(size * 0.62)) : esc(name.slice(0, 1).toUpperCase())}</span>`;
  }
  // No picture yet: the first letter of the name, which is legible at any size
  // and needs no placeholder asset.
  const font = Math.max(12, Math.round(size * 0.44));
  return `<span class="avatar avatar-fallback" style="width:${size}px;height:${size}px;font-size:${font}px" aria-hidden="true">${esc(name.slice(0, 1).toUpperCase())}</span>`;
}

/** The account chip in the top bar, with the switch/sign-out menu. */
let accountChipWired = false;
function paintAccountChip() {
  const box = $('#topbarTools');
  if (!box) return;
  const acct = state.account;
  if (!acct) { box.innerHTML = ''; return; }
  const others = (state.accounts || []).filter((a) => a.id !== acct.id && !a.guest);
  const guest = Boolean(acct.guest);
  const profiles = state.profiles || [];
  // A household with more than one shelf offers the switcher; only the account
  // that owns them may add or remove one.
  const hasProfiles = !guest && profiles.length > 1;
  const canAddProfile = !guest && acct.owner !== false;
  box.innerHTML = `
    <div class="acct-wrap" id="acctWrap">
      <button class="acct-btn" id="acctBtn" type="button" aria-haspopup="true" aria-expanded="false" title="${esc(acct.username)} — account and profile">
        ${avatarHtml(acct, 30)}
        <span class="acct-name">${esc(acct.username)}</span>
        ${guest ? '<span class="guest-tag" title="This profile is erased when Yūgen closes">guest</span>' : ''}
      </button>
      <div class="menu hidden acct-menu" id="acctMenu" role="menu">
        ${guest
          ? `<button type="button" role="menuitem" data-acct="endguest">${icon('power', 14)} End guest session</button>`
          : `<button type="button" role="menuitem" data-acct="profile">${icon('pencil', 14)} Edit profile</button>`}
        ${hasProfiles ? `<button type="button" role="menuitem" data-acct="profiles">${icon('list', 14)} Switch profile</button>` : ''}
        ${canAddProfile ? `<button type="button" role="menuitem" data-acct="addprofile">${icon('plus', 14)} Add profile</button>` : ''}
        ${others.length ? `<button type="button" role="menuitem" data-acct="switch">${icon('list', 14)} Switch account</button>` : ''}
        <button type="button" role="menuitem" data-acct="signout">${icon('power', 14)} Sign out</button>
      </div>
    </div>`;
  const btn = $('#acctBtn');
  const menu = $('#acctMenu');
  const close = () => { menu.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !opening);
    btn.setAttribute('aria-expanded', String(opening));
  });
  menu.addEventListener('click', (e) => {
    const action = (e.target.closest('[data-acct]') || {}).dataset?.acct;
    if (!action) return;
    close();
    if (action === 'profile') openProfileDialog();
    else if (action === 'signout') signOut();
    else if (action === 'switch') loginScreen();
    else if (action === 'profiles') openProfilesDialog();
    else if (action === 'addprofile') openProfilesDialog({ adding: true });
    else if (action === 'endguest') {
      // Ending the guest deletes it outright — account, shelf and every
      // session behind it — so the wall no longer offers the face. The leave
      // call also destroys this tab's session server-side; clearing locally
      // and reloading shows the signed-out login screen with the guest gone.
      api('/api/account/guest/leave', { method: 'POST', body: '{}' })
        .catch(() => {})
        .finally(() => {
          clearSession();
          state.account = null;
          location.reload();
        });
    }

  });
  // Bound once on the document, not per paint: the chip is repainted after a
  // profile change and stacking a listener each time would leak.
  if (!accountChipWired) {
    accountChipWired = true;
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#acctWrap')) {
        const m = $('#acctMenu');
        const b = $('#acctBtn');
        if (m) m.classList.add('hidden');
        if (b) b.setAttribute('aria-expanded', 'false');
      }
    });
  }
}

async function signOut() {
  // Sign out of Firebase as well, or the next Google attempt silently reuses
  // the account that just left.
  if (state.firebase) {
    try {
      const { authMod, auth } = await firebaseSdkLoaded();
      await authMod.signOut(auth);
    } catch { /* nothing signed in on this side, or no SDK */ }
  }
  await api('/api/account/signout', { method: 'POST' }).catch(() => {});
  clearSession();
  state.account = null;
  // A reload is the honest way out: every cached payload on screen (Home's
  // shelves, My list, the Music tab) belongs to the account that just left.
  location.reload();
}

/** Username, avatar and password — one dialog, because it is one idea. */
function openProfileDialog() {
  const acct = state.account;
  // A guest has no profile to edit and no password to change — the dialog
  // would only ever offer password fields a guest cannot use.
  if (!acct || acct.guest || $('#profileDlg')) return;
  // Whether this profile currently asks for a password. A server that predates
  // the flag reports nothing, which is treated as "locked" — the safe reading.
  const locked = acct.hasPassword !== false;
  // A Firebase account's credential lives at Firebase. Offering a local password
  // here would quietly create a second way in, which is the one thing the
  // provider link is supposed to remove.
  const cloud = Boolean(acct.firebase);
  const wrap = document.createElement('div');
  wrap.className = 'modal-overlay';
  wrap.id = 'profileDlg';
  wrap.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="profileTitle">
      <h2 class="modal-title" id="profileTitle">Your profile</h2>
      <form class="pair-entry" id="profileForm" autocomplete="off">
        <div class="profile-top">
          <span class="profile-avatar" id="profileAvatar">${avatarHtml(acct, 64)}</span>
          <label class="btn ghost small profile-pick">
            ${icon('download', 14)} Change picture
            <input id="profileFile" type="file" accept="image/png,image/jpeg,image/webp" hidden />
          </label>
        </div>
        <label class="login-label" for="profileUser">Username</label>
        <input id="profileUser" class="acct-input" type="text" maxlength="24" value="${esc(acct.username)}" autocapitalize="off" autocomplete="username" spellcheck="false" />
        ${cloud
          ? '<p class="pair-note profile-hint">This account signs in with Google or email through Firebase. Its password is managed there, not on this device.</p>'
          : `<div class="profile-toggle">
          <label class="pw-switch" for="profilePassOn">
            <input id="profilePassOn" type="checkbox" ${locked ? 'checked' : ''} />
            <span class="pw-switch-track" aria-hidden="true"></span>
            <span class="pw-switch-label">Require a password to sign in</span>
          </label>
          <p class="pair-note profile-hint" id="profilePassHint"></p>
        </div>
        <div class="profile-pass-wrap${locked ? '' : ' hidden'}" id="profilePassWrap">
          <label class="login-label" for="profilePass">${locked ? 'New password' : 'Password'}</label>
          <div class="pass-wrap">
            <input id="profilePass" class="acct-input" type="password" autocomplete="new-password" placeholder="${locked ? 'Leave blank to keep the current one' : 'At least 4 characters'}" />
            ${passEye('profileEye')}
          </div>
        </div>`}
        <div class="modal-actions">
          <button class="btn ghost" type="button" id="profileCancel">Cancel</button>
          <button class="btn primary" type="submit" id="profileSave">Save</button>
        </div>
        <p class="pair-note" id="profileNote" role="status" aria-live="polite"></p>
      </form>
    </div>`;
  document.body.appendChild(wrap);

  const note = $('#profileNote');
  const say = (text, cls = '') => { note.textContent = text; note.className = `pair-note ${cls}`; };
  const closeDialog = () => wrap.remove();

  // The switch, and the field it reveals. The hint line says what each state
  // actually means, because "no password" is a trade (anyone at this device can
  // open the profile) and the person switching it off should see that said.
  const passOn = $('#profilePassOn');
  const passWrap = $('#profilePassWrap');
  const passHint = $('#profilePassHint');
  const paintPass = () => {
    if (!passOn || !passWrap || !passHint) return; // a Firebase account has none
    const on = passOn.checked;
    passWrap.classList.toggle('hidden', !on);
    passHint.textContent = on
      ? (locked ? 'Signing in asks for this password.' : 'New password: at least 4 characters.')
      : 'Anyone who opens Yūgen on this device can use this profile.';
  };
  if (passOn) {
    passOn.addEventListener('change', () => {
      paintPass();
      if (passOn.checked && $('#profilePass')) $('#profilePass').focus();
    });
  }
  paintPass();
  bindPassEye($('#profileEye'), $('#profilePass'));

  $('#profileCancel').addEventListener('click', closeDialog);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) closeDialog(); });
  document.addEventListener('keydown', function onEsc(e) {
    if (e.key === 'Escape') { closeDialog(); document.removeEventListener('keydown', onEsc); }
  });

  // The picture uploads the moment it is chosen: waiting for Save would make an
  // unused file the cost of pressing Cancel.
  $('#profileFile').addEventListener('change', async (e) => {
    const file = (e.target.files || [])[0];
    if (!file) return;
    if (file.size > 300 * 1024) { say('That image is larger than 300 KB — pick a smaller one.', 'bad'); return; }
    say('Uploading…');
    const data = await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => resolve('');
      fr.readAsDataURL(file);
    });
    if (!data) { say('Could not read that file.', 'bad'); return; }
    try {
      const r = await api('/api/account/avatar', { method: 'POST', body: JSON.stringify({ data }) });
      state.account = r.account;
      state.accounts = r.accounts || state.accounts;
      $('#profileAvatar').innerHTML = avatarHtml(state.account, 64);
      paintAccountChip();
      say('Picture updated.', 'ok');
    } catch (err) {
      say(err.message || 'Could not save that picture.', 'bad');
    }
  });

  $('#profileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('#profileUser').value.trim();
    const passField = $('#profilePass');
    const password = passField ? passField.value : '';
    const wantPassword = Boolean(passOn && passOn.checked);
    const patch = {};
    if (username && username !== state.account.username) patch.username = username;
    if (wantPassword) {
      if (password) patch.password = password;
      else if (!locked) { say('Type a password of at least 4 characters.', 'bad'); return; }
    } else if (locked) {
      // Switching the password off: the profile opens from its face alone.
      patch.passwordEnabled = false;
    }
    if (!Object.keys(patch).length) { closeDialog(); return; }
    const go = $('#profileSave');
    go.disabled = true;
    say('Saving…');
    try {
      const r = await api('/api/account', { method: 'PATCH', body: JSON.stringify(patch) });
      state.account = r.account;
      state.accounts = r.accounts || state.accounts;
      paintAccountChip();
      toast('Profile updated');
      closeDialog();
    } catch (err) {
      say(err.message || 'Could not save that.', 'bad');
    } finally {
      go.disabled = false;
    }
  });

  $('#profileUser').focus();
}

/**
 * The guest door, in both places it appears: the inline link under "Create your
 * account" and the wall's first tile.
 *
 * Both used to POST /api/account/guest outright, which is how the link under
 * Create a profile minted a second guest on a device that already had one,
 * while the wall's own tile entered the guest that was there. Both doors ask
 * the same question now — is a guest already on this device? — and they ask the
 * server rather than `state.guests`, a snapshot taken when the page loaded that
 * another tab may have changed since.
 */
async function openGuestProfile() {
  let guests = state.guests || [];
  try {
    guests = (await api('/api/account/session')).guests || guests;
  } catch { /* an unreadable inventory is not a reason to refuse the door */ }
  let r;
  const existing = guests[0];
  if (existing) {
    r = await api('/api/account/guest/enter', {
      method: 'POST',
      body: JSON.stringify({ id: existing.id }),
    }).catch((err) => {
      // The guest died between the read and the knock (the app restarted
      // since). The door is still a door, so start one rather than refuse.
      if (err.status !== 404) throw err;
      return api('/api/account/guest', { method: 'POST' });
    });
  } else {
    r = await api('/api/account/guest', { method: 'POST' });
  }
  state.guests = r.guests || guests;
  setGuestSession(r.session);
  // A reload is the honest way in: every cached payload on screen belongs to
  // whoever was signed in before.
  location.reload();
}

// ------------------------------------------------------------ firebase auth
//
// Signing in with Google (or email) happens in the browser, against Firebase.
// What comes back is an ID token, and the server is the one that decides
// whether to believe it — this side never mints a session from a claim. The SDK
// is loaded lazily and only when the server says it has a Firebase project, so
// a local-only shelf still downloads nothing extra.

let firebaseSdk = null;

/** Initialize the Firebase app once, on first use. */
async function firebaseSdkLoaded() {
  if (firebaseSdk) return firebaseSdk;
  if (!state.firebase) throw new Error('Sign-in with Google is not configured on this server');
  // Pinned version: a floating CDN URL is a supply-chain decision nobody asked
  // for. Both modules come from the same build that ships them together.
  const base = 'https://www.gstatic.com/firebasejs/10.12.5';
  const [appMod, authMod] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
  ]);
  const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(state.firebase);
  const auth = authMod.getAuth(app);
  firebaseSdk = { appMod, authMod, app, auth };
  return firebaseSdk;
}

/** Firebase's error codes, said the way a person can act on them. */
function firebaseErrorText(err) {
  const code = String((err && err.code) || '');
  if (code === 'auth/unauthorized-domain') {
    return 'This site is not authorised in the Firebase project yet. Add it under Authentication → Settings → Authorized domains.';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'That sign-in method is switched off in the Firebase console (Authentication → Sign-in method).';
  }
  if (code === 'auth/popup-blocked' || code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'The sign-in window was blocked or closed before it finished. Try again.';
  }
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
    return 'That email and password do not match an account.';
  }
  if (code === 'auth/email-already-in-use') return 'That email already has an account — sign in instead.';
  if (code === 'auth/weak-password') return 'Use a password of at least 6 characters.';
  if (code === 'auth/invalid-email') return 'That does not look like an email address.';
  if (code === 'auth/network-request-failed') return 'The browser could not reach Firebase — check the connection.';
  return (err && (err.message || err.error)) || 'Could not sign in.';
}

/**
 * Hand a signed-in Firebase user to the server and keep the session it returns.
 *
 * The ID token is fetched fresh (not from the SDK's cache) so a token that was
 * about to expire cannot arrive at the server expired, and a failure here signs
 * out of Firebase too — otherwise the browser would look signed in while every
 * request said otherwise.
 */
async function landFirebaseSession(user) {
  let result;
  try {
    const idToken = await user.getIdToken(true);
    result = await api('/api/auth/firebase', { method: 'POST', body: JSON.stringify({ idToken }) });
  } catch (err) {
    try {
      const { authMod, auth } = await firebaseSdkLoaded();
      await authMod.signOut(auth);
    } catch { /* the SDK failing to load is why we are here */ }
    throw err;
  }
  setSession(result.session);
  // The same way in a password login takes: the app itself, as this account.
  // A reload is the honest door — every payload on screen belongs to whoever
  // was watching before.
  location.reload();
}

/** The Google/email panel shown on the welcome and sign-in screens. */
function firebasePanel() {
  if (!state.firebase) return '';
  return `
    <div class="auth-cloud" id="authCloud">
      <button class="auth-google" id="authGoogle" type="button">
        <span class="auth-google-mark" aria-hidden="true">
          <svg viewBox="0 0 48 48" width="18" height="18">
            <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
            <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
            <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
            <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
          </svg>
        </span>
        Continue with Google
      </button>
      <form class="auth-email" id="authEmailForm" autocomplete="on">
        <input class="acct-input" id="authEmail" type="email" autocomplete="email" placeholder="Email" aria-label="Email address" />
        <input class="acct-input" id="authPass" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" />
        <button class="btn primary" id="authEmailGo" type="submit">Sign in with email</button>
        <button class="auth-link" id="authMode" type="button">New to Yūgen? Create an account</button>
        <p class="pair-note" id="authNote" role="status" aria-live="polite"></p>
      </form>
      <p class="auth-fine">One account, several profiles — each with its own history and list.</p>
    </div>`;
}

/** Wire the panel wherever it was just rendered (the screens repaint freely). */
function wireFirebasePanel(root = document) {
  if (!state.firebase) return;
  const note = $('#authNote', root);
  const say = (text, cls = '') => {
    if (!note) return;
    note.textContent = text;
    note.className = `pair-note ${cls}`;
  };
  const attempt = async (label, run) => {
    say(label);
    try {
      await run();
    } catch (err) {
      say(firebaseErrorText(err), 'bad');
    }
  };
  const google = $('#authGoogle', root);
  if (google) {
    google.addEventListener('click', () => attempt('Opening Google…', async () => {
      const { authMod, auth } = await firebaseSdkLoaded();
      const provider = new authMod.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await authMod.signInWithPopup(auth, provider);
      say('Signing you in…');
      await landFirebaseSession(cred.user);
    }));
  }
  let mode = 'signin';
  const form = $('#authEmailForm', root);
  const modeBtn = $('#authMode', root);
  const goBtn = $('#authEmailGo', root);
  if (modeBtn) {
    modeBtn.addEventListener('click', () => {
      mode = mode === 'signin' ? 'create' : 'signin';
      modeBtn.textContent = mode === 'signin' ? 'New to Yūgen? Create an account' : 'Already have an account? Sign in';
      if (goBtn) goBtn.textContent = mode === 'signin' ? 'Sign in with email' : 'Create with email';
      const pass = $('#authPass', root);
      if (pass) pass.autocomplete = mode === 'signin' ? 'current-password' : 'new-password';
      say('');
    });
  }
  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const email = String(($('#authEmail', root) || {}).value || '').trim();
      const pass = String(($('#authPass', root) || {}).value || '');
      if (!email || !pass) {
        say('Type your email and password.', 'bad');
        return;
      }
      attempt('Talking to Firebase…', async () => {
        const { authMod, auth } = await firebaseSdkLoaded();
        const cred = mode === 'create'
          ? await authMod.createUserWithEmailAndPassword(auth, email, pass)
          : await authMod.signInWithEmailAndPassword(auth, email, pass);
        say('Signing you in…');
        await landFirebaseSession(cred.user);
      });
    });
  }
}

// --------------------------------------------------------------- profiles
//
// A profile is a shelf inside the account: no password, no separate login, and
// a way in only through this account. The dialog is where that household is
// managed — the same one a TV app puts behind the avatar.

function openProfilesDialog({ adding = false } = {}) {
  const acct = state.account;
  if (!acct || $('#profilesDlg')) return;
  const wrap = document.createElement('div');
  wrap.className = 'modal-overlay';
  wrap.id = 'profilesDlg';
  wrap.innerHTML = `
    <div class="modal-card profiles-card" role="dialog" aria-modal="true" aria-labelledby="profilesTitle">
      <h2 class="modal-title" id="profilesTitle">Profiles</h2>
      <p class="modal-sub">One account, a shelf each — history, My list and settings stay separate.</p>
      <div class="profiles-list" id="profilesList"></div>
      <p class="pair-note" id="profilesNote" role="status" aria-live="polite"></p>
      <div class="modal-actions">
        <button class="btn ghost" type="button" id="profilesClose">Close</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  $('#profilesClose').addEventListener('click', close);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  document.addEventListener('keydown', function onEsc(e) {
    if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onEsc); }
  });

  const note = $('#profilesNote');
  const say = (text, cls = '') => { note.textContent = text; note.className = `pair-note ${cls}`; };
  const owner = Boolean(acct.owner);
  const max = 1 + 6; // the account itself plus MAX_PROFILES

  async function switchTo(id) {
    say('Switching…');
    try {
      const r = await api('/api/account/profiles/switch', { method: 'POST', body: JSON.stringify({ id }) });
      setSession(r.session);
      location.reload();
    } catch (err) {
      say(err.message || 'Could not switch profile.', 'bad');
    }
  }

  async function remove(id) {
    say('Removing…');
    try {
      const r = await api(`/api/account/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.profiles = r.profiles || [];
      paint();
      say('Profile removed.', 'ok');
    } catch (err) {
      say(err.message || 'Could not remove that profile.', 'bad');
    }
  }

  function paint() {
    const profiles = state.profiles || [];
    const rows = profiles.map((p) => {
      const current = p.id === acct.id;
      return `<div class="profile-row${current ? ' is-current' : ''}">
        <span class="profile-row-face">${avatarHtml(p, 44)}</span>
        <span class="profile-row-name">${esc(p.username)}${current ? ' <span class="profile-you">you</span>' : ''}</span>
        ${current
          ? '<span class="profile-row-tag">Watching</span>'
          : `<button class="btn ghost small" type="button" data-switch="${esc(p.id)}">Switch</button>`}
        ${owner && !current
          ? `<button class="profile-row-del" type="button" data-remove="${esc(p.id)}" title="Remove this profile" aria-label="Remove ${esc(p.username)}">${icon('x', 14)}</button>`
          : ''}
      </div>`;
    }).join('');
    const canAdd = owner && profiles.length < max;
    $('#profilesList').innerHTML = `${rows}
      ${canAdd ? `<form class="profile-add" id="profileAddForm" autocomplete="off">
        <span class="profile-row-face is-add">${icon('plus', 20)}</span>
        <input class="acct-input" id="profileAddName" type="text" maxlength="24" placeholder="New profile name" aria-label="New profile name" autocapitalize="off" spellcheck="false" />
        <button class="btn primary small" type="submit">Add profile</button>
      </form>` : ''}`;
    const form = $('#profileAddForm');
    if (form) {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const name = $('#profileAddName').value.trim();
        if (!name) { say('Give the profile a name.', 'bad'); return; }
        say('Adding…');
        try {
          const r = await api('/api/account/profiles', { method: 'POST', body: JSON.stringify({ username: name }) });
          state.profiles = r.profiles || [];
          say('Added — switching to it…', 'ok');
          // Straight into the new shelf: adding a profile is always in order to
          // use it, and making the person find it in the list is a second step.
          await switchTo(r.profile.id);
        } catch (err) {
          say(err.message || 'Could not add that profile.', 'bad');
        }
      });
      const nameInput = $('#profileAddName');
      if (nameInput) {
        // Enter submits this one-line form explicitly. Implicit submission is
        // the browser's call and a page-level key handler can swallow it; a
        // profile dialog should never feel unresponsive to the obvious key.
        nameInput.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          form.requestSubmit();
        });
        if (adding) nameInput.focus();
      }
    }
  }

  // Delegated once on the container, which survives every repaint of the list.
  $('#profilesList').addEventListener('click', (e) => {
    const sw = e.target.closest('[data-switch]');
    if (sw) { switchTo(sw.dataset.switch); return; }
    const del = e.target.closest('[data-remove]');
    if (del) remove(del.dataset.remove);
  });
  paint();
}

/**
 * First run, before any account exists: a single welcome page that leads into
 * the same account form Netflix-style landing pages do. The username is asked
 * here so the next step is already filled in; the actual account is still made
 * by the existing server route, so profiles, passwords and shelves do not fork.
 */
function welcomeScreen() {
  document.body.classList.add('login-mode', 'welcome-mode');
  $('#app').innerHTML = `<div class="welcome">
    <div class="welcome-bg" aria-hidden="true"></div>
    <header class="welcome-nav">
      <span class="welcome-brand">
        <img src="/favicon.ico" alt="" width="38" height="38" />
        <span>Yūgen</span>
      </span>
      <button class="welcome-signin" id="welcomeSignin" type="button">Sign in</button>
    </header>
    <section class="welcome-hero">
      <p class="welcome-kicker">Your anime shelf</p>
      <h1>Unlimited anime.<br /><span>One shelf.</span></h1>
      <p class="welcome-sub">Search the whole catalogue before you commit to anything. Make an account when you want the list, the history and the place you left off to follow you.</p>
      <form class="welcome-search" id="welcomeSearch" role="search" action="#/search" autocomplete="off">
        <svg class="welcome-search-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/></svg>
        <input class="welcome-query" id="welcomeQuery" type="search" name="q" maxlength="80" placeholder="Search anime, movies, studios…" aria-label="Search the catalogue" enterkeyhint="search" autocomplete="off" spellcheck="false" />
        <button class="welcome-search-go" type="submit">Search</button>
      </form>
      <p class="welcome-fine">No account needed · Free to use · No card</p>
      <div class="welcome-doors">
        <button class="welcome-cta" id="welcomeCreate" type="button">Create an account</button>
        <button class="welcome-guest" id="welcomeGuest" type="button">Browse as a guest</button>
      </div>
      <p class="pair-note welcome-note" id="welcomeNote" role="status" aria-live="polite"></p>
    </section>
    <footer class="welcome-features">
      <div class="welcome-feature"><strong>Watch anywhere</strong><span>Phone, tablet or TV browser.</span></div>
      <div class="welcome-feature"><strong>Never lose your place</strong><span>Resume and undo per episode.</span></div>
      <div class="welcome-feature"><strong>Make it yours</strong><span>Lists, history, stats and themes.</span></div>
    </footer>
  </div>`;
  const note = $('#welcomeNote');
  const say = (text, cls = '') => { note.textContent = text; note.className = `pair-note welcome-note ${cls}`; };
  const query = $('#welcomeQuery');
  $('#welcomeSearch').addEventListener('submit', (event) => {
    event.preventDefault();
    const q = query.value.trim();
    if (!q) { query.focus(); return; }
    welcomeGuestSearch(q).catch((err) => say(err.message || 'Could not start a guest session.', 'bad'));
  });
  $('#welcomeCreate').addEventListener('click', () => openCreateAccountDialog());
  const guest = $('#welcomeGuest');
  guest.addEventListener('click', () => {
    guest.disabled = true;
    openGuestProfile().catch((err) => {
      guest.disabled = false;
      say(err.message || 'Could not start a guest session.', 'bad');
    });
  });
  $('#welcomeSignin').addEventListener('click', () => loginScreen());
  query.focus();
}

/**
 * The welcome page's search, as a door of its own: looking something up needs no
 * account, so it opens the guest shelf with the query already on its way.
 *
 * The guest door reloads the tab (every payload on screen belonged to the last
 * viewer), so the query waits in sessionStorage and boot() opens its results.
 */
async function welcomeGuestSearch(q) {
  const query = String(q || '').trim();
  if (!query) return;
  try { sessionStorage.setItem(PENDING_SEARCH_KEY, query); } catch { /* private mode */ }
  await openGuestProfile();
}

/**
 * Create an account without leaving the welcome page.
 *
 * It used to be a page of its own between the landing page and the app, which
 * made the first step of a first visit feel like a detour. The same fields, the
 * same route, the same session — in a card over the art, dismissed by Escape,
 * the backdrop or Cancel.
 */
function openCreateAccountDialog() {
  if ($('#createAcctDlg')) return;
  const wrap = document.createElement('div');
  wrap.className = 'modal-overlay';
  wrap.id = 'createAcctDlg';
  wrap.innerHTML = `
    <div class="modal-card create-card" role="dialog" aria-modal="true" aria-labelledby="createAcctTitle">
      <img class="create-mark" src="/favicon.ico" alt="" width="44" height="44" />
      <h2 class="modal-title" id="createAcctTitle">Create your account</h2>
      <p class="modal-sub">Your own history, My list and settings. What is already on this shelf stays.</p>
      <form class="pair-entry create-form" id="createAcctForm" autocomplete="off">
        <label class="login-label" for="createUser">Username</label>
        <input class="acct-input" id="createUser" type="text" maxlength="24" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="username" placeholder="Your name" />
        <div class="profile-toggle">
          <label class="pw-switch" for="createPassOn">
            <input id="createPassOn" type="checkbox" checked />
            <span class="pw-switch-track" aria-hidden="true"></span>
            <span class="pw-switch-label">Require a password to sign in</span>
          </label>
          <p class="pair-note profile-hint" id="createPassHint"></p>
        </div>
        <div class="profile-pass-wrap" id="createPassWrap">
          <label class="login-label" for="createPass">Password</label>
          <div class="pass-wrap">
            <input class="acct-input" id="createPass" type="password" autocomplete="new-password" placeholder="At least 4 characters" />
            ${passEye('createEye')}
          </div>
          <label class="login-label" for="createPass2">Repeat password</label>
          <input class="acct-input" id="createPass2" type="password" autocomplete="new-password" placeholder="Same again" />
        </div>
        <p class="pair-note" id="createNote" role="status" aria-live="polite"></p>
        <div class="modal-actions">
          <button class="btn ghost" type="button" id="createCancel">Cancel</button>
          <button class="btn primary" id="createGo" type="submit">Create account</button>
        </div>
      </form>
      <p class="create-alt">Already have an account? <button type="button" class="picker-inline-guest" id="createSignin">Sign in</button></p>
    </div>`;
  document.body.appendChild(wrap);

  const close = () => {
    wrap.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  $('#createCancel').addEventListener('click', close);
  $('#createSignin').addEventListener('click', () => { close(); loginScreen(); });

  const note = $('#createNote');
  const say = (text, cls = '') => { note.textContent = text; note.className = `pair-note ${cls}`; };
  // The same switch the profile editor offers, on by default: an account is
  // protected unless the person making it deliberately turns that off.
  const passOn = $('#createPassOn');
  const passWrap = $('#createPassWrap');
  const passHint = $('#createPassHint');
  const paintPass = () => {
    const on = passOn.checked;
    passWrap.classList.toggle('hidden', !on);
    passHint.textContent = on
      ? 'Signing in will ask for this password.'
      : 'Anyone who opens Yūgen on this device can use this profile.';
  };
  passOn.addEventListener('change', () => {
    paintPass();
    if (passOn.checked) $('#createPass').focus();
  });
  paintPass();
  bindPassEye($('#createEye'), $('#createPass'), $('#createPass2'));

  $('#createAcctForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const username = $('#createUser').value.trim();
    const wantPassword = passOn.checked;
    const password = wantPassword ? $('#createPass').value : '';
    const again = wantPassword ? $('#createPass2').value : '';
    if (!username) { say('Pick a username first.', 'bad'); $('#createUser').focus(); return; }
    if (wantPassword && password.length < 4) { say('Type a password of at least 4 characters.', 'bad'); return; }
    if (wantPassword && password !== again) { say('Those two passwords do not match.', 'bad'); return; }
    const go = $('#createGo');
    go.disabled = true;
    say('Creating…');
    try {
      const r = await api('/api/account/setup', {
        method: 'POST',
        body: JSON.stringify(wantPassword ? { username, password } : { username }),
      });
      setSession(r.session);
      rememberUser((r.account && r.account.username) || username);
      location.reload();
    } catch (err) {
      say(err.message || 'Could not create that account.', 'bad');
      go.disabled = false;
    }
  });
  $('#createUser').focus();
}

/** The reveal eye that sits inside a `.pass-wrap`; wire it with bindPassEye. */
function passEye(id) {
  return `<button class="pass-eye" id="${id}" type="button" aria-pressed="false" aria-label="Show password">${icon('eye', 16)}</button>`;
}

/**
 * The eye inside a password field.
 *
 * A password is typed blind on a phone keyboard, so a typo and a wrong
 * password read exactly the same until it is typed again. This flips the
 * field to readable text and back; every field passed in flips together,
 * because the create-account form asks twice and comparing the two is the
 * point.
 */
function bindPassEye(btn, ...fields) {
  if (!btn) return;
  btn.addEventListener('click', () => {
    const show = btn.getAttribute('aria-pressed') !== 'true';
    fields.forEach((el) => { el.type = show ? 'text' : 'password'; });
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    btn.innerHTML = icon(show ? 'eyeOff' : 'eye', 16);
    // Swapping the icon's markup can drop focus, and this is a keyboard control.
    btn.focus();
  });
}

/**
 * First run: create the account that takes over the shelf already on this
 * device. The wording matters — "create an account" reads like starting over,
 * and this person has a watch history they would be upset to lose.
 */
function accountSetupScreen({ add = false, prefill = '' } = {}) {
  document.body.classList.add('login-mode');
  document.body.classList.remove('welcome-mode');
  const blurb = add
    ? 'A separate history, My list and settings for this person.'
    : 'Your own history, My list and settings. What is already on this shelf stays.';
  $('#app').innerHTML = `<div class="login-page">
    <div class="login-card">
      <img class="login-mark" src="/favicon.ico" alt="" width="64" height="64" />
      <h1 class="login-title">${add ? 'Add an account' : 'Create your account'}</h1>
      <p class="login-sub">${blurb}</p>
      <form class="pair-entry" id="setupForm" autocomplete="off">
        <label class="login-label" for="setupUser">Username</label>
        <input id="setupUser" class="acct-input" type="text" maxlength="24" value="${esc(prefill)}" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="username" placeholder="Your name" />
        <div class="profile-toggle">
          <label class="pw-switch" for="setupPassOn">
            <input id="setupPassOn" type="checkbox" checked />
            <span class="pw-switch-track" aria-hidden="true"></span>
            <span class="pw-switch-label">Require a password to sign in</span>
          </label>
          <p class="pair-note profile-hint" id="setupPassHint"></p>
        </div>
        <div class="profile-pass-wrap" id="setupPassWrap">
          <label class="login-label" for="setupPass">Password</label>
          <div class="pass-wrap">
            <input id="setupPass" class="acct-input" type="password" autocomplete="new-password" placeholder="At least 4 characters" />
            ${passEye('setupEye')}
          </div>
          <label class="login-label" for="setupPass2">Repeat password</label>
          <input id="setupPass2" class="acct-input" type="password" autocomplete="new-password" placeholder="Same again" />
        </div>
        <button class="btn primary" id="setupGo" type="submit">Create account</button>
        <p class="pair-note" id="setupNote" role="status" aria-live="polite"></p>
        ${add ? '' : '<p class="login-sub">Or <button type="button" class="picker-inline-guest" id="setupGuest">continue as a guest</button> — erased when Yūgen closes.</p>'}
      </form>
    </div>
  </div>`;
  const note = $('#setupNote');
  const say = (text, cls = '') => { note.textContent = text; note.className = `pair-note ${cls}`; };
  // The same switch Edit profile offers: a profile can open from its face
  // alone, or ask for a password. It starts on, so an account is protected
  // unless the person creating it deliberately turns that off.
  const passOn = $('#setupPassOn');
  const passWrap = $('#setupPassWrap');
  const passHint = $('#setupPassHint');
  const paintPass = () => {
    const on = passOn.checked;
    passWrap.classList.toggle('hidden', !on);
    passHint.textContent = on
      ? 'Signing in will ask for this password.'
      : 'Anyone who opens Yūgen on this device can use this profile.';
  };
  passOn.addEventListener('change', () => {
    paintPass();
    if (passOn.checked) $('#setupPass').focus();
  });
  paintPass();
  // One eye reveals both fields: the two are compared by eye before saving.
  bindPassEye($('#setupEye'), $('#setupPass'), $('#setupPass2'));
  $('#setupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('#setupUser').value.trim();
    const wantPassword = passOn.checked;
    const password = wantPassword ? $('#setupPass').value : '';
    const again = wantPassword ? $('#setupPass2').value : '';
    if (wantPassword && password.length < 4) { say('Type a password of at least 4 characters.', 'bad'); return; }
    if (wantPassword && password !== again) { say('Those two passwords do not match.', 'bad'); return; }
    const go = $('#setupGo');
    go.disabled = true;
    say('Creating…');
    try {
      const r = await api('/api/account/setup', {
        method: 'POST',
        body: JSON.stringify(wantPassword ? { username, password } : { username }),
      });
      setSession(r.session);
      rememberUser((r.account && r.account.username) || username);
      // Straight into the app as the new account. More people are added from
      // the account menu afterwards, not as a step between signing up and
      // watching.
      location.reload();
    } catch (err) {
      say(err.message || 'Could not create that account.', 'bad');
      go.disabled = false;
    }
  });
  // The guest door stays open even on the very first screen: nobody should
  // have to invent an account just to look around.
  const guest = $('#setupGuest');
  if (guest) guest.addEventListener('click', async () => {
    guest.disabled = true;
    try {
      await openGuestProfile();
    } catch (err) {
      guest.disabled = false;
      say(err.message || 'Could not start a guest profile.', 'bad');
    }
  });
  $('#setupUser').focus();
}

/**
 * The account door: one username and the password that goes with it.
 *
 * The profiles of an account are not a page in front of the shelf: they are
 * shelves inside it, reached from the account chip's "Switch profile". So this
 * is what a signed-out browser sees, and it leads straight into the app. The
 * password box is not required: an account whose password was switched off
 * opens from its name alone, and the server is the one that decides that, so a
 * form refusing an empty box would be wrong for exactly those accounts.
 */
function loginScreen() {
  document.body.classList.add('login-mode');
  document.body.classList.remove('welcome-mode');
  // The name this browser used last arrives filled in, and the caret starts in
  // the password box: on a returning visit that is the only thing left to type.
  const remembered = lastUsername();
  // A profile whose password is switched off is a one-tap door on this device.
  // Typing its name to reach it would be a step that protects nothing, so the
  // passwordless ones are offered by name and sign in without the form.
  const quick = (state.accounts || []).filter((a) => !a.guest && a.hasPassword === false);
  $('#app').innerHTML = `<div class="login-page">
    <div class="login-card">
      <img class="login-mark" src="/favicon.ico" alt="" width="64" height="64" />
      <h1 class="login-title">Sign in</h1>
      <p class="login-sub">One account, a profile for each person — each with its own history and list.</p>
      <form class="pair-entry" id="loginForm" autocomplete="on">
        <label class="login-label" for="loginUser">Username</label>
        <input id="loginUser" class="acct-input" type="text" maxlength="24" value="${esc(remembered)}" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="username" placeholder="Your username" />
        <label class="login-label" for="loginPass">Password</label>
        <div class="pass-wrap">
          <input id="loginPass" class="acct-input" type="password" autocomplete="current-password"
                 enterkeyhint="go" placeholder="Password (empty if none)" />
          ${passEye('loginEye')}
        </div>
        <p class="pair-note" id="loginNote" role="status" aria-live="polite"></p>
        <button class="btn primary" id="loginGo" type="submit">Sign in</button>
        <p class="login-sub">New here? <button type="button" class="picker-inline-guest" id="loginCreate">Create an account</button></p>
        <p class="login-sub">Or <button type="button" class="picker-inline-guest" id="loginGuest">continue as a guest</button> — erased when Yūgen closes.</p>
      </form>
      ${quick.length ? `<div class="login-quick" id="loginQuick">
        <span class="login-quick-title">No password needed on this device</span>
        <div class="login-quick-list">${quick.map((a) => `<button class="login-quick-item" type="button" data-quick="${esc(a.username)}">
            ${avatarHtml(a, 26)}<span>${esc(a.username)}</span></button>`).join('')}</div>
      </div>` : ''}
      ${firebasePanel()}
    </div>
  </div>`;
  const note = $('#loginNote');
  const say = (text, cls = '') => { note.textContent = text; note.className = `pair-note ${cls}`; };
  wireFirebasePanel(document);
  bindPassEye($('#loginEye'), $('#loginPass'));
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('#loginUser').value.trim();
    if (!username) { say('Type your username.', 'bad'); $('#loginUser').focus(); return; }
    const go = $('#loginGo');
    const label = go.textContent;
    go.disabled = true;
    go.textContent = 'Signing in…';
    say('');
    try {
      const r = await api('/api/account/signin', {
        method: 'POST',
        body: JSON.stringify({ username, password: $('#loginPass').value }),
      });
      setSession(r.session);
      rememberUser((r.account && r.account.username) || username);
      // Signing in lands in the app as that account: another profile is a menu
      // in the account chip now, not a page in front of the shelf.
      location.reload();
    } catch (err) {
      say(err.message || 'Could not sign in.', 'bad');
      go.textContent = label;
      go.disabled = false;
      $('#loginPass').select();
    }
  });
  // The passwordless faces: the same route, with no password in the body. The
  // server is what decides a name needs no password, so this cannot become a
  // way around one that does.
  const quickBox = $('#loginQuick');
  if (quickBox) quickBox.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-quick]');
    if (!btn) return;
    btn.disabled = true;
    say('Opening…');
    try {
      const r = await api('/api/account/signin', {
        method: 'POST',
        body: JSON.stringify({ username: btn.dataset.quick }),
      });
      setSession(r.session);
      rememberUser((r.account && r.account.username) || btn.dataset.quick);
      location.reload();
    } catch (err) {
      btn.disabled = false;
      say(err.message || 'Could not sign in.', 'bad');
    }
  });
  $('#loginCreate').addEventListener('click', () => accountSetupScreen());
  $('#loginGuest').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    openGuestProfile().catch((err) => {
      btn.disabled = false;
      say(err.message || 'Could not start a guest profile.', 'bad');
    });
  });
  $('#loginUser').addEventListener('keydown', (e) => {
    // Enter in the first field moves on rather than submitting a form whose
    // second field has not been reached yet.
    if (e.key !== 'Enter') return;
    e.preventDefault();
    $('#loginPass').focus();
  });
  if (remembered) $('#loginPass').focus();
  else $('#loginUser').focus();
}

(async function boot() {
  setupSearch();
  setupChrome();
  startLiveRefresh();
  window.addEventListener('hashchange', render);

  // ---- the account gate -----------------------------------------------------
  // Who is using this site? A brand-new shelf has no accounts at all, which is a
  // setup screen rather than a sign-in screen, and the first account created
  // adopts the library that is already there.
  // A tab that was a guest before this reload resumes being one: the token came
  // from sessionStorage, and if the app has since closed (taking every guest
  // with it) the session call below answers signedIn:false and the tab is
  // cleaned out like any other ended session.
  const tabGuest = guestSessionFromTab();
  if (tabGuest) SESSION = tabGuest;
  const session = await api('/api/account/session').catch(() => null);
  if (!session) {
    // The session route itself failed, so the server is unreachable rather than
    // the shelf being empty: show the sign-in page instead of an account form
    // that could not work either way.
    loginScreen();
    return;
  }
  state.accounts = session.accounts || [];
  state.guests = session.guests || [];
  state.profiles = session.profiles || [];
  state.firebase = session.firebase || null;
  if (session.needsSetup && !session.signedIn) {
    welcomeScreen();
    return;
  }
  if (!session.signedIn) {
    // A session that no longer resolves (the account was removed, another
    // device's browser, or a guest whose app process is gone) is cleared so
    // the next visit starts clean. A stale guest session is normal life: the
    // app closed since, and with it every guest profile.
    clearSession();
    loginScreen();
    return;
  }
  state.account = session.account;
  paintAccountChip();
  // A reload in the middle of a party should put you back in it rather than
  // silently dropping the room: the tab remembers the code it was watching.
  await rejoinParty();

  await Promise.all([loadSettings(), loadFavorites()]);
  syncChrome();
  // A search typed on the welcome page arrives here: the guest door reloaded
  // the tab, so its results are opened now that the session exists.
  let pendingSearch = '';
  try {
    pendingSearch = sessionStorage.getItem(PENDING_SEARCH_KEY) || '';
    if (pendingSearch) sessionStorage.removeItem(PENDING_SEARCH_KEY);
  } catch { /* private mode */ }
  if (pendingSearch) {
    const target = `#/search?q=${encodeURIComponent(pendingSearch)}`;
    // Setting the hash to the value it already has fires no event, so the one
    // case that needs a repaint is spelled out.
    if (location.hash === target) render();
    else location.hash = target;
  } else {
    render();
  }

  // Not on the critical path: the playback engine is warmed once the page is
  // interactive.
  const warm = () => {
    loadHls().catch(() => {});
  };
  if (window.requestIdleCallback) requestIdleCallback(warm, { timeout: 2500 });
  else setTimeout(warm, 900);
})();
