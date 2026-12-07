/* ==========================================================================
   Yūgen static edition — profile
   --------------------------------------------------------------------------
   The profile is a small local record: a display name and an avatar colour.
   It lives in this browser (yugen.profile.v1) and is read by the account chip,
   the friends list and the profile page, so a custom name shows up everywhere
   without a server. The signed-in account's own name and email are mirrored in
   memory by firebase-account.js; nothing here is a credential.
   ========================================================================== */
(function (Y) {
  'use strict';
  if (Y.profile) return;

  var KEY = 'yugen.profile.v1';

  var ACCENTS = [
    { label: 'Cyan', value: '#2ea7e0' },
    { label: 'Pink', value: '#ff6da8' },
    { label: 'Violet', value: '#8d7bff' },
    { label: 'Mint', value: '#4fd1a5' },
    { label: 'Amber', value: '#f5b455' },
    { label: 'Slate', value: '#7e8aa0' }
  ];

  var data = load();
  var user = null;

  function cleanName(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 24);
  }

  function validAccent(value) {
    var match = ACCENTS.filter(function (accent) { return accent.value === value; });
    return match.length ? match[0].value : ACCENTS[0].value;
  }

  function load() {
    var fallback = { name: '', accent: ACCENTS[0].value };
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return fallback;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return fallback;
      return { name: cleanName(parsed.name), accent: validAccent(parsed.accent) };
    } catch (err) {
      return fallback;
    }
  }

  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify({ name: data.name, accent: data.accent }));
    } catch (err) {
      /* private mode: the name still applies until the tab closes */
    }
  }

  function announce() {
    try { window.dispatchEvent(new CustomEvent('yugen:profile-changed')); } catch (err) { /* old browser */ }
  }

  function get() {
    return { name: data.name, accent: data.accent };
  }

  function set(patch) {
    if (!patch) return get();
    if ('name' in patch) data.name = cleanName(patch.name);
    if ('accent' in patch) data.accent = validAccent(patch.accent);
    save();
    announce();
    return get();
  }

  /* The name the top bar and friends should use; the account name is the
     fallback, so clearing the custom name restores it. */
  function name(fallback) {
    return data.name || String(fallback || '').trim();
  }

  function setUser(info) {
    user = info ? {
      name: String(info.name || ''),
      email: String(info.email || ''),
      owner: Boolean(info.owner)
    } : null;
    try { window.dispatchEvent(new CustomEvent('yugen:profile-user')); } catch (err) { /* old browser */ }
  }

  function identity() {
    return user;
  }

  function glyph(fallback) {
    var source = data.name || (user && user.name) || fallback || '?';
    return (String(source).charAt(0) || '?').toUpperCase();
  }

  Y.profile = {
    accents: ACCENTS,
    get: get,
    set: set,
    name: name,
    glyph: glyph,
    identity: identity,
    setUser: setUser
  };
})(window.Yugen = window.Yugen || {});
