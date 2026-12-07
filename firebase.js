'use strict';
// firebase.js — Firebase sign-in, trusted only as far as we can verify it.
//
// The browser talks to Firebase itself (Google, or email and password) and comes
// back with an ID token. That token is a signed JWT, and this module is the only
// thing that decides whether it is real: RS256 against Google's published keys,
// this project as the audience AND the issuer, and an expiry that has not
// passed. Nothing else in the app has to trust the browser's word for who
// somebody is.
//
// Deliberately no admin SDK and no dependency: node's own crypto verifies the
// signature, and the key set is fetched once and cached. Configuration comes
// from the environment; when it is absent, Firebase sign-in is simply off and
// the app's local accounts carry on as before.

const crypto = require('crypto');
const { FetchError } = require('./lib/fetchx');

const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
// Google rotates these keys slowly. Cached for six hours, refetched once
// immediately when a token names a key id we have never seen (which is what a
// rotation looks like from here).
const KEY_TTL = 6 * 60 * 60 * 1000;
// Firebase tokens are short-lived and the two clocks are not the same clock.
const CLOCK_SKEW = 60 * 1000;

// env name -> the key the browser's initializeApp() expects.
const ENV_KEYS = {
  apiKey: 'YUGEN_FIREBASE_API_KEY',
  authDomain: 'YUGEN_FIREBASE_AUTH_DOMAIN',
  projectId: 'YUGEN_FIREBASE_PROJECT_ID',
  appId: 'YUGEN_FIREBASE_APP_ID',
  messagingSenderId: 'YUGEN_FIREBASE_MESSAGING_SENDER_ID',
  storageBucket: 'YUGEN_FIREBASE_STORAGE_BUCKET',
};

function config() {
  const out = {};
  for (const [key, name] of Object.entries(ENV_KEYS)) {
    const value = String(process.env[name] || '').trim();
    if (value) out[key] = value;
  }
  return out;
}

/**
 * Is sign-in configured? The web config is public by design (it ships to every
 * browser), so this is a feature flag, not a secret.
 */
function enabled() {
  const c = config();
  return Boolean(c.apiKey && c.authDomain && c.projectId);
}

/** What index.html's sign-in screen needs to initialize the client SDK. */
function publicConfig() {
  return enabled() ? config() : null;
}

// ---------------------------------------------------------------------------
// Google's signing keys

let keySource = async () => {
  const res = await fetch(JWKS_URL, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`key set answered HTTP ${res.status}`);
  return res.json();
};

let keySet = null;
let keySetAt = 0;

/** Replace the key source (tests sign their own tokens; production uses Google). */
function useKeySource(fn) {
  keySource = fn;
  keySet = null;
  keySetAt = 0;
}

async function keys({ force = false } = {}) {
  if (!force && keySet && Date.now() - keySetAt < KEY_TTL) return keySet;
  const fetched = await keySource();
  keySet = fetched && Array.isArray(fetched.keys) ? fetched : { keys: [] };
  keySetAt = Date.now();
  return keySet;
}

// ---------------------------------------------------------------------------
// token verification

const bad = (message) => new FetchError(message, { status: 401 });

function decodeSegment(segment) {
  return JSON.parse(Buffer.from(String(segment), 'base64url').toString('utf8'));
}

/**
 * Verify a Firebase ID token and return the few claims the app stores.
 *
 * Every check below is one an attacker would otherwise get to skip: the
 * algorithm (so a `none` token cannot pass), the signature against Google's key
 * for that key id, the project as audience and issuer (so a token minted for
 * somebody else's Firebase project cannot enter this one), the expiry, and a
 * issue time that is not in the future.
 */
async function verifyIdToken(idToken) {
  if (!enabled()) throw new FetchError('Firebase sign-in is not configured on this server', { status: 503 });
  const parts = String(idToken || '').trim().split('.');
  if (parts.length !== 3) throw bad('That sign-in token is not a valid Firebase token');

  let header;
  let payload;
  try {
    header = decodeSegment(parts[0]);
    payload = decodeSegment(parts[1]);
  } catch {
    throw bad('That sign-in token could not be read');
  }
  if (!header || header.alg !== 'RS256' || !header.kid) {
    throw bad('That sign-in token is not signed the way Firebase signs them');
  }

  const signature = Buffer.from(parts[2], 'base64url');
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const keyFor = async (set) => (set.keys || []).find((k) => k && k.kid === header.kid);

  let jwk = await keyFor(await keys());
  if (!jwk) jwk = await keyFor(await keys({ force: true }));
  if (!jwk) throw bad('That sign-in token was signed with an unknown key');

  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    ok = crypto.verify('RSA-SHA256', signed, key, signature);
  } catch {
    ok = false;
  }
  if (!ok) throw bad('That sign-in token failed its signature check');

  const c = config();
  if (payload.aud !== c.projectId) throw bad('That sign-in token belongs to another project');
  if (payload.iss !== `https://securetoken.google.com/${c.projectId}`) {
    throw bad('That sign-in token was not issued by this Firebase project');
  }
  const now = Date.now();
  const exp = Number(payload.exp) * 1000;
  if (!Number.isFinite(exp) || exp + CLOCK_SKEW < now) throw bad('That sign-in token has expired');
  const iat = Number(payload.iat) * 1000;
  if (Number.isFinite(iat) && iat - CLOCK_SKEW > now) {
    throw bad('That sign-in token was issued in the future');
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
    throw bad('That sign-in token does not name a user');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : '',
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name : '',
    picture: typeof payload.picture === 'string' ? payload.picture : '',
    provider: (payload.firebase && payload.firebase.sign_in_provider) || 'firebase',
  };
}

module.exports = {
  enabled,
  config,
  publicConfig,
  verifyIdToken,
  // Test seams: sign your own token against your own key set.
  useKeySource,
  JWKS_URL,
  ENV_KEYS,
};
