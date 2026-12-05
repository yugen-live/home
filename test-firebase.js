'use strict';
// test-firebase.js — the two halves of the sign-in feature that can be checked
// without a Firebase project.
//
//   1. ID-token verification. A real RSA key pair stands in for Google's, so
//      every check runs for real: the signature, the unknown key id, the wrong
//      project, the wrong issuer, an expired token, an unsigned one.
//   2. Households. Profiles (sub-accounts) belong to one account, carry no
//      password, stay off the local sign-in wall, and can only be switched into
//      by that account — plus the Firebase link that creates the account the
//      first time a uid is seen and reuses it afterwards.
//
// Run: node test-firebase.js

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A scratch shelf and a scratch Firebase project, both set before the modules
// that read them are loaded.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'yugen-firebase-'));
process.env.YUGEN_DATA_FILE = path.join(DIR, 'data.json');
process.env.YUGEN_OFFLINE_DIR = path.join(DIR, 'offline');
process.env.YUGEN_FIREBASE_API_KEY = 'test-api-key';
process.env.YUGEN_FIREBASE_AUTH_DOMAIN = 'yugen-test.firebaseapp.com';
process.env.YUGEN_FIREBASE_PROJECT_ID = 'yugen-test';
delete process.env.YUGEN_ACCESS_KEY;

const firebase = require('./firebase');
const store = require('./store');

let passed = 0;
let failed = 0;
function ok(cond, label) {
  if (cond) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  } else {
    failed += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${label}`);
  }
}
const eq = (a, b, label) =>
  ok(a === b, `${label}${a === b ? '' : ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`}`);

async function rejects(promiseOrFn, pattern, label) {
  try {
    await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
    ok(false, `${label} (was accepted)`);
  } catch (err) {
    ok(pattern.test(String(err && err.message)), `${label} (${err && err.message})`);
  }
}

(async () => {
  // ---------------------------------------------------------------- tokens
  console.log('\nFirebase ID tokens');

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
  firebase.useKeySource(async () => ({ keys: [jwk] }));

  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = (over = {}) => ({
    iss: 'https://securetoken.google.com/yugen-test',
    aud: 'yugen-test',
    sub: 'uid-abc-123',
    iat: now - 10,
    exp: now + 3600,
    email: 'person@example.com',
    email_verified: true,
    name: 'Person Example',
    picture: 'https://example.com/p.png',
    firebase: { sign_in_provider: 'google.com' },
    ...over,
  });
  function sign(payload, { kid = 'test-key-1', key = privateKey, alg = 'RS256' } = {}) {
    const head = b64({ alg, kid, typ: 'JWT' });
    const body = b64(payload);
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
    return `${head}.${body}.${sig}`;
  }

  const good = await firebase.verifyIdToken(sign(claims()));
  eq(good.uid, 'uid-abc-123', 'a token signed by the project key is accepted');
  eq(good.email, 'person@example.com', 'the email claim is carried through');
  eq(good.provider, 'google.com', 'the provider comes from the token, not from us');
  eq(good.picture, 'https://example.com/p.png', 'the Google avatar is carried through');

  await rejects(() => firebase.verifyIdToken('not-a-token'), /valid Firebase token/, 'a non-JWT is refused');
  await rejects(
    () => firebase.verifyIdToken(sign(claims(), { kid: 'gone' })),
    /unknown key/,
    'an unknown signing key id is refused'
  );
  const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await rejects(
    () => firebase.verifyIdToken(sign(claims(), { key: otherKey })),
    /signature/,
    'a token signed by a different private key is refused'
  );
  const unsigned = `${b64({ alg: 'none', kid: 'test-key-1' })}.${b64(claims())}.`;
  await rejects(() => firebase.verifyIdToken(unsigned), /not signed the way/, 'an unsigned (alg=none) token is refused');
  await rejects(
    () => firebase.verifyIdToken(sign(claims({ aud: 'someone-elses-project' }))),
    /another project/,
    'a token minted for another Firebase project is refused'
  );
  await rejects(
    () => firebase.verifyIdToken(sign(claims({ iss: 'https://securetoken.google.com/other' }))),
    /not issued by this Firebase project/,
    'a token with a foreign issuer is refused'
  );
  await rejects(
    () => firebase.verifyIdToken(sign(claims({ exp: now - 120 }))),
    /expired/,
    'an expired token is refused'
  );
  await rejects(
    () => firebase.verifyIdToken(sign(claims({ iat: now + 600, exp: now + 7200 }))),
    /future/,
    'a token issued in the future is refused'
  );
  await rejects(
    () => firebase.verifyIdToken(sign(claims({ sub: '' }))),
    /does not name a user/,
    'a token with no subject is refused'
  );
  ok(firebase.enabled(), 'Firebase counts as configured once the web config is present');
  eq(firebase.publicConfig().projectId, 'yugen-test', 'the public config is exposed for the browser');

  // -------------------------------------------------------------- households
  console.log('\nProfiles (sub-accounts)');

  const owner = store.createAccount({ username: 'owner', password: 'ownerpass' });
  eq(owner.owner, true, 'a new account owns itself');
  ok(owner.hasPassword, 'a local account keeps its own password');

  const profile = store.addProfile(store.getAccount(owner.id), { username: 'kid' });
  eq(profile.owner, false, 'a profile belongs to the account that made it');
  eq(profile.hasPassword, false, 'a profile has no password of its own');
  eq(store.listProfiles(store.getAccount(owner.id)).length, 2, 'the household lists the account and its profile');
  ok(
    store.listAccounts().every((a) => a.id !== profile.id),
    'a profile never appears on the local sign-in wall'
  );
  eq(store.findAccountByName('kid'), null, 'a profile is not a local sign-in target');

  const stranger = store.createAccount({ username: 'stranger', password: 'strangerpass' });
  ok(
    !store.inHousehold(store.getAccount(stranger.id), profile.id),
    'another account cannot switch into that profile'
  );
  ok(store.inHousehold(store.getAccount(owner.id), profile.id), 'the owning account can');
  ok(
    store.inHousehold(store.getAccount(profile.id), owner.id),
    'a profile belongs to the same household as its owner'
  );

  for (let i = 3; i <= 7; i += 1) store.addProfile(store.getAccount(owner.id), { username: `p${i}` });
  let capped = '';
  try {
    store.addProfile(store.getAccount(owner.id), { username: 'overflow' });
  } catch (err) {
    capped = err.message;
  }
  ok(/holds 6 profiles/.test(capped), `the profile cap is enforced (${capped})`);

  eq(
    store.removeProfile(store.getAccount(stranger.id), profile.id).error,
    'That profile is not part of this account',
    'a stranger cannot remove a profile they do not own'
  );
  ok(store.removeProfile(store.getAccount(owner.id), owner.id).error, 'the account itself is not a profile to remove');
  ok(store.removeProfile(store.getAccount(owner.id), profile.id).ok, 'the owner can remove a profile');

  // ---------------------------------------------------------- firebase link
  console.log('\nFirebase accounts');

  const linked = store.linkFirebaseUser({
    uid: 'uid-abc-123',
    email: 'person@example.com',
    name: 'Person Example',
    picture: 'https://example.com/p.png',
  });
  eq(linked.created, true, 'the first sign-in creates the local account');
  eq(linked.account.username, 'Person Example', 'the provider display name becomes the profile name');
  ok(!linked.account.password, 'a Firebase account stores no local password');

  const again = store.linkFirebaseUser({ uid: 'uid-abc-123', email: 'person@example.com' });
  eq(again.created, false, 'the next sign-in reuses the same account');
  eq(again.account.id, linked.account.id, 'so the shelf comes back with it');
  eq(store.accountForFirebase('uid-abc-123').id, linked.account.id, 'the uid is the link');
  ok(
    store.listAccounts().every((a) => a.firebaseUid === undefined),
    'a Firebase account stays off the local sign-in wall'
  );
  eq(store.findAccountByName('Person Example'), null, 'and is not a local sign-in target');

  const tv = store.addProfile(store.getAccount(linked.account.id), { username: 'TV room' });
  eq(store.listProfiles(store.getAccount(linked.account.id)).length, 2, 'a Firebase account holds profiles');
  store.setLastProfile(linked.account.id, tv.id);
  eq(
    store.resumeProfile(store.getAccount(linked.account.id)).id,
    tv.id,
    'the next sign-in resumes the profile last used'
  );
  store.removeProfile(store.getAccount(linked.account.id), tv.id);
  eq(
    store.resumeProfile(store.getAccount(linked.account.id)).id,
    linked.account.id,
    'a removed profile sends the next sign-in back to the account'
  );

  // ------------------------------------------------- the route, end to end
  console.log('\n/api/auth/firebase');

  const server = require('./server');
  const KEY = '123456';
  const started = await server.createServer({ port: 0, host: '127.0.0.1', token: KEY });
  const base = `http://127.0.0.1:${started.port}`;
  const call = async (route, { method = 'GET', body, session } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Yugen-Token': KEY,
        ...(session ? { 'X-Yugen-Session': session } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  let r = await call('/api/auth/config');
  ok(
    r.status === 200 && r.json.firebase && r.json.firebase.projectId === 'yugen-test',
    'the browser can read the Firebase config'
  );

  const token = sign(claims({ sub: 'uid-server-999', name: 'Server Person', email: 'server@example.com' }));
  r = await call('/api/auth/firebase', { method: 'POST', body: { idToken: token } });
  ok(r.status === 200 && Boolean(r.json.session), 'a verified token returns a session');
  eq(r.json.account.username, 'Server Person', 'the session belongs to the linked account');
  eq(r.json.profiles.length, 1, 'a brand-new account starts with one profile');
  eq(r.json.created, true, 'the first sign-in reports the account as new');
  const session = r.json.session;

  r = await call('/api/account/profiles', { session });
  eq(r.json.profiles.length, 1, 'the household lists its one profile');
  eq(r.json.canAdd, true, 'the account holder may add profiles');

  r = await call('/api/account/profiles/switch', { method: 'POST', session, body: { id: 'someone-elses' } });
  eq(r.status, 403, 'switching into a profile outside the household is refused');

  r = await call('/api/account/profiles', { method: 'POST', session, body: { username: 'Kids' } });
  ok(r.status === 200 && Boolean(r.json.profile), 'a profile can be added');
  eq(r.json.profiles.length, 2, 'and the household grows');
  const kidsId = r.json.profile.id;

  r = await call('/api/account/profiles/switch', { method: 'POST', session, body: { id: kidsId } });
  ok(r.status === 200 && r.json.session && r.json.session !== session, 'switching mints a new session');
  eq(r.json.account.id, kidsId, 'and lands in that profile');

  r = await call('/api/account/profiles', { session: '' });
  eq(r.status, 401, 'profiles need a session');

  r = await call('/api/auth/firebase', { method: 'POST', body: { idToken: sign(claims({ exp: now - 60 })) } });
  eq(r.status, 401, 'an expired token is refused by the route');

  r = await call('/api/auth/firebase', { method: 'POST', body: { idToken: token } });
  eq(r.json.account.id, kidsId, 'signing in again resumes the profile last used');

  started.server.close();
  await new Promise((resolve) => started.server.once('close', resolve));

  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('\nFATAL', err);
  process.exit(1);
});
