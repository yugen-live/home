/* ==========================================================================
   Yūgen static edition — accounts
   --------------------------------------------------------------------------
   Firebase Authentication gives the site real accounts without a server, and
   the Realtime Database keeps each account's list. Everything here degrades to
   the browser-only shelf: if the SDK cannot load, if the rules are still
   closed, or if there is no network, saving keeps working locally.

   The database shape is deliberately small:
     users/<uid>/list/<animeId> = { id, title, cover, status, addedAt, … }
     users/<uid>/removed/<animeId> = <timestamp of the deletion>
   ========================================================================== */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  updateProfile,
  linkWithPopup
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { getDatabase, ref, get, set, onValue } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';

(function () {
  'use strict';

  var cfg = window.YUGEN_FIREBASE;
  var lib = window.Yugen && window.Yugen.library;
  if (!cfg || !lib) return;

  var app, auth, db;
  try {
    app = initializeApp(cfg);
    auth = getAuth(app);
    db = getDatabase(app);
  } catch (err) {
    if (window.console) console.warn('[yugen] Firebase did not start:', err && err.message);
    return;
  }

  var el = {
    btn: document.getElementById('accountBtn'),
    avatar: document.getElementById('accountAvatar'),
    text: document.getElementById('accountText'),
    dialog: document.getElementById('accountDialog'),
    title: document.getElementById('accountTitle'),
    body: document.getElementById('accountBody')
  };

  var MESSAGES = {
    'auth/invalid-credential': 'That email and password do not match an account.',
    'auth/invalid-login-credentials': 'That email and password do not match an account.',
    'auth/wrong-password': 'That password is not right.',
    'auth/user-not-found': 'No account uses that email yet — create one below.',
    'auth/invalid-email': 'That email address is not valid.',
    'auth/email-already-in-use': 'An account already uses that email — sign in instead.',
    'auth/weak-password': 'Use at least 6 characters for the password.',
    'auth/missing-password': 'Enter your password.',
    'auth/too-many-requests': 'Too many attempts. Wait a minute and try again.',
    'auth/popup-closed-by-user': 'The Google window closed before finishing.',
    'auth/cancelled-popup-request': 'Another Google window is already open.',
    'auth/popup-blocked': 'The browser blocked the Google window. Allow pop-ups for this site.',
    'auth/unauthorized-domain': 'Google sign-in needs this site’s address added in Firebase → Authentication → Authorized domains. Email and password work now.',
    'auth/operation-not-allowed': 'That sign-in method is turned off in the Firebase console.',
    'auth/network-request-failed': 'No connection to Firebase. Check your network and try again.',
    'auth/internal-error': 'Firebase did not answer. Try again in a moment.',
    'auth/provider-already-linked': 'Google is already linked to this account.',
    'auth/credential-already-in-use': 'That Google account already belongs to another Yūgen account.',
    'auth/requires-recent-login': 'Sign out and back in, then link Google straight away.'
  };

  /* The owner's email is tied to the WHAEL account: whichever sign-in method
     reaches it, the name shown is Whael. */
  var OWNER_EMAIL = 'local.whael@gmail.com';

  var STATUS_TEXT = {
    connecting: 'Connecting to your account…',
    synced: 'Synced — your list follows this account on every device.',
    local: 'Saved on this device. Cloud sync needs the database rules from SETUP.md.',
    offline: 'Saved on this device — Firebase could not be reached.'
  };

  var sync = { uid: null, stop: null, status: 'off', error: '', timer: null };
  var shownUid;
  var mode = 'signin';
  var busy = false;

  /* The official four-colour Google mark, inline so the button needs no
     extra request and works from a file:// preview. */
  var GOOGLE_ICON = '<svg class="gicon" viewBox="0 0 48 48" width="20" height="20" aria-hidden="true" focusable="false">' +
    '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
    '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
    '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
    '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>' +
    '</svg>';

  /* ------------------------------------------------------------- helpers */

  function escape(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function isOwner(user) {
    return String((user && user.email) || '').toLowerCase() === OWNER_EMAIL;
  }

  function displayName(user) {
    if (!user) return 'Account';
    var custom = window.Yugen && window.Yugen.profile ? window.Yugen.profile.name() : '';
    if (custom) return custom;
    if (isOwner(user)) return 'Whael';
    var named = (user.displayName || '').trim();
    if (named) return named;
    var mail = (user.email || '').split('@')[0];
    return mail || 'Account';
  }

  function initial(user) {
    return (displayName(user).charAt(0) || '?').toUpperCase();
  }

  function authMessage(err) {
    if (!err) return 'Something went wrong. Try again.';
    return MESSAGES[err.code] || err.message || 'Something went wrong. Try again.';
  }

  function isDenied(err) {
    var text = String((err && (err.code || err.message)) || '');
    return /permission|denied/i.test(text);
  }

  function setMessage(text, ok) {
    var node = el.body && el.body.querySelector('[data-msg]');
    if (!node) return;
    node.textContent = text || '';
    node.classList.toggle('is-ok', Boolean(ok));
  }

  function setBusy(value) {
    busy = value;
    var google = el.body && el.body.querySelector('.btn-google');
    if (google) {
      google.disabled = value;
      google.classList.toggle('is-busy', value);
      var label = google.querySelector('[data-google-label]');
      if (label) label.textContent = value ? 'Opening Google…' : 'Continue with Google';
    }
    var submit = el.body && el.body.querySelector('[data-submit]');
    if (!submit) return;
    submit.disabled = value;
    submit.textContent = value ? 'Working…' : (mode === 'signup' ? 'Create account' : 'Sign in');
  }

  function paintStatus() {
    if (!el.body) return;
    var node = el.body.querySelector('[data-sync]');
    var retry = el.body.querySelector('[data-retry]');
    var signedIn = Boolean(auth.currentUser);
    if (node) {
      node.dataset.state = sync.status || 'off';
      node.textContent = signedIn ? (STATUS_TEXT[sync.status] || STATUS_TEXT.connecting) : '';
    }
    if (retry) retry.hidden = !(signedIn && (sync.status === 'local' || sync.status === 'offline'));
  }

  function paintCount() {
    var node = el.body && el.body.querySelector('[data-count]');
    if (!node) return;
    var count = lib.counts().all;
    node.textContent = count + ' title' + (count === 1 ? '' : 's');
  }

  /* ---------------------------------------------------------------- views */

  function signedOutHtml() {
    var signup = mode === 'signup';
    return '' +
      '<p class="sheet-lead">Sign in and your list follows you to any device. Without an account it stays in this browser.</p>' +
      '<button class="btn btn-google" type="button" data-auth="google">' +
        GOOGLE_ICON +
        '<span data-google-label>Continue with Google</span>' +
        '<span class="gspin" aria-hidden="true"></span>' +
      '</button>' +
      '<p class="account-or"><span>or use email</span></p>' +
      '<form id="emailForm" class="account-form" novalidate>' +
        '<label class="field"><span class="field-label">Email</span>' +
          '<input class="input" name="email" type="email" inputmode="email" autocomplete="email" placeholder="you@example.com" required />' +
        '</label>' +
        '<label class="field"><span class="field-label">Password</span>' +
          '<input class="input" name="password" type="password" autocomplete="' + (signup ? 'new-password' : 'current-password') + '" placeholder="At least 6 characters" minlength="6" required />' +
        '</label>' +
        '<label class="field" data-signup' + (signup ? '' : ' hidden') + '><span class="field-label">Display name</span>' +
          '<input class="input" name="name" type="text" autocomplete="nickname" placeholder="What friends see" />' +
        '</label>' +
        '<p class="account-msg" data-msg role="alert"></p>' +
        '<div class="sheet-row">' +
          '<button class="btn btn-primary" type="submit" data-submit>' + (signup ? 'Create account' : 'Sign in') + '</button>' +
          '<button class="btn btn-quiet" type="button" data-auth="mode">' + (signup ? 'I already have one' : 'Create account') + '</button>' +
        '</div>' +
      '</form>' +
      '<button class="link-btn" type="button" data-auth="reset"' + (signup ? ' hidden' : '') + '>Forgot your password?</button>' +
      '<p class="sheet-foot">Your list syncs to every device you sign in on.</p>';
  }

  function signedInHtml(user) {
    var count = lib.counts().all;
    var providers = user.providerData || [];
    var hasGoogle = providers.some(function (p) { return p.providerId === 'google.com'; });
    var hasPassword = providers.some(function (p) { return p.providerId === 'password'; });
    var canLinkGoogle = hasPassword && !hasGoogle;
    return '' +
      '<div class="account-card">' +
        '<span class="account-avatar big" aria-hidden="true">' + escape(initial(user)) + '</span>' +
        '<div><strong>' + escape(displayName(user)) +
          (isOwner(user) ? ' <span class="owner-tag">Owner</span>' : '') + '</strong>' +
          '<span class="muted">' + escape(user.email || '') + '</span></div>' +
      '</div>' +
      '<p class="account-sync" data-sync data-state="' + escape(sync.status) + '"></p>' +
      '<div class="sheet-row">' +
        '<button class="btn btn-ghost" type="button" data-auth="profile">Edit profile</button>' +
        '<button class="btn btn-ghost" type="button" data-auth="signout">Sign out</button>' +
        '<button class="btn btn-quiet" type="button" data-auth="retry" data-retry hidden>Retry sync</button>' +
        (canLinkGoogle ? '<button class="btn btn-quiet" type="button" data-auth="link">Link Google</button>' : '') +
      '</div>' +
      (canLinkGoogle
        ? '<p class="account-hint">Linked sign-in means Google and this email open the same account.</p>'
        : '') +
      '<p class="sheet-foot"><span data-count>' + count + ' title' + (count === 1 ? '' : 's') + '</span> on this account.</p>';
  }

  function paintBody(user) {
    if (!el.body) return;
    busy = false;
    el.body.innerHTML = user ? signedInHtml(user) : signedOutHtml();
    if (el.title) el.title.textContent = user ? 'Your account' : 'Sign in';
    paintStatus();
  }

  function show(user, force) {
    var uid = user ? user.uid : null;
    if (el.btn) {
      el.btn.hidden = false;
      el.text.textContent = user ? displayName(user) : 'Sign in';
      el.text.title = user ? (user.email || displayName(user)) : '';
      el.avatar.textContent = user ? initial(user) : '';
      el.avatar.classList.toggle('is-empty', !user);
      el.btn.setAttribute('aria-label', user ? 'Account — ' + (user.email || displayName(user)) : 'Sign in');
    }
    if (window.Yugen && window.Yugen.profile) {
      window.Yugen.profile.setUser(user ? {
        name: displayName(user),
        email: user.email || '',
        owner: isOwner(user)
      } : null);
    }
    if (force || shownUid !== uid) {
      shownUid = uid;
      paintBody(user);
    }
    paintStatus();
  }

  function applyMode() {
    var signup = mode === 'signup';
    if (!el.body) return;
    var extra = el.body.querySelector('[data-signup]');
    if (extra) extra.hidden = !signup;
    var submit = el.body.querySelector('[data-submit]');
    if (submit && !busy) submit.textContent = signup ? 'Create account' : 'Sign in';
    var toggle = el.body.querySelector('[data-auth="mode"]');
    if (toggle) toggle.textContent = signup ? 'I already have one' : 'Create account';
    var password = el.body.querySelector('input[name="password"]');
    if (password) password.autocomplete = signup ? 'new-password' : 'current-password';
    var reset = el.body.querySelector('[data-auth="reset"]');
    if (reset) reset.hidden = signup;
    setMessage('');
  }

  function openDialog() {
    if (!el.dialog) return;
    if (!auth.currentUser) mode = 'signin';
    show(auth.currentUser, true);
    if (typeof el.dialog.showModal === 'function') {
      if (!el.dialog.open) el.dialog.showModal();
    } else {
      el.dialog.setAttribute('open', 'open');
    }
    var first = el.dialog.querySelector('input[name="email"]');
    if (first && !auth.currentUser) setTimeout(function () { first.focus(); }, 60);
  }

  function closeDialog() {
    if (!el.dialog) return;
    if (typeof el.dialog.close === 'function' && el.dialog.open) el.dialog.close();
    else el.dialog.removeAttribute('open');
  }

  /* ----------------------------------------------------------------- sync */

  function stopSync() {
    clearTimeout(sync.timer);
    if (sync.stop) {
      try { sync.stop(); } catch (err) { /* already detached */ }
    }
    sync.stop = null;
    sync.uid = null;
  }

  async function push() {
    if (!sync.uid) return;
    try {
      await set(ref(db, 'users/' + sync.uid), {
        list: lib.snapshot(),
        removed: lib.tombstones()
      });
      sync.status = 'synced';
      sync.error = '';
    } catch (err) {
      sync.status = isDenied(err) ? 'local' : 'offline';
      sync.error = String((err && (err.code || err.message)) || '');
    }
    paintStatus();
    paintCount();
  }

  async function startSync(user) {
    stopSync();
    sync.uid = user.uid;
    sync.status = 'connecting';
    sync.error = '';
    lib.setScope(user.uid);
    paintStatus();

    var node = ref(db, 'users/' + user.uid);
    try {
      var snap = await get(node);
      var value = (snap && snap.exists()) ? snap.val() : {};
      lib.merge(lib.fromRemote(value.list), value.removed || null);
      await push();

      sync.stop = onValue(node, function (snapshot) {
        var remote = (snapshot && snapshot.exists()) ? snapshot.val() : {};
        if (lib.merge(lib.fromRemote(remote.list), remote.removed || null)) push();
      }, function (err) {
        sync.status = isDenied(err) ? 'local' : 'offline';
        sync.error = String((err && (err.code || err.message)) || '');
        paintStatus();
      });
    } catch (err) {
      sync.status = isDenied(err) ? 'local' : 'offline';
      sync.error = String((err && (err.code || err.message)) || '');
    }
    paintStatus();
  }

  /* -------------------------------------------------------------- actions */

  async function onGoogle() {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      var provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(auth, provider);
      closeDialog();
    } catch (err) {
      setMessage(authMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onEmailSubmit(form) {
    if (busy) return;
    var email = (form.elements.email && form.elements.email.value || '').trim();
    var password = (form.elements.password && form.elements.password.value) || '';
    var name = (form.elements.name && form.elements.name.value || '').trim();

    if (!email) { setMessage('Enter your email address.'); form.elements.email.focus(); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setMessage('That email address is not valid.'); form.elements.email.focus(); return; }
    if (password.length < 6) { setMessage('Use at least 6 characters for the password.'); form.elements.password.focus(); return; }

    setBusy(true);
    setMessage(mode === 'signup' ? 'Creating your account…' : 'Signing in…', true);
    try {
      if (mode === 'signup') {
        var created = await createUserWithEmailAndPassword(auth, email, password);
        if (name && created.user) {
          try { await updateProfile(created.user, { displayName: name }); } catch (err) { /* the account is fine */ }
        }
        show(auth.currentUser, true);
      } else {
        await signInWithEmailAndPassword(auth, email, password);
        closeDialog();
      }
    } catch (err) {
      setMessage(authMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onReset() {
    var input = el.body && el.body.querySelector('input[name="email"]');
    var email = (input && input.value || '').trim();
    if (!email) { setMessage('Type your email first, then tap reset.'); if (input) input.focus(); return; }
    setBusy(true);
    try {
      await sendPasswordResetEmail(auth, email);
      setMessage('If that email has an account, a reset link is on its way.', true);
    } catch (err) {
      if (err && err.code === 'auth/user-not-found') {
        setMessage('If that email has an account, a reset link is on its way.', true);
      } else {
        setMessage(authMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function onLinkGoogle() {
    if (busy || !auth.currentUser) return;
    setBusy(true);
    setMessage('');
    try {
      var provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await linkWithPopup(auth.currentUser, provider);
      setMessage('Google is now linked — either sign-in method opens this account.', true);
      show(auth.currentUser, true);
    } catch (err) {
      setMessage(authMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSignOut() {
    try {
      await signOut(auth);
      mode = 'signin';
      closeDialog();
    } catch (err) {
      setMessage(authMessage(err));
    }
  }

  function onRetry() {
    if (auth.currentUser) startSync(auth.currentUser);
  }

  /* --------------------------------------------------------------- wiring */

  if (el.btn) el.btn.addEventListener('click', openDialog);

  if (el.dialog) {
    el.dialog.addEventListener('click', function (event) {
      var action = event.target.closest('[data-auth]');
      if (action) {
        event.preventDefault();
        var name = action.dataset.auth;
        if (name === 'google') onGoogle();
        else if (name === 'mode') {
          mode = mode === 'signup' ? 'signin' : 'signup';
          applyMode();
          var field = el.body && el.body.querySelector('input[name="name"]');
          if (field && mode === 'signup') field.focus();
        } else if (name === 'reset') onReset();
        else if (name === 'signout') onSignOut();
        else if (name === 'profile') {
          closeDialog();
          if (location.hash === '#/profile') {
            window.dispatchEvent(new CustomEvent('yugen:profile-user'));
          } else {
            location.hash = '#/profile';
          }
        }
        else if (name === 'link') onLinkGoogle();
        else if (name === 'retry') onRetry();
        return;
      }
      if (event.target === el.dialog) closeDialog();
    });

    el.dialog.addEventListener('submit', function (event) {
      if (event.target && event.target.id === 'emailForm') {
        event.preventDefault();
        onEmailSubmit(event.target);
      }
    });

    var closeButton = el.dialog.querySelector('[data-close-account]');
    if (closeButton) closeButton.addEventListener('click', closeDialog);
  }

  window.addEventListener('yugen:profile-changed', function () {
    show(auth.currentUser, true);
  });

  window.addEventListener('yugen:library-changed', function () {
    if (el.body) paintCount();
    if (!sync.uid || sync.status === 'local') return;
    clearTimeout(sync.timer);
    sync.timer = setTimeout(push, 800);
  });

  onAuthStateChanged(auth, function (user) {
    if (user) {
      startSync(user);
    } else {
      stopSync();
      sync.status = 'off';
      lib.setScope(null);
    }
    show(user);
  });

  /* Handy when debugging from the console; nothing depends on it. */
  window.Yugen.account = {
    uid: function () { return sync.uid; },
    status: function () { return sync.status; },
    open: openDialog,
    signOut: onSignOut
  };
})();
