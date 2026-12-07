'use strict';
// store.js — tiny JSON-file persistence living next to this file (server/data.json).
// Favorites, watch history (+ resume positions) and settings travel with the USB stick.
//
// ---------------------------------------------------------------------------
// Accounts and shelves
//
// Everything a *person* owns — My list, watch history and its positions, songs,
// playlists and settings — lives in a "shelf", and there is one shelf per
// account. Everything the *device* owns — the access key and downloaded media —
// lives at the top level, because a download is bytes on the stick rather than a
// fact about one viewer.
//
// The shelf is invisible to callers. `load()` returns the whole data object with
// the shelf keys *redefined* to point at the active account's shelf, so every
// existing function keeps reading and writing `d.favorites` / `d.history` / … and
// gets the right person's data for free. Which account is "active" comes from an
// AsyncLocalStorage context that server.js enters once per request, because the
// alternative — threading an account id through forty functions — is a far
// bigger change, and a module-level "current account" would race the moment two
// requests interleave across an await.
//
// Before any account exists there is still exactly one shelf, under the id
// `local`; the first account created adopts it, so nobody loses the library they
// already had.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

// ---------------------------------------------------------------------------
// which file this is
//
// One JSON file holds the whole site: accounts, shelves, queue and the offline
// index. A hosted install points this at its persistent volume; a local install
// uses the shelf at the stick root, falling back to one beside the server.

/**
 * The shelf this install reads when nobody says otherwise.
 *
 * A stick can hold more than one app, and the anime site and the film site
 * deliberately share one library: a title saved in either is saved in both.
 * That file lives at the stick root, `App Data/shared/data.json` — three
 * folders above this server. When it is there it wins over the private
 * `data.json` beside the code, which is what an install from before the two
 * apps shared anything used, and which is the wrong shelf for a My list or a
 * history that is expected to follow the person across both apps.
 *
 * Anything hosted, containerised or deliberately separate still points with
 * YUGEN_DATA_FILE; nothing here overrides that.
 */
function defaultDataFile() {
  const shared = path.join(__dirname, '..', '..', '..', 'App Data', 'shared', 'data.json');
  try {
    if (fs.statSync(shared).isFile()) return shared;
  } catch { /* no shared shelf on this machine — keep the local one */ }
  return path.join(__dirname, 'data.json');
}

const DATA_FILE = process.env.YUGEN_DATA_FILE
  ? path.resolve(process.env.YUGEN_DATA_FILE)
  : defaultDataFile();
// Avatars live beside that file, so a mounted /data volume carries them too.
const SHARED_DIR = path.dirname(DATA_FILE);

/**
 * This app's name in the shared shelf, and the one thing that does NOT cross.
 *
 * A film shelf and an anime shelf have almost nothing to say to each other —
 * sub or dub, preferred quality, download height — so each app keeps its own
 * settings object under its own name. Profiles and the two lists are shared;
 * settings are not, or the two apps would keep overwriting each other's options.
 */
const APP = 'yugen';
const NAMESPACES = ['yugen'];

/** Entries that belong to this anime catalogue (they carry a MAL id). */
const isAnime = (e) => Boolean(e && e.malId != null);

/** The shelf that exists before the first account does. */
const LOCAL_ID = 'local';

/** This app's own settings. The shared shelf keeps one of these per app. */
const DEFAULT_APP_SETTINGS = () => ({
  lang: 'sub',
  quality: 'best',
  autoplay: true,
  preferEnglish: true,
  subs: 'on',
  // Player audio, remembered across episodes, titles and restarts. A browser
  // will not restore volume for you, and resetting it every episode is the
  // kind of papercut that makes a player feel like a demo.
  volume: 1,
  muted: false,
  // Binge mode. When on, Next/autoplay step over episodes the catalogue marks
  // as *pure* filler (a half-filler episode is still shown). Off by default —
  // which episodes are skippable is somebody else's opinion, not a fact.
  skipFiller: false,
  // Height ceiling for a download, in pixels ('best' keeps the top variant).
  // A USB stick fills up fast: one 24-minute episode at 1080p is several
  // hundred megabytes.
  downloadQuality: 720,
  // The playback source. ani-cli (the hianime provider) is the main player, so
  // a fresh shelf pins it: every episode resolves through ani-cli rather than
  // being handed to a mirror. Setting this to 'auto', or to another provider
  // name, is an explicit choice and still wins — see server.js#providerPreference.
  provider: 'hianime',
  // Set by the account that runs this device, so a shared screen opens on the
  // right shelf instead of asking every time. Not a secret — see sessions.
  lastAccountId: null,
});

/** One viewer's own data. */
const DEFAULT_SHELF = () => ({
  favorites: [], // [{ malId, title, poster, ts }]
  history: [], //   [{ malId, title, poster, ep, episodeId, position, duration, total,
  //                  watched: { "3": { ts, episodeId } },
  //                  positions: { episodeId: { position, duration, ep, ts } }, ts }]
  settings: { [APP]: DEFAULT_APP_SETTINGS() },
  // Saved songs — the Music tab's likes. A whole track is stored, not just an
  // id: the theme's video link, artists, cover and episode range travel with
  // it, so the Saved shelf and every playlist render AND play with no
  // third-party lookup at all. Shape is validated by themes.sanitizeTrack()
  // before it ever reaches this file.
  songs: [], //     [{ id, title, artist, kind, label, episodes, anime, video, ts }]
  // Playlists of those same tracks, newest first.
  playlists: [], // [{ id, name, ts, tracks: [<track>] }]
  // The viewer's own titled lists of anime — separate shelves beside My list,
  // named and filled by the person, not by a heart toggle.
  lists: [], //     [{ id, name, ts, items: [{ malId, title, poster, ts }] }]
});

/** Keys that belong to a person rather than to the device. */
const SHELF_KEYS = ['favorites', 'history', 'settings', 'songs', 'playlists', 'lists'];

/**
 * One shelf's settings, namespaced by app.
 *
 * A file only this app has ever written holds a FLAT blob — that is how the
 * shape looked before the two shared anything — and a flat blob belongs to
 * whoever is reading it. Once it is namespaced, each app reads and writes only
 * its own object and leaves the other's alone.
 */
function normalizeSettings(s) {
  const raw = s && s.settings && typeof s.settings === 'object' ? s.settings : {};
  const namespaced = NAMESPACES.some((k) => raw[k] && typeof raw[k] === 'object');
  const out = {};
  if (namespaced) for (const [k, v] of Object.entries(raw)) if (v && typeof v === 'object') out[k] = v;
  out[APP] = { ...DEFAULT_APP_SETTINGS(), ...(namespaced ? raw[APP] || {} : raw) };
  // Retired with the skip-intro feature: a shelf upgraded from an older build
  // must not keep handing the UI settings nothing reads any more.
  delete out[APP].autoSkipIntro;
  delete out[APP].autoSkipEnding;
  return out;
}

const DEFAULT_DATA = () => ({
  // Accounts are local to this shelf: a username, a scrypt password hash, an
  // avatar, and nothing that leaves the machine.
  accounts: [], // [{ id, username, pfp, password: { salt, hash }, ts }]
  // Live sign-ins. A session token is what a browser stores and sends; it is
  // deliberately separate from the device access key, which only says "this
  // device may talk to the server at all".
  sessions: {}, // { "<token>": { accountId, ts, label } }
  // account id -> shelf. One entry per account, plus `local` before setup.
  shelves: {},
  // The account that adopted the pre-account shelf. It is the fallback for a
  // context that has no session (the console, the cache warm-up).
  ownerId: null,
  // Episodes captured to disk (offline.js): keyed "<malId>:<ep>". The media
  // itself lives in server/offline/, never in this file.
  offline: {},
  // Title metadata captured alongside a download, so an offline episode can be
  // played — with its episode list and names — with no network at all.
  offlineTitles: {},
  // Episodes waiting to be downloaded (queue.js). Device-wide, like the
  // downloads themselves, and persisted here rather than held in memory: a
  // stick is unplugged and picked up again, and "download the next eight
  // episodes" that forgot itself on every restart would be useless.
  queue: [],
  // Access key for the local API. Generated once and kept with the shelf so the
  // links and QR codes printed by the console stay valid across restarts.
  token: null,
});

let data = null;
const als = new AsyncLocalStorage();

/** The shelf a context with no session falls back to. */
const fallbackId = (d) => d.ownerId || LOCAL_ID;

/** The account id this call belongs to (a request context, else the fallback). */
function activeAccountId(d) {
  return als.getStore() || fallbackId(d);
}

/**
 * Enter an account for the duration of `fn`, including everything it awaits.
 * Requests run inside one of these, so every store call they make sees that
 * viewer's shelf.
 */
function withAccount(accountId, fn) {
  return als.run(accountId || null, fn);
}

let dataStamp = '';

/** What the file on disk looks like right now, in one comparable string. */
function stamp() {
  try {
    const st = fs.statSync(DATA_FILE);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/** Read and parse, reporting whether it was pretty-printed (worth compacting). */
function readFile() {
  let text;
  try {
    text = fs.readFileSync(DATA_FILE, 'utf8');
  } catch {
    return null; // no file yet — a first run
  }
  try {
    return { parsed: JSON.parse(text), wasPretty: text.includes('\n') };
  } catch {
    // The shelf is there but it is not JSON — a half-pulled stick, a hand edit,
    // a crash mid-write by the other app. Booting with a blank library is the
    // only way forward, but the next save would then write over whatever was
    // there, and this file is the one library both apps share. Keep the bytes
    // beside it before that can happen.
    keepUnreadable(text);
    return null;
  }
}

/** Copy a shelf that will not parse aside, once per distinct version of it. */
function keepUnreadable(text) {
  if (!text.trim()) return;
  const copy = `${DATA_FILE}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    fs.writeFileSync(copy, text, 'utf8');
    console.warn(`[yugen] ${DATA_FILE} is not valid JSON — kept a copy at ${copy}`);
  } catch { /* read-only media: there is nothing else to try */ }
}

/**
 * The parsed file, fully backfilled and migrated. Never handed out directly.
 *
 * Because two apps now write this one file, it is re-read whenever it has
 * changed on disk under us. Without that, both servers would hold a copy from
 * whenever they started, and whichever saved last would erase everything the
 * other had done since — including, in the worst case, whole accounts. The
 * check is a stat, not a parse: parsing only happens when the stamp moves, and
 * this file is measured in hundreds of kilobytes.
 *
 * The other half of the bargain is that reads and writes must not straddle a
 * re-read. Every mutating function here is load-mutate-save with nothing
 * awaited in between, and save() writes the in-memory copy directly rather
 * than calling back in here — so a re-read can never land in the middle of an
 * edit and drop it.
 */
function raw() {
  if (data) {
    const now = stamp();
    if (now === dataStamp) return data;
    // Somebody else — the film app, or an operator with the file open — has
    // written since. Take their copy.
    const reread = readFile();
    if (!reread) {
      // The file vanished (a stick half-pulled). Keep serving from memory.
      dataStamp = now;
      return data;
    }
    data = normalizeData(reread.parsed);
    dataStamp = now;
    if (reread.wasPretty) save();
    return data;
  }

  const first = readFile();
  data = normalizeData(first ? first.parsed : null);
  dataStamp = stamp();
  // The only write here is the one-time compaction of a pretty-printed file.
  if (first && first.wasPretty) save();
  return data;
}

/** Backfill and migrate a parsed file (or nothing, for a first run). */
function normalizeData(parsed) {
  const d = DEFAULT_DATA();
  data = { ...d, ...(parsed || {}) };
  if (!Array.isArray(data.accounts)) data.accounts = [];
  if (!data.sessions || typeof data.sessions !== 'object') data.sessions = {};
  if (!data.shelves || typeof data.shelves !== 'object') data.shelves = {};
  if (!data.offline || typeof data.offline !== 'object') data.offline = {};
  if (!data.offlineTitles || typeof data.offlineTitles !== 'object') data.offlineTitles = {};
  if (!Array.isArray(data.queue)) data.queue = [];

  // Guests are memory-only (see createGuestAccount). If a guest row ever
  // reached the file — an old build, a hand edit — it has lost its process and
  // with it the promise that it vanishes, so drop it on sight.
  if (data.accounts.some((a) => a && a.guest)) {
    const ghostIds = new Set(data.accounts.filter((a) => a && a.guest).map((a) => a.id));
    data.accounts = data.accounts.filter((a) => !(a && a.guest));
    for (const [token, rec] of Object.entries(data.sessions)) {
      if (rec && ghostIds.has(rec.accountId)) delete data.sessions[token];
    }
    for (const id of ghostIds) delete data.shelves[id];
  }

  // Migration: builds before accounts kept ONE shelf at the top level. Move it
  // under `local` so the same person's library survives the upgrade — the first
  // account created afterwards adopts it.
  if (SHELF_KEYS.some((k) => k in data) && !data.shelves[LOCAL_ID]) {
    const legacy = {};
    for (const key of SHELF_KEYS) legacy[key] = data[key];
    data.shelves[LOCAL_ID] = legacy;
    for (const key of SHELF_KEYS) delete data[key];
  }
  // Never leave the fallback without a shelf.
  const fb = fallbackId(data);
  if (!data.shelves[fb]) data.shelves[fb] = DEFAULT_SHELF();
  // Backfill (schema drift) inside every shelf, not just the fallback.
  for (const id of Object.keys(data.shelves)) normalizeShelf(data.shelves[id]);
  return data;
}

/**
 * Give one shelf the shape the rest of the code assumes — and keep everything
 * in it that this app does not understand.
 *
 * Unknown fields are kept rather than rebuilt away, so a future schema can add
 * a field without this version erasing it on the next save.
 */
function normalizeShelf(s) {
  if (!s || typeof s !== 'object') return DEFAULT_SHELF();
  s.settings = normalizeSettings(s);
  if (!Array.isArray(s.favorites)) s.favorites = [];
  if (!Array.isArray(s.history)) s.history = [];
  if (!Array.isArray(s.songs)) s.songs = [];
  if (!Array.isArray(s.playlists)) s.playlists = [];
  if (!Array.isArray(s.lists)) s.lists = [];
  return s;
}

/**
 * The data object with the shelf keys re-pointed at the active account's shelf.
 * Reads and writes both go through, including wholesale replacement of a list
 * (`d.favorites = …`), which several functions do.
 */
function load() {
  const d = raw();
  const id = activeAccountId(d);
  if (!d.shelves[id]) d.shelves[id] = DEFAULT_SHELF();
  const shelf = d.shelves[id];
  const view = { ...d };
  for (const key of SHELF_KEYS) {
    Object.defineProperty(view, key, {
      // `settings` is namespaced by app, so the view hands out this app's own
      // object and nothing else in this file has to know the two share a shelf.
      get: () => (key === 'settings' ? shelf.settings[APP] : shelf[key]),
      set: (value) => { if (key === 'settings') shelf.settings[APP] = value; else shelf[key] = value; },
      enumerable: true,
      configurable: true,
    });
  }
  return view;
}

function save() {
  if (!data) return;
  // Guest accounts are memory-only (see createGuestAccount): lift them out for
  // the one write and put them straight back, so this process keeps serving
  // them while the file on disk never learns they existed.
  const guests = data.accounts.filter((a) => a && a.guest);
  let restored = null;
  if (guests.length) {
    const ids = new Set(guests.map((a) => a.id));
    const sessions = Object.entries(data.sessions).filter(([, r]) => r && ids.has(r.accountId));
    const shelves = {};
    for (const id of ids) if (data.shelves[id]) shelves[id] = data.shelves[id];
    restored = { guests, sessions, shelves };
    data.accounts = data.accounts.filter((a) => !(a && a.guest));
    for (const [token] of sessions) delete data.sessions[token];
    for (const id of ids) delete data.shelves[id];
  }
  try {
    const tmp = DATA_FILE + '.tmp';
    // No pretty-printing: this file is machine state that a person never reads,
    // and the indentation was 2.6 MB on disk for 692 KB of data — paid again on
    // every boot (parse) and every write (serialize), on a USB stick.
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, DATA_FILE); // atomic-ish replace
    // Our own write is not news: record the stamp so the next read does not
    // re-parse the file we just wrote.
    dataStamp = stamp();
  } finally {
    if (restored) {
      data.accounts.push(...restored.guests);
      Object.assign(data.sessions, Object.fromEntries(restored.sessions));
      Object.assign(data.shelves, restored.shelves);
    }
  }
}

function getSettings() {
  return load().settings;
}

// ---- accounts --------------------------------------------------------------

const MAX_ACCOUNTS = 24;
const USERNAME_MIN = 2;
const USERNAME_MAX = 24;
const PASSWORD_MIN = 4;
const PASSWORD_MAX = 128;

/**
 * scrypt with a per-account salt, via node's own crypto — no dependency, and a
 * deliberately slow KDF so a stolen data.json is not a list of passwords.
 */
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(password), salt, 64).toString('hex') };
}

function verifyPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false;
  const expected = Buffer.from(String(record.hash), 'hex');
  const actual = crypto.scryptSync(String(password), record.salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

/**
 * Strip secrets before anything leaves this module.
 *
 * `hasPassword` is the *only* fact about the credential that is ever published,
 * and it is a boolean, never the hash or salt: a profile with the password
 * switched off signs in from its name alone, so the sign-in page can offer it
 * by name instead of asking for one. Guests report false too — they are passwordless by design.
 */
const publicAccount = (a) =>
  a
    ? {
        id: a.id,
        username: a.username,
        pfp: a.pfp || '',
        ts: a.ts || 0,
        guest: Boolean(a.guest),
        hasPassword: Boolean(a.password),
        // A profile that belongs to somebody's account, and whether it is the
        // one that owns it. The client uses `owner` to decide whether it may
        // add or remove profiles; the parent id itself never leaves the server.
        owner: !a.parentId,
        // Signed in through Firebase: the login is not this device's business,
        // so this face never appears on the local sign-in wall.
        firebase: Boolean(a.firebaseUid),
      }
    : null;

/**
 * The faces offered on this device's sign-in wall.
 *
 * Two kinds of account are deliberately absent. A profile (parentId) is entered
 * by switching to it from the account that owns it, not from the wall — that is
 * what keeps a sub-account from being a way around the owner's password. A
 * Firebase account is absent for the same reason: its credential lives at
 * Firebase, so a local one-tap would be a hole in it.
 */
function listAccounts() {
  return raw().accounts.filter((a) => !a.parentId && !a.firebaseUid).map(publicAccount);
}

function getAccount(id) {
  return raw().accounts.find((a) => a.id === String(id)) || null;
}

function findAccountByName(username) {
  const name = String(username || '').trim().toLowerCase();
  if (!name) return null;
  // Guests are not sign-in targets (they have no password); a guest must never
  // shadow a real account that happens to share its name. Profiles and Firebase
  // accounts are not local sign-in targets either — see listAccounts.
  return (
    raw().accounts.find(
      (a) => !a.guest && !a.parentId && !a.firebaseUid && a.username.toLowerCase() === name
    ) || null
  );
}

/** Is there anybody to sign in as yet? */
function hasAccounts() {
  return raw().accounts.length > 0;
}

function sanitizeUsername(name) {
  return String(name == null ? '' : name).trim().replace(/\s+/g, ' ').slice(0, USERNAME_MAX);
}

function createAccount({ username, password, pfp = '' }) {
  const d = raw();
  const name = sanitizeUsername(username);
  // A password is optional at creation: the profile can open from its face
  // alone and a password can be switched on later from Edit profile. When one
  // is supplied it is validated exactly like a profile edit.
  const pass = password == null ? '' : String(password);
  if (name.length < USERNAME_MIN) throw new Error(`A username needs at least ${USERNAME_MIN} characters`);
  if (pass && pass.length < PASSWORD_MIN) throw new Error(`A password needs at least ${PASSWORD_MIN} characters`);
  if (pass.length > PASSWORD_MAX) throw new Error('That password is too long');
  if (findAccountByName(name)) throw new Error('That username is already taken');
  if (d.accounts.length >= MAX_ACCOUNTS) throw new Error(`This device holds ${MAX_ACCOUNTS} accounts already`);
  const account = {
    id: crypto.randomBytes(6).toString('hex'),
    username: name,
    pfp: String(pfp || '').slice(0, 400),
    password: pass ? hashPassword(pass) : null,
    ts: Date.now(),
  };
  d.accounts.push(account);
  d.shelves[account.id] = DEFAULT_SHELF();
  save();
  return publicAccount(account);
}

/**
 * Hand the pre-account shelf to the first account it belongs to.
 *
 * Before accounts existed the app had exactly one library. The person who runs
 * the device is the one who gets it, and this is why setup claims the existing
 * shelf instead of starting a second empty profile: the watched history, the
 * list and the playlists are already theirs.
 */
function adoptLocalShelf(accountId) {
  const d = raw();
  if (d.ownerId) return false;
  // Only the very first account on a shelf may claim the pre-account library.
  // Once anybody else exists, a leftover `local` shelf belongs to nobody: it
  // must never land in a new person's history just because they signed up next.
  if (d.accounts.some((a) => a.id !== accountId && !a.guest)) return false;
  const local = d.shelves[LOCAL_ID];
  if (local) {
    d.shelves[accountId] = normalizeShelf(local);
    delete d.shelves[LOCAL_ID];
  }
  d.ownerId = accountId;
  const shelf = d.shelves[accountId];
  if (shelf && shelf.settings && shelf.settings[APP]) shelf.settings[APP].lastAccountId = accountId;
  save();
  return true;
}

function updateAccount(id, patch = {}) {
  const d = raw();
  const account = d.accounts.find((a) => a.id === String(id));
  if (!account) return { error: 'No such account' };
  if (patch.username != null) {
    const name = sanitizeUsername(patch.username);
    if (name.length < USERNAME_MIN) return { error: `A username needs at least ${USERNAME_MIN} characters` };
    const clash = d.accounts.find(
      (a) => a.id !== account.id && a.username.toLowerCase() === name.toLowerCase()
    );
    if (clash) return { error: 'That username is already taken' };
    account.username = name;
  }
  // Three credential edits, one field at a time:
  //   passwordEnabled: false  → switch the password OFF (sign in by name alone)
  //   password: "…"           → set (or replace) the password
  //   passwordEnabled: true   → a no-op when a password already exists, and an
  //                             error when one has to be supplied alongside it
  // A `password` in the same patch always wins over an `enabled: true`, so
  // switching the password back on and typing a new one is one request.
  if (patch.passwordEnabled === false) {
    account.password = null;
  } else if (patch.password) {
    const pass = String(patch.password);
    if (pass.length < PASSWORD_MIN) return { error: `A password needs at least ${PASSWORD_MIN} characters` };
    if (pass.length > PASSWORD_MAX) return { error: 'That password is too long' };
    account.password = hashPassword(pass);
  } else if (patch.passwordEnabled === true && !account.password) {
    return { error: `Type a password of at least ${PASSWORD_MIN} characters to switch it on` };
  }
  if (patch.pfp != null) account.pfp = String(patch.pfp || '').slice(0, 400);
  save();
  return { account: publicAccount(account) };
}

/** Remove an account, its shelf and every session it holds. */
function deleteAccount(id) {
  const d = raw();
  const account = d.accounts.find((a) => a.id === String(id));
  if (!account) return false;
  const shelf = d.shelves[account.id];
  d.accounts = d.accounts.filter((a) => a.id !== account.id);
  delete d.shelves[account.id];
  for (const [token, rec] of Object.entries(d.sessions)) {
    if (rec && rec.accountId === account.id) delete d.sessions[token];
  }
  if (d.ownerId === account.id) {
    d.ownerId = null;
    // The owner's library must not vanish with the profile: it goes back to the
    // local shelf, where a future first account can adopt it again. Dropping it
    // here would mean removing a profile silently erased someone's history.
    d.shelves[LOCAL_ID] = shelf || d.shelves[LOCAL_ID] || DEFAULT_SHELF();
  }
  if (!Object.keys(d.shelves).length) d.shelves[LOCAL_ID] = DEFAULT_SHELF();
  save();
  return true;
}

// ---- households ------------------------------------------------------------
//
// One person owns an account; that account can hold a handful of profiles under
// it — one login, a separate shelf each. The owner is the account without a
// parentId; everything else is a profile of it. A profile never carries a
// password: it is entered by switching to it from a signed-in session, the way
// a TV app works, so adding a profile can never widen who can get in.

const MAX_PROFILES = 6;

/** The account that owns this profile (itself for an owner or a guest). */
function householdOwner(account) {
  if (!account) return null;
  return account.parentId ? getAccount(account.parentId) : account;
}

/** Every profile in this account's household, the owner first. */
function listProfiles(account) {
  const owner = householdOwner(account);
  if (!owner) return [];
  return [owner, ...raw().accounts.filter((a) => a.parentId === owner.id)].map(publicAccount);
}

function addProfile(account, { username, pfp = '' } = {}) {
  const owner = householdOwner(account);
  if (!owner) throw new Error('No account to add a profile to');
  if (owner.parentId) throw new Error('Only the account holder can add a profile');
  const name = sanitizeUsername(username);
  if (name.length < USERNAME_MIN) throw new Error(`A profile name needs at least ${USERNAME_MIN} characters`);
  if (findAccountByName(name)) throw new Error('That name is already taken');
  const d = raw();
  const siblings = d.accounts.filter((a) => a.parentId === owner.id);
  if (siblings.length >= MAX_PROFILES) throw new Error(`One account holds ${MAX_PROFILES} profiles`);
  if (d.accounts.length >= MAX_ACCOUNTS) throw new Error(`This device holds ${MAX_ACCOUNTS} accounts already`);
  const profile = {
    id: crypto.randomBytes(6).toString('hex'),
    username: name,
    pfp: String(pfp || '').slice(0, 400),
    password: null, // entered by switching, never by password
    parentId: owner.id,
    ts: Date.now(),
  };
  d.accounts.push(profile);
  d.shelves[profile.id] = DEFAULT_SHELF();
  save();
  return publicAccount(profile);
}

/** Is this profile part of the signed-in account's household? */
function inHousehold(account, profileId) {
  const owner = householdOwner(account);
  const target = getAccount(profileId);
  if (!owner || !target || target.guest) return false;
  return householdOwner(target).id === owner.id;
}

/** Remove a profile (never the owner itself). Its shelf and sessions go too. */
function removeProfile(account, profileId) {
  const owner = householdOwner(account);
  const target = getAccount(profileId);
  if (!owner || !target) return { error: 'No such profile' };
  if (target.id === owner.id) return { error: 'That is the account itself, not a profile' };
  if (householdOwner(target).id !== owner.id) return { error: 'That profile is not part of this account' };
  deleteAccount(target.id);
  return { ok: true };
}

/** Remember which profile this household last used, so a login resumes it. */
function setLastProfile(ownerId, profileId) {
  const d = raw();
  const owner = d.accounts.find((a) => a.id === String(ownerId));
  if (!owner) return;
  owner.lastProfileId = String(profileId);
  save();
}

// ---- firebase accounts -----------------------------------------------------
//
// A Firebase user is the *login*; the shelf still lives here. The first time a
// uid appears it becomes an account of its own — and, on a shelf that has never
// had one, it adopts the pre-account library the same way setup does. After
// that the uid is the link: sign in again and the same shelf, profiles and
// history come back.

function accountForFirebase(uid) {
  const key = String(uid || '');
  if (!key) return null;
  return raw().accounts.find((a) => a.firebaseUid === key) || null;
}

function uniqueName(base) {
  const root = sanitizeUsername(base) || 'viewer';
  if (!findAccountByName(root)) return root;
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${root} ${n}`.slice(0, USERNAME_MAX);
    if (!findAccountByName(candidate)) return candidate;
  }
  return `${root} ${crypto.randomBytes(2).toString('hex')}`.slice(0, USERNAME_MAX);
}

/**
 * The local account behind a verified Firebase user, created on first sight.
 *
 * The display name and picture come from the provider when it supplies them,
 * because that is the face the person recognises; the password is null on
 * purpose — this account can only be entered through Firebase.
 */
function linkFirebaseUser({ uid, email = '', name = '', picture = '' } = {}) {
  const d = raw();
  const existing = accountForFirebase(uid);
  if (existing) {
    let changed = false;
    if (picture && existing.pfp !== String(picture).slice(0, 400)) {
      existing.pfp = String(picture).slice(0, 400);
      changed = true;
    }
    if (email && existing.email !== email) {
      existing.email = email;
      changed = true;
    }
    if (name && !existing.providerName) {
      existing.providerName = String(name).slice(0, 80);
      changed = true;
    }
    if (changed) save();
    return { account: existing, created: false };
  }
  const first = !d.accounts.some((a) => !a.guest);
  const account = {
    id: crypto.randomBytes(6).toString('hex'),
    username: uniqueName(name || String(email).split('@')[0] || 'viewer'),
    pfp: String(picture || '').slice(0, 400),
    password: null,
    firebaseUid: String(uid),
    email: String(email || ''),
    providerName: String(name || '').slice(0, 80),
    ts: Date.now(),
  };
  d.accounts.push(account);
  d.shelves[account.id] = DEFAULT_SHELF();
  save();
  if (first) adoptLocalShelf(account.id);
  return { account: getAccount(account.id), created: true };
}

/** The profile a login should land in, when that profile still exists. */
function resumeProfile(owner) {
  const wanted = owner && owner.lastProfileId ? getAccount(owner.lastProfileId) : null;
  if (wanted && wanted.parentId === owner.id) return wanted;
  return owner;
}

/** Is this the account the hidden shelf is gated to? */
function isHiddenShelfAccount(account) {
  return Boolean(account) && String(account.username || '').toLowerCase() === 'whael';
}

// ---- guest accounts --------------------------------------------------------
//
// A guest is a real account object that lives in this process's memory and
// nowhere else: save() lifts guests (their shelves, their sessions) out before
// the file is written and puts them back after, and normalizeData drops any
// guest row that ever reaches the file. The result is a profile whose history
// and list are real while the app is running and *gone* the moment the process
// ends — reload keeps the tab's in-memory session, closing the terminal (or any
// crash) erases the account, its shelf and its sessions for good.

const GUEST_NAME = 'Guest';
const MAX_GUESTS = 3;

/** The next free guest name: "Guest", then "Guest 2", "Guest 3". */
function nextGuestName() {
  const taken = new Set(raw().accounts.map((a) => a.username.toLowerCase()));
  if (!taken.has(GUEST_NAME.toLowerCase())) return GUEST_NAME;
  for (let i = 2; i <= MAX_GUESTS + 1; i++) {
    if (!taken.has(`${GUEST_NAME} ${i}`.toLowerCase())) return `${GUEST_NAME} ${i}`;
  }
  return null;
}

/**
 * A throwaway profile for the person at the keyboard who does not want their
 * watching filed under anybody's name. No password — the session token handed
 * back IS the credential, and it dies with the process.
 */
function createGuestAccount() {
  const d = raw();
  const name = nextGuestName();
  if (!name) throw new Error(`This device is already hosting ${MAX_GUESTS} guests`);
  if (d.accounts.length >= MAX_ACCOUNTS) throw new Error(`This device holds ${MAX_ACCOUNTS} accounts already`);
  const account = {
    id: crypto.randomBytes(6).toString('hex'),
    username: name,
    pfp: '',
    password: null, // no password: a guest signs in with its session token only
    guest: true,
    ts: Date.now(),
  };
  d.accounts.push(account);
  d.shelves[account.id] = DEFAULT_SHELF();
  save();
  return publicAccount(account);
}

/** Every guest account on this device right now (empty after a restart). */
function listGuestAccounts() {
  return raw().accounts.filter((a) => a.guest).map(publicAccount);
}

/** The guest that owns a session, or null — used to re-enter a living guest. */
function sessionGuest(token) {
  const d = raw();
  const rec = d.sessions[String(token || '')];
  if (!rec) return null;
  const account = d.accounts.find((a) => a.id === rec.accountId);
  return account && account.guest ? publicAccount(account) : null;
}

/**
 * A guest that is still alive hands out one more session — the tab that is
 * re-entering it from the guest door. The MAX_GUESTS cap only gates CREATION, so
 * the guest on the wall is always enterable no matter how many tabs left it.
 */
function enterGuestAccount(guestId) {
  const d = raw();
  const account = d.accounts.find((a) => a.id === String(guestId));
  if (!account || !account.guest) return null;
  return publicAccount(account);
}

/** Remove a guest for good: account, shelf and every session behind it. */
function deleteGuestAccount(guestId) {
  const account = raw().accounts.find((a) => a.id === String(guestId) && a.guest);
  return account ? deleteAccount(account.id) : false;
}

// ---- sessions --------------------------------------------------------------

const MAX_SESSIONS = 60;
const SESSION_TTL = 365 * 24 * 60 * 60 * 1000;

function createSession(accountId, label = '') {
  const d = raw();
  const token = crypto.randomBytes(24).toString('hex');
  d.sessions[token] = { accountId, ts: Date.now(), label: String(label || '').slice(0, 60) };
  const entries = Object.entries(d.sessions);
  if (entries.length > MAX_SESSIONS) {
    // Oldest first, so the cap retires the sessions nobody is using.
    entries
      .sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0))
      .slice(0, entries.length - MAX_SESSIONS)
      .forEach(([key]) => delete d.sessions[key]);
  }
  save();
  return token;
}

/** The account a session token belongs to, or null. Expired tokens are dropped. */
function sessionAccount(token) {
  const d = raw();
  const key = String(token || '');
  if (!key) return null;
  const rec = d.sessions[key];
  if (!rec) return null;
  if (Date.now() - (rec.ts || 0) > SESSION_TTL) {
    delete d.sessions[key];
    save();
    return null;
  }
  return d.accounts.find((a) => a.id === rec.accountId) || null;
}

function destroySession(token) {
  const d = raw();
  const key = String(token || '');
  if (!key || !d.sessions[key]) return false;
  delete d.sessions[key];
  save();
  return true;
}

/** Sign out everywhere else — used when a password changes. */
function destroyOtherSessions(accountId, keepToken) {
  const d = raw();
  let removed = 0;
  for (const [token, rec] of Object.entries(d.sessions)) {
    if (rec && rec.accountId === accountId && token !== keepToken) {
      delete d.sessions[token];
      removed += 1;
    }
  }
  if (removed) save();
  return removed;
}

function setSettings(patch) {
  Object.assign(load().settings, patch);
  save();
}

// ---- favorites -------------------------------------------------------------

/** Every read hands back only entries this catalogue can open. */
const animeOnly = (list) => list.filter((e) => isAnime(e));

function listFavorites() {
  return animeOnly(load().favorites);
}

function toggleFavorite(entry) {
  const d = load();
  const i = d.favorites.findIndex((f) => String(f.malId) === String(entry.malId));
  if (i >= 0) {
    d.favorites.splice(i, 1);
    save();
    return { added: false, favorites: listFavorites() };
  }
  d.favorites.unshift({
    malId: entry.malId,
    title: entry.title,
    poster: entry.poster || '',
    ts: Date.now(),
  });
  save();
  return { added: true, favorites: listFavorites() };
}

function removeFavorite(malId) {
  const d = load();
  // Filtering by `malId` already spares the films — they have none.
  d.favorites = d.favorites.filter((f) => String(f.malId) !== String(malId));
  save();
  return listFavorites();
}

// ---- saved songs and playlists (the Music tab) ------------------------------
//
// Both are plain lists of *whole tracks* rather than references. A track comes
// from AnimeThemes, which is a third party; a saved song that only stored an id
// would need that service to be up (and to still know the id) to be rendered at
// all. Storing the track means the Saved shelf and every playlist paint and play
// instantly and offline-of-metadata, and the only thing that ever needs the
// network is the media itself.

/** Ceilings, so a runaway client cannot grow data.json without bound. */
const MAX_SONGS = 500;
const MAX_PLAYLISTS = 60;
const MAX_PLAYLIST_TRACKS = 200;
const MAX_PLAYLIST_NAME = 60;

function listSongs() {
  return load().songs;
}

function toggleSong(track) {
  const d = load();
  const i = d.songs.findIndex((s) => String(s.id) === String(track.id));
  if (i >= 0) {
    d.songs.splice(i, 1);
    save();
    return { added: false, songs: d.songs };
  }
  if (d.songs.length >= MAX_SONGS) d.songs.length = MAX_SONGS - 1;
  d.songs.unshift({ ...track, ts: Date.now() });
  save();
  return { added: true, songs: d.songs };
}

function listPlaylists() {
  return load().playlists;
}

function getPlaylist(id) {
  return load().playlists.find((p) => String(p.id) === String(id)) || null;
}

/** A short, URL-safe, collision-free id — it travels in a hash route. */
function makePlaylistId() {
  const d = load();
  for (let i = 0; i < 20; i++) {
    const id = crypto.randomBytes(4).toString('hex');
    if (!d.playlists.some((p) => p.id === id)) return id;
  }
  return `${Date.now().toString(36)}`;
}

function createPlaylist(name) {
  const d = load();
  const clean = String(name || '').trim().slice(0, MAX_PLAYLIST_NAME) || 'New playlist';
  if (d.playlists.length >= MAX_PLAYLISTS) {
    // Drop the oldest empty one rather than refusing; a playlist with nothing in
    // it is not worth a hard failure.
    const empty = d.playlists.map((p, i) => [p, i]).reverse().find(([p]) => !p.tracks.length);
    if (empty) d.playlists.splice(empty[1], 1);
    else throw new Error(`playlist limit reached (${MAX_PLAYLISTS})`);
  }
  const playlist = { id: makePlaylistId(), name: clean, ts: Date.now(), tracks: [] };
  d.playlists.unshift(playlist);
  save();
  return { playlist, playlists: d.playlists };
}

function renamePlaylist(id, name) {
  const d = load();
  const p = d.playlists.find((x) => String(x.id) === String(id));
  if (!p) return null;
  p.name = String(name || '').trim().slice(0, MAX_PLAYLIST_NAME) || p.name;
  save();
  return { playlist: p, playlists: d.playlists };
}

function deletePlaylist(id) {
  const d = load();
  d.playlists = d.playlists.filter((p) => String(p.id) !== String(id));
  save();
  return { playlists: d.playlists };
}

/** Add or remove one track. Returns the playlist and whether it was added. */
function togglePlaylistTrack(id, track) {
  const d = load();
  const p = d.playlists.find((x) => String(x.id) === String(id));
  if (!p) return null;
  const i = p.tracks.findIndex((t) => String(t.id) === String(track.id));
  if (i >= 0) {
    p.tracks.splice(i, 1);
    save();
    return { added: false, playlist: p };
  }
  if (p.tracks.length >= MAX_PLAYLIST_TRACKS) p.tracks.length = MAX_PLAYLIST_TRACKS - 1;
  p.tracks.push({ ...track, ts: Date.now() });
  save();
  return { added: true, playlist: p };
}

// ---- the viewer's own lists of anime ---------------------------------------

const MAX_LISTS = 24;
const MAX_LIST_NAME = 60;
const MAX_LIST_ITEMS = 500;

function listLists() {
  return load().lists;
}

function getList(id) {
  return load().lists.find((l) => String(l.id) === String(id)) || null;
}

function createList(name) {
  const d = load();
  const clean = String(name || '').trim().slice(0, MAX_LIST_NAME) || 'New list';
  if (d.lists.length >= MAX_LISTS) {
    // Same mercy as playlists: an empty list is not worth a hard failure.
    const empty = d.lists.map((l, i) => [l, i]).reverse().find(([l]) => !l.items.length);
    if (empty) d.lists.splice(empty[1], 1);
    else throw new Error(`list limit reached (${MAX_LISTS})`);
  }
  const list = { id: makePlaylistId(), name: clean, ts: Date.now(), items: [] };
  d.lists.unshift(list);
  save();
  return { list, lists: d.lists };
}

function renameList(id, name) {
  const d = load();
  const l = d.lists.find((x) => String(x.id) === String(id));
  if (!l) return null;
  l.name = String(name || '').trim().slice(0, MAX_LIST_NAME) || l.name;
  save();
  return { list: l, lists: d.lists };
}

function deleteList(id) {
  const d = load();
  d.lists = d.lists.filter((l) => String(l.id) !== String(id));
  save();
  return { lists: d.lists };
}

/** Add or remove one anime from one list. Returns the list and whether it was added. */
function toggleListItem(id, entry) {
  const d = load();
  const l = d.lists.find((x) => String(x.id) === String(id));
  if (!l) return null;
  const malId = String(entry.malId || entry.id || '');
  if (!malId) throw new Error('title id required');
  const i = l.items.findIndex((t) => String(t.malId) === malId);
  if (i >= 0) {
    l.items.splice(i, 1);
    save();
    return { added: false, list: l };
  }
  if (l.items.length >= MAX_LIST_ITEMS) l.items.length = MAX_LIST_ITEMS - 1;
  l.items.push({ malId, title: String(entry.title || ''), poster: String(entry.poster || ''), ts: Date.now() });
  save();
  return { added: true, list: l };
}

// ---- history ---------------------------------------------------------------

function listHistory() {
  // most recently watched first, and only this app's entries — see animeOnly
  return animeOnly([...load().history]).sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

function getHistoryEntry(malId) {
  return load().history.find((h) => String(h.malId) === String(malId)) || null;
}

/** How many episodes of resume state we keep per title. */
const MAX_POSITIONS = 200;

/** Record (or touch) a watched title. Returns the entry. */
function recordWatch({ malId, title, poster, ep, episodeId, lang }) {
  const d = load();
  let entry = d.history.find((h) => String(h.malId) === String(malId));
  if (!entry) {
    entry = {
      malId,
      title,
      poster: poster || '',
      ep,
      episodeId,
      position: 0,
      duration: 0,
      positions: {},
      ts: Date.now(),
    };
    d.history.unshift(entry);
  } else {
    entry.title = title || entry.title;
    if (poster) entry.poster = poster;
    // The title-level `position` belongs to the episode named by `episodeId`.
    // Playing an episode calls this *before* the player has reported a new
    // position, so carrying the old number across an episode change made the
    // next episode open at the previous one's bookmark. Reset only when the
    // episode number changes: switching sources for the same episode keeps
    // its place, and the per-episode map below is untouched either way.
    if (ep != null && Number(entry.ep) !== Number(ep)) {
      entry.position = 0;
      entry.duration = 0;
    }
    entry.ep = ep;
    entry.episodeId = episodeId;
    entry.ts = Date.now();
  }
  if (!entry.positions || typeof entry.positions !== 'object') entry.positions = {};
  if (!entry.watched || typeof entry.watched !== 'object') entry.watched = {};
  // The audio track this title was last played on. Additive: a shelf written by
  // an older build simply has no `lang`, which the stats page reads as unknown.
  if (lang === 'dub' || lang === 'sub') entry.lang = lang;
  save();
  return entry;
}

/**
 * Update resume position for a title *and* the episode it belongs to.
 *
 * The top-level `position` is kept as the "where was I" pointer Home shows;
 * `positions` is the real per-episode record, so switching from episode 3 back
 * to episode 5 resumes *each* of them where they were left, instead of a single
 * shared number that made every episode of a show fight over one bookmark.
 */
function updateProgress(malId, { ep, episodeId, position, duration, lang }) {
  const d = load();
  const entry = d.history.find((h) => String(h.malId) === String(malId));
  if (!entry) return null;
  // A closed player can still deliver its last position report after the next
  // episode has been opened (the unload/teardown flush races the new play
  // request). That report belongs to the *old* episode: keep it in `positions`,
  // but never let it pull the title-level pointer away from the episode that is
  // now on screen. This is what made episode 5 open at episode 4's bookmark.
  const currentEpisodeId = entry.episodeId != null ? String(entry.episodeId) : null;
  const reportEpisodeId = episodeId != null ? String(episodeId) : null;
  const previousEpisodeReport = Boolean(
    reportEpisodeId && currentEpisodeId
      ? reportEpisodeId !== currentEpisodeId
      // Older clients did not send an episode id; their late report still names
      // the episode number, and a lower number is the one already left behind.
      : ep != null && entry.ep != null && Number(ep) < Number(entry.ep)
  );
  if (!previousEpisodeReport) {
    if (typeof position === 'number') entry.position = position;
    if (typeof duration === 'number') entry.duration = duration;
    if (ep != null) entry.ep = ep;
    if (episodeId != null) entry.episodeId = episodeId;
  }
  // Which track this episode is being watched in. Recorded per episode as well
  // as per title, because a viewer switches (a dub-only episode, a sub rewatch)
  // and the stats page counts tracks, not shows.
  const track = lang === 'dub' ? 'dub' : lang === 'sub' ? 'sub' : null;
  if (track && !previousEpisodeReport) entry.lang = track;
  if (episodeId != null && typeof position === 'number') {
    if (!entry.positions || typeof entry.positions !== 'object') entry.positions = {};
    const prev = entry.positions[String(episodeId)] || {};
    entry.positions[String(episodeId)] = {
      position,
      duration: typeof duration === 'number' ? duration : prev.duration || 0,
      ep: ep != null ? ep : prev.ep,
      lang: track || prev.lang,
      ts: Date.now(),
    };
    const keys = Object.keys(entry.positions);
    if (keys.length > MAX_POSITIONS) {
      keys
        .sort((a, b) => (entry.positions[a].ts || 0) - (entry.positions[b].ts || 0))
        .slice(0, keys.length - MAX_POSITIONS)
        .forEach((k) => delete entry.positions[k]);
    }
  }
  if (!previousEpisodeReport) entry.ts = Date.now();
  save();
  return entry;
}

// ---- watch state (which episodes are *finished*) ----------------------------
//
// A position alone cannot tell "started and abandoned" from "watched it twice":
// every episode of a show shares one bookmark number. This is the missing fact
// that makes the library feel tracked — episode checkmarks, an accurate
// Continue-watching shelf, and a Next button that skips what you have seen.

/** Episode numbers a title's viewer has finished, as a plain object map. */
function watchedMap(malId) {
  const entry = getHistoryEntry(malId);
  return (entry && entry.watched) || {};
}

function isWatched(malId, ep) {
  return Boolean(watchedMap(malId)[String(Number(ep) || 0)]);
}

/**
 * Mark one episode finished (or take the mark back).
 *
 * Idempotent on purpose: the player reports its position every five seconds, so
 * a redundant write here would rewrite data.json on every tick.
 */
function markWatched(malId, ep, { watched = true, episodeId = null } = {}) {
  const entry = getHistoryEntry(malId);
  const key = String(Number(ep) || 0);
  if (!entry || !Number(ep)) return null;
  if (!entry.watched || typeof entry.watched !== 'object') entry.watched = {};
  const has = Boolean(entry.watched[key]);
  if (watched === has) return entry; // nothing changed — no write
  if (watched) {
    entry.watched[key] = { ts: Date.now(), episodeId: episodeId != null ? String(episodeId) : null };
  } else {
    delete entry.watched[key];
  }
  entry.ts = Date.now();
  save();
  return entry;
}

/** How many episodes the title has, so "first unwatched" needs no provider call. */
function setEpisodeTotal(malId, total) {
  const entry = getHistoryEntry(malId);
  const n = Math.round(Number(total) || 0);
  if (!entry || !n || entry.total === n) return entry;
  entry.total = n;
  save();
  return entry;
}

/**
 * The episode to play next for one history entry.
 *
 * Mid-episode means "nowhere to go yet" (null); an episode that is finished
 * points at the first episode after it that has not been watched, and a show
 * whose last episode is done reports `finished` so Home can say so instead of
 * offering an episode that does not exist.
 */
function upNext(entry) {
  if (!entry) return { nextEp: null, finished: false };
  const watched = entry.watched || {};
  const total = Math.round(Number(entry.total) || 0);
  const ep = Math.round(Number(entry.ep) || 0);
  const mid = entry.position > 30 && (!entry.duration || entry.position < entry.duration - 20);
  // Mid-episode and unfinished: resume it, suggest nothing further.
  if (mid && !watched[String(ep)]) return { nextEp: null, finished: false };
  // Walk past everything already finished. Without a known episode count the
  // walk stops one ahead — an unbounded scan would be an infinite loop on a
  // fully-watched show whose total we never learned.
  let candidate = ep || 1;
  const limit = total || candidate + 1;
  while (watched[String(candidate)] && candidate < limit) candidate += 1;
  if (candidate > limit || watched[String(candidate)]) {
    return { nextEp: null, finished: Boolean(total) };
  }
  return { nextEp: candidate, finished: false };
}

/**
 * Take the last finished episode back, and put the bookmark on it.
 *
 * "Next episode" is derived from the finished map, so moving `ep` alone would
 * not be enough — the title page would skip straight past an episode that is
 * still marked watched. Undo therefore clears that mark too, which is exactly
 * what "I did not mean to finish that" means. When autoplay already moved to
 * the next episode, the one just before is the finish to take back; when the
 * episode ended without an advance, it is the episode on screen. With nothing
 * finished it still steps the bookmark back one, so the control is never a
 * dead end.
 */
function undoProgress(malId) {
  const d = load();
  const entry = d.history.find((h) => String(h.malId) === String(malId));
  if (!entry) return null;
  const current = Math.round(Number(entry.ep) || 0);
  if (!entry.watched || typeof entry.watched !== 'object') entry.watched = {};
  const watched = entry.watched;
  const onScreen = current > 0 && Boolean(watched[String(current)]);
  const target = onScreen ? current : Math.max(1, current - 1);
  const removed = Boolean(watched[String(target)]);
  delete watched[String(target)];
  // Restore that episode's own bookmark, so leaving and coming back resumes
  // the episode the viewer asked to return to. The per-episode record is the
  // same one the player writes, so a second undo walks the map rather than
  // inventing positions.
  let episodeId = null;
  let saved = null;
  if (entry.positions && typeof entry.positions === 'object') {
    for (const [id, p] of Object.entries(entry.positions)) {
      if (!p || Number(p.ep) !== Number(target)) continue;
      if (!saved || (Number(p.ts) || 0) > (Number(saved.ts) || 0)) {
        saved = p;
        episodeId = id;
      }
    }
  }
  entry.ep = target;
  // A report for the episode that was just left must not pull the pointer
  // forward again. Naming the restored episode keeps updateProgress able to
  // recognise that late report as the old episode.
  if (episodeId != null) entry.episodeId = episodeId;
  else if (target !== current) entry.episodeId = String(target);
  entry.position = saved && typeof saved.position === 'number' ? saved.position : 0;
  entry.duration = saved && typeof saved.duration === 'number' ? saved.duration : 0;
  entry.ts = Date.now();
  save();
  return { entry, ep: target, removed };
}

function deleteHistoryEntry(malId) {
  const d = load();
  // Filtering by `malId` already spares the films — they have none.
  d.history = d.history.filter((h) => String(h.malId) !== String(malId));
  save();
  return listHistory();
}

function clearHistory() {
  // "Clear history" means clear *this app's* history. Emptying the shared array
  // would also delete the film history kept beside it, which the person did not
  // ask for and cannot get back.
  const d = load();
  d.history = d.history.filter((h) => !isAnime(h));
  save();
}

// ---- offline episodes ------------------------------------------------------
//
// The media lives on disk (server/offline/<malId>/<ep>/); this file only keeps
// the index of what was captured, plus the title metadata a download needs to
// be playable with the network unplugged.
//
// Deliberately NOT per account: a downloaded episode is bytes on the stick, not
// a fact about one viewer. Two accounts watching the same show share the file,
// and the shelf that lists it is a property of the device.

const offlineKey = (malId, ep) => `${String(malId)}:${Number(ep) || 0}`;

function listOffline() {
  return Object.values(load().offline || {}).sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

function getOffline(malId, ep) {
  return (load().offline || {})[offlineKey(malId, ep)] || null;
}

function offlineEpisodesFor(malId) {
  return listOffline()
    .filter((o) => String(o.malId) === String(malId))
    .map((o) => Number(o.ep))
    .sort((a, b) => a - b);
}

function saveOffline(entry) {
  const d = raw();
  d.offline[offlineKey(entry.malId, entry.ep)] = entry;
  save();
  return entry;
}

function removeOffline(malId, ep) {
  const d = raw();
  const key = offlineKey(malId, ep);
  const had = Boolean(d.offline[key]);
  delete d.offline[key];
  // Drop the title's stashed metadata once its last episode is gone, so a
  // removed download leaves nothing behind but the media directory's absence.
  const stillThere = Object.values(d.offline).some((o) => String(o.malId) === String(malId));
  if (!stillThere) delete d.offlineTitles[String(malId)];
  save();
  return had;
}

function getOfflineTitle(malId) {
  return (raw().offlineTitles || {})[String(malId)] || null;
}

function saveOfflineTitle(malId, meta) {
  const d = raw();
  d.offlineTitles[String(malId)] = meta;
  save();
  return meta;
}

// ---- the download queue ----------------------------------------------------
//
// The waiting list for offline.js, kept with the shelf so it survives the stick
// being unplugged mid-night. It is device-wide on purpose: the media lands on
// this disk and is shared by everyone who plugs it in, exactly like the
// downloads it produces. See queue.js for the worker that drains it.

function listQueue() {
  return raw().queue || [];
}

function saveQueue(items) {
  const d = raw();
  d.queue = Array.isArray(items) ? items : [];
  save();
  return d.queue;
}

module.exports = {
  DATA_FILE,
  SHARED_DIR,
  LOCAL_ID,
  SHELF_KEYS,
  load,
  save,
  raw,
  withAccount,
  activeAccountId,
  getSettings,
  setSettings,
  // accounts
  publicAccount,
  listAccounts,
  getAccount,
  findAccountByName,
  hasAccounts,
  createAccount,
  adoptLocalShelf,
  updateAccount,
  deleteAccount,
  isHiddenShelfAccount,
  // guests (memory-only — see createGuestAccount)
  createGuestAccount,
  listGuestAccounts,
  sessionGuest,
  enterGuestAccount,
  deleteGuestAccount,
  // households (sub-accounts)
  MAX_PROFILES,
  householdOwner,
  listProfiles,
  addProfile,
  inHousehold,
  removeProfile,
  setLastProfile,
  // firebase identity
  accountForFirebase,
  linkFirebaseUser,
  resumeProfile,
  verifyPassword,
  hashPassword,
  // sessions
  createSession,
  sessionAccount,
  destroySession,
  destroyOtherSessions,
  // shelf data
  listFavorites,
  toggleFavorite,
  removeFavorite,
  listSongs,
  toggleSong,
  listPlaylists,
  getPlaylist,
  createPlaylist,
  renamePlaylist,
  deletePlaylist,
  togglePlaylistTrack,
  listLists,
  getList,
  createList,
  renameList,
  deleteList,
  toggleListItem,
  listHistory,
  getHistoryEntry,
  recordWatch,
  updateProgress,
  watchedMap,
  isWatched,
  markWatched,
  setEpisodeTotal,
  upNext,
  undoProgress,
  listOffline,
  getOffline,
  offlineEpisodesFor,
  saveOffline,
  removeOffline,
  getOfflineTitle,
  saveOfflineTitle,
  listQueue,
  saveQueue,
  deleteHistoryEntry,
  clearHistory,
};
