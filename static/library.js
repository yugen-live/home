/* ==========================================================================
   Yūgen static edition — My List
   --------------------------------------------------------------------------
   The shelf lives in this browser: one record per title, written as a small
   copy of the catalogue entry (a poster, a score, a few genres) so My List
   still draws instantly and works offline.

   When an account is signed in the shelf moves to that account's own key, so
   two people on one device never see each other's list, and merge() pulls in
   what another device saved. Removals leave a timestamp ("tombstone") so a
   title deleted on the phone does not reappear from the laptop.
   ========================================================================== */
(function (Y) {
  'use strict';
  if (Y.library) return;

  var BASE = 'yugen.library.v1';
  var TOMBSTONE_DAYS = 90;

  var STATUSES = [
    { id: 'watching', label: 'Watching' },
    { id: 'planned', label: 'Plan to watch' },
    { id: 'completed', label: 'Completed' },
    { id: 'paused', label: 'On hold' },
    { id: 'dropped', label: 'Dropped' }
  ];

  var LABELS = {};
  STATUSES.forEach(function (status) { LABELS[status.id] = status.label; });

  var memory = {};
  var storageWorks = true;
  var scope = null; /* null = this browser, otherwise the signed-in account */

  function keyFor(suffix) {
    var base = scope ? BASE + ':u:' + scope : BASE;
    return suffix ? base + ':' + suffix : base;
  }

  function readMap(key) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      storageWorks = false;
      return {};
    }
  }

  function writeMap(key, value) {
    if (!storageWorks) return;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      /* A full quota or private mode: keep the session working in memory. */
      storageWorks = false;
      memory = value;
    }
  }

  function read() { return readMap(keyFor()); }

  var all = readMap(keyFor());
  var removed = readMap(keyFor('removed'));
  var history = readMap(keyFor('history'));

  var HISTORY_MAX = 200;

  function persist() { writeMap(keyFor(), all); }
  function persistRemoved() { writeMap(keyFor('removed'), removed); }
  function persistHistory() { writeMap(keyFor('history'), history); }

  function announceHistory() {
    try { window.dispatchEvent(new CustomEvent('yugen:history-changed')); } catch (err) { /* old browser */ }
  }

  /* Recently opened titles, newest first. Kept apart from the shelf: a title
     you looked at once is not a title you saved. */
  function historyAdd(show) {
    if (!show || !show.id) return null;
    var id = String(show.id);
    var previous = history[id] || null;
    history[id] = {
      id: show.id,
      title: show.title || 'Untitled',
      english: show.english || '',
      cover: show.cover || '',
      banner: show.banner || '',
      color: show.color || '',
      format: show.format || '',
      year: show.year || null,
      score: show.score || null,
      episodes: show.episodes || null,
      at: Date.now(),
      firstAt: previous && previous.firstAt ? previous.firstAt : Date.now()
    };

    var ids = Object.keys(history);
    if (ids.length > HISTORY_MAX) {
      ids.sort(function (a, b) { return (history[a].at || 0) - (history[b].at || 0); });
      ids.slice(0, ids.length - HISTORY_MAX).forEach(function (key) { delete history[key]; });
    }

    persistHistory();
    announceHistory();
    return history[id];
  }

  function historyEntries() {
    return Object.keys(history)
      .map(function (id) { return history[id]; })
      .sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  }

  function historyRemove(id) {
    var key = String(id);
    if (!history[key]) return false;
    delete history[key];
    persistHistory();
    announceHistory();
    return true;
  }

  function historyClear() {
    history = {};
    persistHistory();
    announceHistory();
  }

  function historyCount() {
    return Object.keys(history).length;
  }

  function announce(kind) {
    try {
      window.dispatchEvent(new CustomEvent('yugen:library-changed'));
      if (kind === 'remote') window.dispatchEvent(new CustomEvent('yugen:library-remote'));
    } catch (err) {
      /* very old browsers: the views still redraw on navigation */
    }
  }

  function cleanStatus(status) {
    return LABELS[status] ? status : 'planned';
  }

  function slim(show, status, source, previous) {
    var genres = (show.genres || []).slice(0, 3);
    return {
      id: show.id,
      title: show.title || 'Untitled',
      english: show.english || '',
      cover: show.cover || '',
      banner: show.banner || '',
      format: show.format || '',
      year: show.year || null,
      score: show.score || null,
      episodes: show.episodes || null,
      genres: genres,
      status: cleanStatus(status),
      addedAt: previous && previous.addedAt ? previous.addedAt : Date.now(),
      updatedAt: Date.now(),
      source: source
        ? { kind: source.kind || '', label: source.label || '', url: source.url || '' }
        : (previous && previous.source) || null
    };
  }

  function save(show, status, source) {
    if (!show || !show.id) return null;
    var previous = all[show.id] || null;
    all[show.id] = slim(show, status || (previous && previous.status), source, previous);
    /* Saving again is newer than any older deletion, so it wins. */
    if (removed[show.id]) {
      delete removed[show.id];
      persistRemoved();
    }
    persist();
    announce();
    return all[show.id];
  }

  function remove(id) {
    if (!all[id]) return false;
    delete all[id];
    removed[id] = Date.now();
    persist();
    persistRemoved();
    announce();
    return true;
  }

  function has(id) {
    return Boolean(all[id]);
  }

  function get(id) {
    return all[id] || null;
  }

  /* Returns what happened, so the caller can word the toast. */
  function toggle(show, source) {
    if (!show || !show.id) return { saved: false };
    if (all[show.id]) {
      remove(show.id);
      return { saved: false };
    }
    save(show, 'planned', source);
    return { saved: true };
  }

  function setStatus(id, status) {
    if (!all[id] || !LABELS[status]) return null;
    all[id].status = status;
    all[id].updatedAt = Date.now();
    persist();
    announce();
    return all[id];
  }

  function entries(status) {
    var list = Object.keys(all).map(function (id) { return all[id]; });
    if (status && status !== 'all') {
      list = list.filter(function (entry) { return entry.status === status; });
    }
    return list.sort(function (a, b) { return (b.addedAt || 0) - (a.addedAt || 0); });
  }

  function counts() {
    var out = { all: 0 };
    STATUSES.forEach(function (status) { out[status.id] = 0; });
    Object.keys(all).forEach(function (id) {
      var entry = all[id];
      out.all += 1;
      if (out[entry.status] !== undefined) out[entry.status] += 1;
    });
    return out;
  }

  /* ------------------------------------------------------------- accounts */

  /* Each account keeps its own shelf. The first sign-in on this device takes
     the anonymous shelf with it; after that the two stay separate. */
  function setScope(uid) {
    var next = uid || null;
    if (next === scope) return;

    persist();
    persistRemoved();
    scope = next;

    var usable = storageWorks;
    if (usable && next) {
      var stored = null;
      try { stored = localStorage.getItem(keyFor()); } catch (err) { usable = false; }
      if (usable && stored === null) {
        /* Seed the account from the shelf this browser already had. */
        writeMap(keyFor(), all);
        writeMap(keyFor('removed'), removed);
        writeMap(keyFor('history'), history);
      }
    }

    all = readMap(keyFor());
    removed = readMap(keyFor('removed'));
    history = readMap(keyFor('history'));
    announce('remote');
  }

  function pruneTombstones(now) {
    var cutoff = now - TOMBSTONE_DAYS * 86400000;
    var dropped = 0;
    Object.keys(removed).forEach(function (id) {
      if ((removed[id] || 0) < cutoff) {
        delete removed[id];
        dropped += 1;
      }
    });
    return dropped;
  }

  /* Union with another device: newest edit wins, deletions win over anything
     older than them. Returns how many records changed locally. */
  function merge(items, tombstones) {
    var changed = 0;
    var now = Date.now();

    if (tombstones && typeof tombstones === 'object') {
      Object.keys(tombstones).forEach(function (id) {
        var stamp = Number(tombstones[id]) || 0;
        if (!stamp) return;
        if (stamp > (removed[id] || 0)) {
          removed[id] = stamp;
          changed += 1;
        }
        var entry = all[id];
        if (entry && (entry.updatedAt || 0) < stamp) {
          delete all[id];
          changed += 1;
        }
      });
    }

    (items || []).forEach(function (entry) {
      if (!entry || !entry.id) return;
      var id = entry.id;
      if ((removed[id] || 0) >= (entry.updatedAt || 0)) return; /* deleted elsewhere */
      var local = all[id];
      if (!local) {
        all[id] = entry;
        changed += 1;
        return;
      }
      var added = Math.min(local.addedAt || 0, entry.addedAt || 0) || local.addedAt || entry.addedAt || now;
      if ((entry.updatedAt || 0) > (local.updatedAt || 0)) {
        entry.addedAt = added;
        all[id] = entry;
        changed += 1;
      } else if (local.addedAt !== added) {
        local.addedAt = added;
      }
    });

    pruneTombstones(now);

    if (changed) {
      persist();
      persistRemoved();
      announce('remote');
    }
    return changed;
  }

  function toList(value) {
    if (!value || typeof value !== 'object') return [];
    return Object.keys(value).map(function (id) {
      var entry = value[id];
      if (!entry || typeof entry !== 'object') return null;
      if (!entry.id) entry.id = Number(id) || id;
      return entry;
    }).filter(Boolean);
  }

  function snapshot() {
    var out = {};
    Object.keys(all).forEach(function (id) { out[id] = all[id]; });
    return out;
  }

  function tombstoneSnapshot() {
    var out = {};
    Object.keys(removed).forEach(function (id) { out[id] = removed[id]; });
    return out;
  }

  Y.library = {
    statuses: STATUSES,
    label: function (id) { return LABELS[id] || LABELS.planned; },
    save: save,
    remove: remove,
    has: has,
    get: get,
    toggle: toggle,
    setStatus: setStatus,
    entries: entries,
    counts: counts,
    setScope: setScope,
    scope: function () { return scope; },
    merge: merge,
    fromRemote: toList,
    snapshot: snapshot,
    tombstones: tombstoneSnapshot,
    historyAdd: historyAdd,
    historyEntries: historyEntries,
    historyRemove: historyRemove,
    historyClear: historyClear,
    historyCount: historyCount
  };
})(window.Yugen = window.Yugen || {});
