/* ==========================================================================
   Yūgen static edition — friends
   --------------------------------------------------------------------------
   Friends, presence, 1:1 chat and watch-party invites, all on the Firebase
   Realtime Database. There is no server on GitHub Pages, so the browser does
   the work and the database rules (database.rules.json) do the policing.

   Database shape:
     profiles/<uid>                      { name, at, owner? }
     index/<sha256(email)>               uid
     presence/<uid>                      { name, at, owner? }   (removed on disconnect)
     requests/<toUid>/<fromUid>          { name, at, owner? }
     friends/<uid>/<friendUid>           { name, at, owner? }   (written both ways on accept)
     chats/<uid>/<friendUid>/messages/<id>  { from, at, text } or { kind:'party', animeId, title }
     chats/<uid>/<friendUid>/seenAt      timestamp the owner last read it

   A message is written into both friends' chat nodes so each side can read its
   own tree. The rules only allow a message whose `from` is the writer and only
   when the two are friends.
   ========================================================================== */
import { getApps, initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getDatabase,
  ref,
  get,
  set,
  update,
  remove,
  onValue,
  onDisconnect,
  push
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';

(function () {
  'use strict';

  var cfg = window.YUGEN_FIREBASE;
  if (!cfg) return;

  var app, auth, db;
  try {
    app = getApps().length ? getApps()[0] : initializeApp(cfg);
    auth = getAuth(app);
    db = getDatabase(app);
  } catch (err) {
    if (window.console) console.warn('[yugen] Friends did not start:', err && err.message);
    return;
  }

  var OWNER_EMAIL = 'local.whael@gmail.com';
  var ONLINE_MS = 120000;
  var MAX_TEXT = 1000;

  var el = {
    btn: document.getElementById('friendsBtn'),
    badge: document.getElementById('friendBadge'),
    dialog: document.getElementById('friendsDialog'),
    title: document.getElementById('friendsTitle'),
    body: document.getElementById('friendsBody')
  };
  if (!el.btn || !el.dialog || !el.body) return;

  var ICON = {
    chat: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5h16v10.5H9l-5 4Z"/></svg>',
    back: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 5 8 12l6.5 7"/></svg>',
    party: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20l4.2-11.2L15.2 16Z"/><path d="M14 4.5v3M19.5 10h-3M18 5l-2 2"/></svg>'
  };

  var state = {
    user: null,
    me: null,
    friends: {},
    requests: {},
    chats: {},
    presence: {},
    view: 'list',
    chatUid: null,
    invite: null,
    invited: {},
    error: '',
    notice: '',
    busy: false,
    draft: '',
    heartbeat: null
  };

  var unsubs = [];

  /* ------------------------------------------------------------- helpers */

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function initial(name) {
    return (String(name || '?').trim().charAt(0) || '?').toUpperCase();
  }

  function emailOf(user) {
    return String((user && user.email) || '').toLowerCase();
  }

  function isOwner(user) {
    return emailOf(user || state.user) === OWNER_EMAIL;
  }

  function myName() {
    var user = state.user;
    if (!user) return 'You';
    var custom = window.Yugen && window.Yugen.profile ? window.Yugen.profile.name() : '';
    if (custom) return custom;
    if (isOwner(user)) return 'Whael';
    var named = String(user.displayName || '').trim();
    return named || emailOf(user).split('@')[0] || 'Friend';
  }

  function friendly(err) {
    var text = String((err && (err.code || err.message)) || err);
    if (/permission|denied/i.test(text)) {
      return 'Cloud rules are not published yet — paste database.rules.json in Firebase.';
    }
    if (/network|offline|unavailable/i.test(text)) {
      return 'Firebase could not be reached. Check your connection.';
    }
    return 'Something went wrong. Try again.';
  }

  function isOnline(uid) {
    var seen = state.presence[uid];
    return Boolean(seen && Date.now() - Number(seen.at || 0) < ONLINE_MS);
  }

  function ownerTag(owner) {
    return owner ? '<span class="owner-tag">Owner</span>' : '';
  }

  function uidForEmail(email) {
    return sha256(email).then(function (hash) {
      return get(ref(db, 'index/' + hash));
    }).then(function (snap) {
      return snap.exists() ? String(snap.val()) : '';
    });
  }

  function sha256(text) {
    var bytes = new TextEncoder().encode(text);
    return crypto.subtle.digest('SHA-256', bytes).then(function (digest) {
      return Array.prototype.map.call(new Uint8Array(digest), function (b) {
        return b.toString(16).padStart(2, '0');
      }).join('');
    });
  }

  /* --------------------------------------------------------------- state */

  function chatOf(uid) {
    return state.chats[uid] || {};
  }

  function messagesOf(uid) {
    var messages = chatOf(uid).messages || {};
    return Object.keys(messages).map(function (key) {
      return Object.assign({ id: key }, messages[key]);
    }).sort(function (a, b) { return Number(a.at || 0) - Number(b.at || 0); });
  }

  function unread(uid) {
    var seen = Number(chatOf(uid).seenAt || 0);
    return messagesOf(uid).filter(function (m) {
      return m.from !== state.me && Number(m.at || 0) > seen;
    }).length;
  }

  function badgeCount() {
    var total = Object.keys(state.requests).length;
    Object.keys(state.chats).forEach(function (uid) { total += unread(uid); });
    return total;
  }

  function setBadge(count) {
    el.badge.hidden = !count;
    el.badge.textContent = count > 9 ? '9+' : String(count);
  }

  function markSeen(uid) {
    if (!state.me || !uid || !unread(uid)) return;
    var at = Date.now();
    set(ref(db, 'chats/' + state.me + '/' + uid + '/seenAt'), at).catch(function () { /* rules or offline */ });
    if (!state.chats[uid]) state.chats[uid] = {};
    state.chats[uid].seenAt = at;
    setBadge(badgeCount());
  }

  /* ------------------------------------------------------------- publish */

  function publishProfile() {
    if (!state.user) return;
    /* Two separate writes: a directory entry that already belongs to another
       account must not stop the profile from being published. */
    set(ref(db, 'profiles/' + state.me), {
      name: myName(),
      at: Date.now(),
      owner: isOwner() || null
    }).catch(function () { /* profile is a nicety, not a blocker */ });

    var email = emailOf(state.user);
    if (!email) return;
    sha256(email).then(function (hash) {
      return set(ref(db, 'index/' + hash), state.me);
    }).catch(function () { /* claim-once: another account already used it */ });
  }

  function startPresence() {
    var node = ref(db, 'presence/' + state.me);
    var payload = function () {
      return { name: myName(), at: Date.now(), owner: isOwner() || null };
    };
    unsubs.push(onValue(ref(db, '.info/connected'), function (snap) {
      if (snap.val() === false) return;
      onDisconnect(node).remove().then(function () {
        return set(node, payload());
      }).catch(function () { /* offline */ });
    }));
    state.heartbeat = setInterval(function () {
      if (state.me) set(node, payload()).catch(function () { /* offline */ });
    }, 60000);
  }

  function listen(uid) {
    unsubs.push(onValue(ref(db, 'friends/' + uid), function (snap) {
      state.friends = snap.val() || {};
      render();
    }, failListener));
    unsubs.push(onValue(ref(db, 'requests/' + uid), function (snap) {
      state.requests = snap.val() || {};
      render();
    }, failListener));
    unsubs.push(onValue(ref(db, 'chats/' + uid), function (snap) {
      state.chats = snap.val() || {};
      if (state.view === 'chat') markSeen(state.chatUid);
      render();
    }, failListener));
    unsubs.push(onValue(ref(db, 'presence'), function (snap) {
      state.presence = snap.val() || {};
      render();
    }, failListener));
  }

  function failListener(err) {
    state.error = friendly(err);
    render();
  }

  function stop() {
    unsubs.forEach(function (stopListening) {
      try { stopListening(); } catch (err) { /* already detached */ }
    });
    unsubs = [];
    clearInterval(state.heartbeat);
    state.heartbeat = null;
    if (state.me) remove(ref(db, 'presence/' + state.me)).catch(function () { /* signed out */ });
  }

  /* --------------------------------------------------------------- views */

  function feedback() {
    if (state.error) return '<p class="friend-msg is-error" role="alert">' + esc(state.error) + '</p>';
    if (state.notice) return '<p class="friend-msg is-ok" role="status">' + esc(state.notice) + '</p>';
    return '';
  }

  function signedOutHtml() {
    return '' +
      '<p class="sheet-lead">Friends, chat and watch-party invites live in your account. Sign in and your list follows you too.</p>' +
      '<button class="btn btn-primary friend-signin" type="button" data-signin>Sign in</button>';
  }

  function listHtml() {
    var friends = Object.keys(state.friends).sort(function (a, b) {
      var an = String((state.friends[a] && state.friends[a].name) || '').toLowerCase();
      var bn = String((state.friends[b] && state.friends[b].name) || '').toLowerCase();
      return an.localeCompare(bn);
    });
    var requests = Object.keys(state.requests);

    return '' +
      '<form class="friend-add" data-add-form>' +
        '<label class="sr-only" for="friendEmail">Friend’s email</label>' +
        '<input class="input" id="friendEmail" name="email" type="email" inputmode="email" autocomplete="off" placeholder="Friend’s email" />' +
        '<button class="btn btn-primary" type="submit"' + (state.busy ? ' disabled' : '') + '>Add</button>' +
      '</form>' +
      feedback() +
      (requests.length
        ? '<section class="friend-block"><h3 class="friend-heading">Requests <span class="panel-count">' + requests.length + '</span></h3><ul class="friend-list">' +
            requests.map(requestRow).join('') + '</ul></section>'
        : '') +
      '<section class="friend-block"><h3 class="friend-heading">Friends <span class="panel-count">' + friends.length + '</span></h3>' +
        (friends.length
          ? '<ul class="friend-list">' + friends.map(friendRow).join('') + '</ul>'
          : '<p class="friend-empty">No friends yet. Add someone by email — they need a Yūgen account.</p>') +
      '</section>' +
      '<p class="friend-foot">Your email is never shown. Friends see your name and whether you are active.</p>';
  }

  function requestRow(uid) {
    var req = state.requests[uid] || {};
    return '' +
      '<li class="friend-row">' +
        '<span class="friend-avatar">' + esc(initial(req.name)) + '</span>' +
        '<span class="friend-main"><strong>' + esc(req.name || 'Someone') + ownerTag(req.owner) + '</strong>' +
          '<span class="friend-state">wants to be friends</span></span>' +
        '<span class="friend-actions">' +
          '<button class="btn btn-primary btn-xs" type="button" data-accept="' + esc(uid) + '">Accept</button>' +
          '<button class="btn btn-quiet btn-xs" type="button" data-decline="' + esc(uid) + '">Decline</button>' +
        '</span>' +
      '</li>';
  }

  function friendRow(uid) {
    var friend = state.friends[uid] || {};
    var online = isOnline(uid);
    var pending = unread(uid);
    return '' +
      '<li class="friend-row">' +
        '<span class="friend-avatar">' + esc(initial(friend.name)) + '</span>' +
        '<span class="friend-main"><strong>' + esc(friend.name || 'Friend') + ownerTag(friend.owner) + '</strong>' +
          '<span class="friend-state ' + (online ? 'is-on' : 'is-off') + '"><i></i>' + (online ? 'Active now' : 'Not available') + '</span></span>' +
        '<button class="icon-btn friend-chat" type="button" data-chat="' + esc(uid) + '" aria-label="Chat with ' + esc(friend.name || 'friend') + '">' +
          ICON.chat + (pending ? '<span class="mini-badge">' + (pending > 9 ? '9+' : pending) + '</span>' : '') +
        '</button>' +
      '</li>';
  }

  function chatHtml() {
    var uid = state.chatUid;
    var friend = state.friends[uid] || { name: 'Friend' };
    var online = isOnline(uid);
    var messages = messagesOf(uid);
    return '' +
      '<div class="chat-head">' +
        '<button class="icon-btn" type="button" data-back aria-label="Back to friends">' + ICON.back + '</button>' +
        '<span class="friend-main"><strong>' + esc(friend.name || 'Friend') + ownerTag(friend.owner) + '</strong>' +
          '<span class="friend-state ' + (online ? 'is-on' : 'is-off') + '"><i></i>' + (online ? 'Active now' : 'Not available') + '</span></span>' +
        '<button class="icon-btn" type="button" data-party-invite aria-label="Invite to a watch party" title="Invite to a watch party">' + ICON.party + '</button>' +
      '</div>' +
      '<div class="chat-body" data-messages>' +
        (messages.length ? messages.map(messageHtml).join('') : '<p class="chat-empty">Say hello — messages appear here.</p>') +
      '</div>' +
      '<form class="chat-form" data-chat-form>' +
        '<label class="sr-only" for="chatInput">Message</label>' +
        '<input class="input" id="chatInput" data-chat-input type="text" maxlength="' + MAX_TEXT + '" autocomplete="off" placeholder="Message ' + esc(friend.name || 'friend') + '…" />' +
        '<button class="btn btn-primary" type="submit">Send</button>' +
      '</form>' +
      feedback();
  }

  function messageHtml(message) {
    var mine = message.from === state.me;
    var time = new Date(Number(message.at || Date.now())).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (message.kind === 'party') {
      return '' +
        '<div class="msg msg-party' + (mine ? ' is-mine' : '') + '">' +
          '<p class="msg-kicker">Watch party</p>' +
          '<strong>' + esc(message.title || 'Anime') + '</strong>' +
          '<div class="msg-actions">' +
            '<a class="btn btn-primary btn-xs" href="#/anime/' + esc(message.animeId) + '" data-party-join>Join</a>' +
            '<button class="btn btn-quiet btn-xs" type="button" data-party-dismiss>Not now</button>' +
          '</div>' +
          '<time>' + esc(time) + '</time>' +
        '</div>';
    }
    return '<div class="msg' + (mine ? ' is-mine' : '') + '"><p>' + esc(message.text || '') + '</p><time>' + esc(time) + '</time></div>';
  }

  function inviteHtml() {
    var friends = Object.keys(state.friends);
    var title = state.invite ? state.invite.title : 'this anime';
    return '' +
      '<p class="sheet-lead">Invite a friend to watch <strong>' + esc(title) + '</strong>. They get the invite in your chat and can open the title from there.</p>' +
      (friends.length
        ? '<ul class="friend-list">' + friends.map(function (uid) {
            var friend = state.friends[uid] || {};
            var sent = Boolean(state.invited[uid]);
            return '' +
              '<li class="friend-row">' +
                '<span class="friend-avatar">' + esc(initial(friend.name)) + '</span>' +
                '<span class="friend-main"><strong>' + esc(friend.name || 'Friend') + ownerTag(friend.owner) + '</strong>' +
                  '<span class="friend-state ' + (isOnline(uid) ? 'is-on' : 'is-off') + '"><i></i>' + (isOnline(uid) ? 'Active now' : 'Not available') + '</span></span>' +
                '<button class="btn ' + (sent ? 'btn-quiet' : 'btn-primary') + ' btn-xs" type="button" data-invite="' + esc(uid) + '"' + (sent ? ' disabled' : '') + '>' +
                  (sent ? 'Invited' : 'Invite') +
                '</button>' +
              '</li>';
          }).join('') + '</ul>'
        : '<p class="friend-empty">Add a friend first, then invite them.</p>') +
      '<button class="btn btn-quiet friend-back" type="button" data-back>Back to friends</button>' +
      feedback();
  }

  function viewHtml() {
    if (!state.user) return signedOutHtml();
    if (state.view === 'chat' && state.chatUid) return chatHtml();
    if (state.view === 'invite') return inviteHtml();
    return listHtml();
  }

  function titleFor() {
    if (!state.user) return 'Sign in';
    if (state.view === 'chat') return (state.friends[state.chatUid] || {}).name || 'Chat';
    if (state.view === 'invite') return 'Watch party';
    return 'Friends';
  }

  function render() {
    var input = el.body.querySelector('[data-chat-input]');
    var draft = input ? input.value : state.draft;
    var focused = Boolean(input && document.activeElement === input);

    state.draft = draft;
    el.body.innerHTML = viewHtml();
    el.title.textContent = titleFor();

    var next = el.body.querySelector('[data-chat-input]');
    if (next) {
      next.value = draft;
      if (focused) next.focus();
    }
    var messages = el.body.querySelector('[data-messages]');
    if (messages) messages.scrollTop = messages.scrollHeight;
    setBadge(badgeCount());
  }

  /* ------------------------------------------------------------- actions */

  function open() {
    if (!el.dialog.open) {
      if (typeof el.dialog.showModal === 'function') el.dialog.showModal();
      else el.dialog.setAttribute('open', 'open');
    }
    render();
    var email = el.body.querySelector('#friendEmail');
    if (email) setTimeout(function () { email.focus(); }, 60);
  }

  function close() {
    if (typeof el.dialog.close === 'function' && el.dialog.open) el.dialog.close();
    else el.dialog.removeAttribute('open');
  }

  function openChat(uid) {
    state.view = 'chat';
    state.chatUid = uid;
    state.error = '';
    state.notice = '';
    markSeen(uid);
    render();
    var input = el.body.querySelector('[data-chat-input]');
    if (input) input.focus();
  }

  function addFriend(raw) {
    var email = String(raw || '').trim().toLowerCase();
    state.error = '';
    state.notice = '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      state.error = 'That email address is not valid.';
      render();
      return;
    }
    if (email === emailOf(state.user)) {
      state.error = 'That is your own email.';
      render();
      return;
    }
    state.busy = true;
    render();
    uidForEmail(email).then(function (target) {
      if (!target) throw new Error('missing');
      if (target === state.me) throw new Error('self');
      if (state.friends[target]) throw new Error('already');
      return set(ref(db, 'requests/' + target + '/' + state.me), {
        name: myName(),
        at: Date.now(),
        owner: isOwner() || null
      });
    }).then(function () {
      state.notice = 'Request sent.';
      var input = el.body.querySelector('#friendEmail');
      if (input) input.value = '';
    }).catch(function (err) {
      if (err && err.message === 'missing') state.error = 'No account uses that email yet. They need to sign in once, then try again.';
      else if (err && err.message === 'self') state.error = 'That is your own email.';
      else if (err && err.message === 'already') state.error = 'You are already friends.';
      else state.error = friendly(err);
    }).then(function () {
      state.busy = false;
      render();
    });
  }

  function accept(uid) {
    var request = state.requests[uid] || {};
    var updates = {};
    updates['friends/' + state.me + '/' + uid] = {
      name: request.name || 'Friend',
      at: Date.now(),
      owner: request.owner || null
    };
    updates['friends/' + uid + '/' + state.me] = {
      name: myName(),
      at: Date.now(),
      owner: isOwner() || null
    };
    updates['requests/' + state.me + '/' + uid] = null;
    state.error = '';
    update(ref(db), updates).catch(function (err) {
      state.error = friendly(err);
      render();
    });
  }

  function decline(uid) {
    remove(ref(db, 'requests/' + state.me + '/' + uid)).catch(function (err) {
      state.error = friendly(err);
      render();
    });
  }

  function pushMessage(uid, message) {
    var key = push(ref(db, 'chats/' + state.me + '/' + uid + '/messages')).key;
    var updates = {};
    updates['chats/' + state.me + '/' + uid + '/messages/' + key] = message;
    updates['chats/' + uid + '/' + state.me + '/messages/' + key] = message;
    return update(ref(db), updates);
  }

  function send(text) {
    var uid = state.chatUid;
    var value = String(text || '').trim().slice(0, MAX_TEXT);
    if (!uid || !value) return;
    state.error = '';
    state.draft = '';
    pushMessage(uid, { from: state.me, at: Date.now(), text: value }).catch(function (err) {
      state.error = friendly(err);
      render();
    });
  }

  function inviteFriend(uid) {
    if (!state.invite) return;
    state.error = '';
    pushMessage(uid, {
      from: state.me,
      at: Date.now(),
      kind: 'party',
      animeId: state.invite.id,
      title: state.invite.title
    }).then(function () {
      state.invited[uid] = true;
      state.notice = 'Invite sent.';
    }).catch(function (err) {
      state.error = friendly(err);
    }).then(render);
  }

  function currentShow() {
    var match = /^#\/anime\/(\d+)/.exec(location.hash);
    if (!match) return null;
    var heading = document.querySelector('.detail-info h1');
    var title = heading ? heading.textContent.trim() : document.title.replace(' — Yūgen', '').trim();
    return { id: Number(match[1]), title: title || 'Anime' };
  }

  /* --------------------------------------------------------------- wiring */

  if (el.btn) el.btn.addEventListener('click', open);

  el.dialog.addEventListener('click', function (event) {
    if (event.target === el.dialog) { close(); return; }
    var trigger = event.target.closest('[data-chat],[data-back],[data-accept],[data-decline],[data-invite],[data-signin],[data-party-invite],[data-party-dismiss],[data-close-friends]');
    if (!trigger) return;

    if (trigger.hasAttribute('data-chat')) { openChat(trigger.dataset.chat); return; }
    if (trigger.hasAttribute('data-back')) {
      state.view = 'list';
      state.chatUid = null;
      state.error = '';
      state.notice = '';
      render();
      return;
    }
    if (trigger.hasAttribute('data-accept')) { accept(trigger.dataset.accept); return; }
    if (trigger.hasAttribute('data-decline')) { decline(trigger.dataset.decline); return; }
    if (trigger.hasAttribute('data-invite')) { inviteFriend(trigger.dataset.invite); return; }
    if (trigger.hasAttribute('data-signin')) {
      close();
      if (window.Yugen && window.Yugen.account) window.Yugen.account.open();
      return;
    }
    if (trigger.hasAttribute('data-party-invite')) {
      var show = currentShow();
      if (!show) {
        state.error = 'Open an anime first, then invite them from its page.';
        render();
        return;
      }
      state.invite = show;
      state.view = 'invite';
      state.invited = {};
      state.error = '';
      state.notice = '';
      render();
      return;
    }
    if (trigger.hasAttribute('data-party-dismiss')) { close(); return; }
    if (trigger.hasAttribute('data-close-friends')) { close(); }
  });

  el.dialog.addEventListener('submit', function (event) {
    event.preventDefault();
    if (event.target.matches('[data-add-form]')) {
      addFriend(event.target.elements.email.value);
      return;
    }
    if (event.target.matches('[data-chat-form]')) {
      var input = event.target.querySelector('[data-chat-input]');
      var text = input ? input.value : '';
      if (input) input.value = '';
      send(text);
    }
  });

  el.dialog.addEventListener('click', function (event) {
    if (event.target.closest('[data-party-join]')) close();
  });

  var closeButton = el.dialog.querySelector('[data-close-friends]');
  if (closeButton) closeButton.addEventListener('click', close);

  onAuthStateChanged(auth, function (user) {
    stop();
    state.user = user || null;
    state.me = user ? user.uid : null;
    state.friends = {};
    state.requests = {};
    state.chats = {};
    state.presence = {};
    state.view = 'list';
    state.chatUid = null;
    state.error = '';
    state.notice = '';
    state.invited = {};
    el.btn.hidden = !user;
    if (!user) {
      if (el.dialog.open) close();
      setBadge(0);
      render();
      return;
    }
    publishProfile();
    listen(user.uid);
    startPresence();
    render();
  });

  window.addEventListener('yugen:profile-changed', function () {
    if (!state.user || !state.me) return;
    publishProfile();
    set(ref(db, 'presence/' + state.me), {
      name: myName(),
      at: Date.now(),
      owner: isOwner() || null
    }).catch(function () { /* offline */ });
    render();
  });

  window.Yugen.social = {
    open: open,
    openInvite: function (animeId, title) {
      state.invite = { id: Number(animeId), title: String(title || 'Anime') };
      state.view = 'invite';
      state.invited = {};
      state.error = '';
      state.notice = '';
      open();
    }
  };
})();
