/* ==========================================================================
   Yūgen static edition — the client
   --------------------------------------------------------------------------
   Hash routing (#/anime/154587) so the whole thing works on any static host
   and even straight from disk. Every view is a plain function that returns
   markup; one delegated click handler and one change handler do the wiring,
   which keeps the file readable without a framework.

   The shelf lives in localStorage (library.js) and the catalogue is fetched in
   the browser (api.js). No build step, no server, no dependencies.
   ========================================================================== */
(function (Y) {
  'use strict';

  var api = Y.api;
  var lib = Y.library;
  var media = Y.media;
  var profile = Y.profile || null;

  var view = document.getElementById('view');
  var toastEl = document.getElementById('toast');
  var dialog = document.getElementById('importDialog');
  var importInput = document.getElementById('importInput');
  var importResults = document.getElementById('importResults');
  var importStatus = document.getElementById('importStatus');
  var importHint = document.getElementById('importHint');
  var searchForm = document.getElementById('searchForm');
  var searchInput = document.getElementById('searchInput');
  var suggestBox = document.getElementById('suggest');
  var nav = document.getElementById('tabs');
  var listCount = document.getElementById('listCount');

  var IMPORTS_KEY = 'yugen.import.v1';
  var current = { name: 'home', params: {}, data: null };
  var renderToken = 0;
  var shows = new Map();
  var importSeq = 0;
  var importCandidates = new Map();
  var importSource = null;

  var ICON = {
    bookmark: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-4.2L5.5 20.5v-16a1 1 0 0 1 1-1Z"/></svg>',
    bookmarkOn: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-4.2L5.5 20.5v-16a1 1 0 0 1 1-1Z"/></svg>',
    arrow: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9"/></svg>',
    link: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13.5a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 0 0-5.7-5.7L11.4 6"/><path d="M14 10.5a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.2-1.2"/></svg>',
    play: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8.5 5.6v12.8a1 1 0 0 0 1.53.85l10-6.4a1 1 0 0 0 0-1.7l-10-6.4A1 1 0 0 0 8.5 5.6Z"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    users: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><path d="M16 5.2a3 3 0 0 1 0 5.6"/><path d="M17.5 19a5.6 5.6 0 0 0-2-4.3"/></svg>',
  };

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var FORMATS = {
    TV: 'TV', TV_SHORT: 'TV short', MOVIE: 'Movie', SPECIAL: 'Special', OVA: 'OVA',
    ONA: 'ONA', MUSIC: 'Music'
  };

  var STATUSES = {
    FINISHED: 'Finished', RELEASING: 'Airing', NOT_YET_RELEASED: 'Upcoming',
    CANCELLED: 'Cancelled', HIATUS: 'On hiatus'
  };

  var SOURCES = {
    ORIGINAL: 'Original', MANGA: 'Manga', LIGHT_NOVEL: 'Light novel', VISUAL_NOVEL: 'Visual novel',
    VIDEO_GAME: 'Video game', NOVEL: 'Novel', DOUJINSHI: 'Doujinshi', ANIME: 'Anime',
    WEB_NOVEL: 'Web novel', LIVE_ACTION: 'Live action', GAME: 'Game', COMIC: 'Comic',
    MULTIMEDIA_PROJECT: 'Multimedia project', PICTURE_BOOK: 'Picture book', OTHER: 'Other'
  };

  var RELATION_LABELS = {
    SEQUEL: 'Sequels', PREQUEL: 'Prequels', SIDE_STORY: 'Side stories', SPIN_OFF: 'Spin-offs',
    ALTERNATIVE: 'Alternative versions', PARENT: 'Parent story', SUMMARY: 'Summaries',
    CHARACTER: 'Character', OTHER: 'Other'
  };

  /* ---------------------------------------------------------------- utils */

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function num(value) {
    var n = Number(value);
    return Number.isFinite(n) ? n.toLocaleString() : '';
  }

  function score(value) {
    return value ? (value / 10).toFixed(1) : '';
  }

  function dot(parts) {
    return parts.filter(function (part) { return part; }).join(' · ');
  }

  function fmtFormat(format) {
    return FORMATS[format] || (format ? format.replace(/_/g, ' ') : '');
  }

  function fmtSeason(season) {
    return season ? season.charAt(0) + season.slice(1).toLowerCase() : '';
  }

  function dateRange(show) {
    var start = show.startDate;
    if (!start || !start.year) return '';
    var first = MONTHS[(start.month || 1) - 1] + ' ' + start.year;
    if (show.status === 'RELEASING') return first + ' — now';
    var end = show.endDate;
    if (!end || !end.year) return first;
    var last = MONTHS[(end.month || 1) - 1] + ' ' + end.year;
    return first === last ? first : first + ' — ' + last;
  }

  function countdown(nextEp) {
    if (!nextEp || !nextEp.timeUntilAiring) return '';
    var minutes = Math.max(0, Math.round(nextEp.timeUntilAiring / 60));
    var days = Math.floor(minutes / 1440);
    var hours = Math.floor((minutes % 1440) / 60);
    var label = days > 0 ? days + 'd ' + hours + 'h' : hours > 0 ? hours + 'h' : minutes + 'm';
    return 'Ep ' + nextEp.episode + ' in ' + label;
  }

  function metaLine(show) {
    return dot([
      fmtFormat(show.format),
      show.year,
      show.episodes ? show.episodes + ' ep' : '',
      show.status === 'RELEASING' ? 'Airing' : ''
    ]);
  }

  function toast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { toastEl.classList.remove('show'); }, 2600);
  }

  function saveSource(id, source) {
    if (!source || !id) return;
    try {
      sessionStorage.setItem(IMPORTS_KEY, JSON.stringify({ id: id, source: source, at: Date.now() }));
    } catch (err) { /* no session storage: the import still opens the page */ }
  }

  function importedSource(id) {
    try {
      var raw = sessionStorage.getItem(IMPORTS_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || saved.id !== id || Date.now() - saved.at > 30 * 60 * 1000) return null;
      return saved.source;
    } catch (err) {
      return null;
    }
  }

  function clearImportedSource() {
    try { sessionStorage.removeItem(IMPORTS_KEY); } catch (err) { /* ignore */ }
  }

  /* --------------------------------------------------------------- pieces */

  function art(show, className, inner) {
    var color = show.color || '#2ea7e0';
    return '<span class="' + className + '" style="--accent:' + esc(color) + '">' +
      (show.cover ? '<img src="' + esc(show.cover) + '" alt="" loading="lazy" decoding="async" />' : '') +
      (inner || '') +
    '</span>';
  }

  function card(show, options) {
    var opts = options || {};
    var saved = lib.has(show.id);
    var entry = lib.get(show.id);
    var badge = score(show.score);
    var artInner = (badge ? '<span class="card-score">' + badge + '</span>' : '') +
      (show.nextEp ? '<span class="card-air">' + esc(countdown(show.nextEp)) + '</span>' : '');
    return '<article class="card' + (opts.small ? ' card-sm' : '') + '">' +
      '<a class="card-link" href="#/anime/' + show.id + '">' +
        art(show, 'card-art', artInner) +
        '<span class="card-body">' +
          '<span class="card-title">' + esc(show.title) + '</span>' +
          '<span class="card-meta">' + esc(metaLine(show) || (show.genres || []).slice(0, 2).join(' · ')) + '</span>' +
          (opts.source && entry && entry.source
            ? '<span class="card-via">via ' + esc(entry.source.label) + '</span>'
            : '') +
        '</span>' +
      '</a>' +
      '<button class="save-btn' + (saved ? ' is-saved' : '') + '" type="button"' +
        ' data-action="save" data-id="' + show.id + '" data-title="' + esc(show.title) + '"' +
        ' aria-pressed="' + (saved ? 'true' : 'false') + '"' +
        ' aria-label="' + (saved ? 'Remove ' + esc(show.title) + ' from My List' : 'Save ' + esc(show.title) + ' to My List') + '">' +
        (saved ? ICON.bookmarkOn : ICON.bookmark) +
      '</button>' +
    '</article>';
  }

  function cardGrid(items, options) {
    if (!items || !items.length) return '';
    return '<div class="grid">' + items.map(function (item) { return card(item, options); }).join('') + '</div>';
  }

  function shelf(title, subtitle, items, href) {
    if (!items || !items.length) return '';
    return '<section class="shelf">' +
      '<header class="shelf-head">' +
        '<div><h2>' + esc(title) + '</h2>' + (subtitle ? '<p>' + esc(subtitle) + '</p>' : '') + '</div>' +
        (href ? '<a class="shelf-more" href="' + href + '">See all ' + ICON.arrow + '</a>' : '') +
      '</header>' +
      '<div class="shelf-track">' + items.map(function (item) { return card(item); }).join('') + '</div>' +
    '</section>';
  }

  function skeletonRow(count) {
    var out = '<div class="shelf-track">';
    for (var i = 0; i < (count || 8); i++) out += '<div class="sk-card"><span class="sk-art"></span><span class="sk-line"></span><span class="sk-line short"></span></div>';
    return out + '</div>';
  }

  function emptyState(title, text, actionLabel, action) {
    return '<div class="empty">' +
      '<h2>' + esc(title) + '</h2>' +
      '<p>' + esc(text) + '</p>' +
      (actionLabel ? '<button class="btn btn-primary" type="button" data-action="' + action + '">' + esc(actionLabel) + '</button>' : '') +
    '</div>';
  }

  function errorState(message, retryHash) {
    return '<div class="empty empty-error">' +
      '<h2>The catalogue did not answer</h2>' +
      '<p>' + esc(message || 'Something went wrong while loading this page.') + '</p>' +
      '<div class="empty-actions">' +
        '<button class="btn btn-primary" type="button" data-action="retry" data-hash="' + esc(retryHash || location.hash || '#/') + '">Try again</button>' +
        '<a class="btn btn-quiet" href="#/">Back home</a>' +
      '</div>' +
    '</div>';
  }

  function chips(list, className) {
    return (list || []).map(function (item) {
      return '<span class="chip ' + (className || '') + '">' + esc(item) + '</span>';
    }).join('');
  }

  /* ------------------------------------------------------------- home view */

  async function viewHome(token) {
    view.innerHTML =
      '<section class="hero hero-loading"><div class="hero-inner"><span class="sk-line wide"></span><span class="sk-line title"></span><span class="sk-line"></span></div></section>' +
      '<section class="shelf">' + skeletonRow(6) + '</section>';

    var results = await Promise.allSettled([
      api.trending(1), api.airing(1), api.popular(1), api.topRated(1), api.upcoming(1)
    ]);
    if (token !== renderToken) return;

    var settled = results.map(function (result) {
      return result.status === 'fulfilled' ? result.value : null;
    });
    var trend = settled[0], air = settled[1], pop = settled[2], top = settled[3], upcoming = settled[4];

    if (!trend && !pop && !top) {
      view.innerHTML = errorState(results[0] && results[0].reason && results[0].reason.message, '#/');
      return;
    }

    var hero = trend && trend.items[0] ? trend.items[0] : null;
    var home = { hero: hero };
    if (hero) shows.set(hero.id, hero);
    [trend, air, pop, top, upcoming].forEach(function (page) {
      if (!page) return;
      page.items.forEach(function (item) { shows.set(item.id, item); });
    });

    var savedEntry = hero ? lib.get(hero.id) : null;
    var html = '';

    if (hero) {
      html += '<section class="hero" style="--hero-tint:' + esc(hero.color || '#2ea7e0') + '">' +
        '<div class="hero-media" aria-hidden="true">' +
          (hero.banner || hero.cover
            ? '<img src="' + esc(hero.banner || hero.cover) + '" alt="" fetchpriority="high" />'
            : '') +
        '</div>' +
        '<div class="hero-inner">' +
          '<p class="eyebrow"><span class="live-dot"></span> Trending #1' + (hero.nextEp ? ' · ' + esc(countdown(hero.nextEp)) : '') + '</p>' +
          '<h1>' + esc(hero.title) + '</h1>' +
          (hero.english && hero.english !== hero.title ? '<p class="hero-alt">' + esc(hero.english) + '</p>' : '') +
          '<div class="hero-meta">' +
            (score(hero.score) ? '<span class="hero-score">' + score(hero.score) + '</span>' : '') +
            '<span>' + esc(metaLine(hero)) + '</span>' +
          '</div>' +
          '<p class="hero-synopsis">' + esc((hero.synopsis || '').slice(0, 320)) + '</p>' +
          '<div class="hero-actions">' +
            '<a class="btn btn-primary" href="#/anime/' + hero.id + '">' + ICON.play + ' View details</a>' +
            '<button class="btn btn-ghost' + (savedEntry ? ' is-saved' : '') + '" type="button" data-action="save" data-id="' + hero.id + '" data-title="' + esc(hero.title) + '" aria-pressed="' + (savedEntry ? 'true' : 'false') + '" aria-label="' + (savedEntry ? 'Remove ' + esc(hero.title) + ' from My List' : 'Save ' + esc(hero.title) + ' to My List') + '">' +
              (savedEntry ? ICON.bookmarkOn : ICON.bookmark) +
              '<span data-save-label>' + (savedEntry ? 'In My List' : 'Save to My List') + '</span>' +
            '</button>' +
            '<button class="btn btn-quiet" type="button" data-action="open-import">' + ICON.link + ' Paste a link</button>' +
          '</div>' +
        '</div>' +
      '</section>';
    }

    html += '<section class="import-band">' +
      '<div class="import-band-copy">' +
        '<p class="eyebrow">Link import</p>' +
        '<h2>Send a link. Get the anime.</h2>' +
        '<p>An Instagram reel, a YouTube clip, a TikTok, an AniList link — paste it and Yūgen opens the title it points at, ready to save.</p>' +
      '</div>' +
      '<button class="btn btn-primary" type="button" data-action="open-import">' + ICON.link + ' Paste a link</button>' +
    '</section>';

    if (trend && trend.items.length > 1) {
      html += shelf('Trending now', 'What everyone is watching this week', trend.items.slice(1, 15), '#/browse?sort=TRENDING_DESC');
    }
    if (air) html += shelf('Airing now', 'New episodes are landing', air.items.slice(0, 14), '#/browse?status=airing');
    if (pop) html += shelf('Popular this season', 'The most-watched titles on AniList', pop.items.slice(0, 14), '#/browse');
    if (top) html += shelf('Top rated of all time', 'A score of 8.5 or better holds a place here', top.items.slice(0, 14), '#/browse?sort=SCORE_DESC');
    if (upcoming) html += shelf('Coming soon', 'Announced and not aired yet', upcoming.items.slice(0, 14), '#/browse?status=upcoming');

    var saved = lib.entries();
    if (saved.length) {
      html += '<section class="shelf">' +
        '<header class="shelf-head"><div><h2>From your list</h2><p>' + saved.length + ' title' + (saved.length === 1 ? '' : 's') + ' saved</p></div>' +
        '<a class="shelf-more" href="#/list">Open My List ' + ICON.arrow + '</a></header>' +
        '<div class="shelf-track">' + saved.slice(0, 14).map(function (entry) { return card(entry); }).join('') + '</div>' +
      '</section>';
    }

    view.innerHTML = html;
  }

  /* ----------------------------------------------------------- browse view */

  async function viewBrowse(token, params) {
    var genre = params.genre || '';
    var sort = params.sort || 'POPULARITY_DESC';
    var page = Math.max(1, Number(params.page) || 1);
    var status = params.status || '';

    view.innerHTML = '<header class="page-head"><h1>Browse</h1><p>Loading the catalogue…</p></header>' +
      '<div class="filter-row">' + genreChips(genre) + '</div>' + '<section class="shelf">' + skeletonRow(7) + '</section>';

    var pageData;
    try {
      if (status === 'airing') {
        pageData = await api.airing(page);
      } else if (status === 'upcoming') {
        pageData = await api.upcoming(page);
      } else {
        pageData = await api.byGenre(genre || null, sort, page);
      }
    } catch (err) {
      if (token !== renderToken) return;
      view.innerHTML = '<header class="page-head"><h1>Browse</h1></header>' + errorState(err.message, '#/browse');
      return;
    }
    if (token !== renderToken) return;

    pageData.items.forEach(function (item) { shows.set(item.id, item); });

    var heading = genre || (status === 'airing' ? 'Airing now' : status === 'upcoming' ? 'Coming soon' : 'All anime');
    var query = [];
    if (genre) query.push('genre=' + encodeURIComponent(genre));
    if (sort && sort !== 'POPULARITY_DESC') query.push('sort=' + encodeURIComponent(sort));
    if (status) query.push('status=' + encodeURIComponent(status));
    var baseQuery = query.length ? '&' + query.join('&') : '';

    view.innerHTML =
      '<header class="page-head">' +
        '<h1>' + esc(heading) + '</h1>' +
        '<p>' + (pageData.total ? num(pageData.total) + ' titles in the catalogue' : 'Sorted by AniList popularity') + '</p>' +
      '</header>' +
      '<div class="filter-row">' + genreChips(genre) +
        '<label class="sort-wrap"><span class="sr-only">Sort by</span>' +
          '<select class="select" data-role="sort" data-genre="' + esc(genre) + '" data-status="' + esc(status) + '">' +
            api.sorts.map(function (option) {
              return '<option value="' + option.id + '"' + (option.id === sort ? ' selected' : '') + '>' + esc(option.label) + '</option>';
            }).join('') +
          '</select>' +
        '</label>' +
      '</div>' +
      (pageData.items.length
        ? cardGrid(pageData.items)
        : emptyState('Nothing here yet', 'Try another genre or clear the filters.', 'Clear filters', 'nav-home')) +
      pager(pageData.page, pageData.hasNext, baseQuery);
  }

  function genreChips(active) {
    var all = '<a class="chip' + (!active ? ' is-active' : '') + '" href="#/browse">All</a>';
    return all + api.genres.map(function (genre) {
      return '<a class="chip' + (genre === active ? ' is-active' : '') + '" href="#/browse?genre=' + encodeURIComponent(genre) + '">' + esc(genre) + '</a>';
    }).join('');
  }

  function pager(page, hasNext, baseQuery) {
    if (page <= 1 && !hasNext) return '';
    var next = '#/browse?page=' + (page + 1) + baseQuery;
    var prev = '#/browse?page=' + Math.max(1, page - 1) + baseQuery;
    return '<nav class="pager" aria-label="Pages">' +
      (page > 1 ? '<a class="btn btn-quiet" href="' + prev + '">Previous</a>' : '<span></span>') +
      '<span class="pager-page">Page ' + page + '</span>' +
      (hasNext ? '<a class="btn btn-ghost" href="' + next + '">Next</a>' : '<span></span>') +
    '</nav>';
  }

  /* ---------------------------------------------------------- search view */

  async function viewSearch(token, params) {
    var term = (params.q || '').trim();
    var page = Math.max(1, Number(params.page) || 1);
    if (searchInput) searchInput.value = term;

    if (!term) {
      view.innerHTML = '<header class="page-head"><h1>Search</h1><p>Type a title, or paste a link to find what it is from.</p></header>' +
        emptyState('What are you looking for?', 'Press / from anywhere to jump to the search box.', 'Paste a link', 'open-import');
      return;
    }

    view.innerHTML = '<header class="page-head"><h1>Results for “' + esc(term) + '”</h1><p>Searching…</p></header>' +
      '<section class="shelf">' + skeletonRow(7) + '</section>';

    var found;
    try {
      found = await api.search(term, page);
    } catch (err) {
      if (token !== renderToken) return;
      view.innerHTML = errorState(err.message, '#/search?q=' + encodeURIComponent(term));
      return;
    }
    if (token !== renderToken) return;

    found.items.forEach(function (item) { shows.set(item.id, item); });

    view.innerHTML =
      '<header class="page-head"><h1>Results for “' + esc(term) + '”</h1>' +
        '<p>' + (found.total ? num(found.total) + ' titles match' : 'No exact entries') + '</p></header>' +
      (found.items.length
        ? cardGrid(found.items)
        : emptyState('No match', 'AniList could not find that title. Check the spelling, or try the English or Japanese name.', 'Back home', 'nav-home')) +
      pagePager(found, term);
  }

  function pagePager(pageData, term) {
    if (pageData.page <= 1 && !pageData.hasNext) return '';
    var base = '#/search?q=' + encodeURIComponent(term);
    return '<nav class="pager" aria-label="Pages">' +
      (pageData.page > 1 ? '<a class="btn btn-quiet" href="' + base + '&page=' + (pageData.page - 1) + '">Previous</a>' : '<span></span>') +
      '<span class="pager-page">Page ' + pageData.page + '</span>' +
      (pageData.hasNext ? '<a class="btn btn-ghost" href="' + base + '&page=' + (pageData.page + 1) + '">Next</a>' : '<span></span>') +
    '</nav>';
  }

  /* ---------------------------------------------------------- detail view */

  async function viewDetail(token, id) {
    var cached = shows.get(Number(id));
    view.innerHTML = '<article class="detail">' +
      '<div class="detail-loading"><div class="sk-line wide"></div><div class="sk-line title"></div><div class="sk-line"></div></div>' +
    '</article>';
    if (cached) {
      /* Show what we already have while the full record arrives. */
      view.innerHTML = detailShell(cached, true);
    }

    var show;
    try {
      show = await api.get(id);
    } catch (err) {
      if (token !== renderToken) return;
      view.innerHTML = errorState(err.message, '#/anime/' + id);
      return;
    }
    if (token !== renderToken) return;

    shows.set(show.id, show);
    if (lib.historyAdd) lib.historyAdd(show);
    view.innerHTML = detailShell(show, false);
    document.title = show.title + ' — Yūgen';
  }

  function detailShell(show, loading) {
    var entry = lib.get(show.id);
    var saved = Boolean(entry);
    var from = importedSource(show.id);
    var banner = show.banner || show.cover;
    var episodesCount = show.episodes || (show.episodeList && show.episodeList.length) || null;

    /* The native title is its own span so a phone can start it on a fresh
       line instead of dropping one kana onto the line below. */
    var altHtml = '';
    if (show.english && show.english !== show.title) altHtml += esc(show.english);
    if (show.native) altHtml += (altHtml ? '<span class="alt-sep"> · </span>' : '') + '<span class="alt-native">' + esc(show.native) + '</span>';

    var facts = [
      ['Format', fmtFormat(show.format)],
      ['Episodes', episodesCount ? String(episodesCount) : ''],
      ['Episode length', show.duration ? show.duration + ' min' : ''],
      ['Status', STATUSES[show.status] || ''],
      ['Aired', dateRange(show)],
      ['Season', show.season ? fmtSeason(show.season) + (show.year ? ' ' + show.year : '') : (show.year ? String(show.year) : '')],
      ['Studio', (show.studios || []).slice(0, 2).join(', ')],
      ['Source', SOURCES[show.source] || ''],
      ['Country', show.country || ''],
      ['Score', show.score ? (show.score / 10).toFixed(1) + ' / 10' : ''],
      ['Members', show.popularity ? num(show.popularity) : ''],
      ['Favourites', show.favourites ? num(show.favourites) : '']
    ].filter(function (row) { return row[1]; });

    var html = '<article class="detail">' +
      '<header class="detail-hero" style="--hero-tint:' + esc(show.color || '#2ea7e0') + '">' +
        '<div class="detail-banner" aria-hidden="true">' + (banner ? '<img src="' + esc(banner) + '" alt="" />' : '') + '</div>' +
        '<div class="detail-head">' +
          '<figure class="detail-poster">' + art(show, 'detail-art') + '</figure>' +
          '<div class="detail-info">' +
            '<p class="eyebrow">' + esc(dot([fmtFormat(show.format), show.season ? fmtSeason(show.season) + ' ' + (show.year || '') : show.year, episodesCount ? episodesCount + ' episodes' : ''])) + '</p>' +
            '<h1>' + esc(show.title) + '</h1>' +
            (altHtml ? '<p class="detail-alt">' + altHtml + '</p>' : '') +
            '<div class="detail-chips">' +
              (score(show.score) ? '<span class="score-pill">' + score(show.score) + '</span>' : '') +
              (show.status === 'RELEASING' && show.nextEp ? '<span class="chip chip-live">' + esc(countdown(show.nextEp)) + '</span>' : '') +
              chips((show.genres || []).slice(0, 4)) +
            '</div>' +
            (from
              ? '<p class="import-note">' + ICON.link + ' Found from your ' + esc(from.label) + ' link' +
                  (from.url ? ' · <a href="' + esc(from.url) + '" target="_blank" rel="noopener noreferrer">open the original</a>' : '') +
                '</p>'
              : '') +
            '<div class="detail-actions">' +
              '<button class="btn btn-primary save-wide' + (saved ? ' is-saved' : '') + '" type="button" data-action="save" data-id="' + show.id + '" data-title="' + esc(show.title) + '" aria-pressed="' + (saved ? 'true' : 'false') + '" aria-label="' + (saved ? 'Remove ' + esc(show.title) + ' from My List' : 'Save ' + esc(show.title) + ' to My List') + '">' +
                (saved ? ICON.bookmarkOn : ICON.bookmark) +
                '<span data-save-label>' + (saved ? 'In My List' : 'Save to My List') + '</span>' +
              '</button>' +
              '<label class="status-wrap" data-status-wrap' + (saved ? '' : ' hidden') + '>' +
                '<span class="sr-only">List status</span>' +
                '<select class="select" data-role="status" data-id="' + show.id + '">' +
                  lib.statuses.map(function (status) {
                    return '<option value="' + status.id + '"' + (entry && entry.status === status.id ? ' selected' : '') + '>' + esc(status.label) + '</option>';
                  }).join('') +
                '</select>' +
              '</label>' +
              '<button class="btn btn-ghost" type="button" data-action="party" data-id="' + show.id + '" data-title="' + esc(show.title) + '">' + ICON.users + ' Watch party</button>' +
              (show.trailer ? '<a class="btn btn-ghost" href="' + esc(show.trailer) + '" target="_blank" rel="noopener noreferrer">' + ICON.play + ' Trailer</a>' : '') +
            '</div>' +
          '</div>' +
        '</div>' +
      '</header>' +
      '<div class="detail-grid">' +
        '<div class="detail-main">' +
          '<section class="panel"><h2>Synopsis</h2>' +
            (show.synopsis ? paragraphs(show.synopsis) : '<p class="muted">No synopsis has been written for this title yet.</p>') +
          '</section>' +
          episodeSection(show) +
          relatedSection(show) +
          recommendationsSection(show) +
        '</div>' +
        '<aside class="detail-side">' +
          '<section class="panel"><h2>Details</h2><dl class="facts">' +
            facts.map(function (row) {
              return '<div><dt>' + esc(row[0]) + '</dt><dd>' + esc(row[1]) + '</dd></div>';
            }).join('') +
          '</dl></section>' +
          watchSection(show) +
          ((show.tags && show.tags.length)
            ? '<section class="panel"><h2>Tags</h2><div class="chips">' + chips(show.tags) + '</div></section>'
            : '') +
          (loading ? '<section class="panel"><p class="muted">Loading the full record…</p></section>' : '') +
        '</aside>' +
      '</div>' +
    '</article>';

    return html;
  }

  function paragraphs(text) {
    return String(text || '')
      .split(/\n{2,}/)
      .filter(Boolean)
      .map(function (block) { return '<p>' + esc(block).replace(/\n/g, '<br />') + '</p>'; })
      .join('');
  }

  function episodeSection(show) {
    var list = (show.episodeList || []).filter(function (ep) { return ep.url; });
    var count = show.episodes || list.length;

    if (!list.length) {
      if (!count) return '';
      return '<section class="panel"><h2>Episodes</h2>' +
        '<p class="muted">AniList has no per-episode listing for this title. It has ' + count + ' episode' + (count === 1 ? '' : 's') +
        (show.duration ? ' at about ' + show.duration + ' minutes each' : '') + '.</p>' +
      '</section>';
    }

    var shown = list.slice(0, 240);
    return '<section class="panel"><h2>Episodes <span class="panel-count">' + list.length + '</span></h2>' +
      '<ol class="ep-list">' + shown.map(function (ep) {
        return '<li><a class="ep" href="' + esc(ep.url) + '" target="_blank" rel="noopener noreferrer">' +
          '<span class="ep-n">' + String(ep.n).padStart(2, '0') + '</span>' +
          '<span class="ep-t">' + esc(ep.title || 'Episode ' + ep.n) + '</span>' +
          '<span class="ep-site">' + esc(ep.site || 'Watch') + ' ' + ICON.arrow + '</span>' +
        '</a></li>';
      }).join('') + '</ol>' +
      (list.length > shown.length ? '<p class="muted">Showing the first ' + shown.length + ' episodes.</p>' : '') +
      '<p class="ep-foot">Episode links open the official streaming site listed with this title.</p>' +
    '</section>';
  }

  function relatedSection(show) {
    var relations = show.relations || [];
    if (!relations.length) return '';
    var groups = {};
    relations.forEach(function (item) {
      var key = item.rel || 'OTHER';
      if (!groups[key]) groups[key] = [];
      groups[key].push(item);
    });
    var order = ['PREQUEL', 'SEQUEL', 'SIDE_STORY', 'SPIN_OFF', 'ALTERNATIVE', 'PARENT', 'SUMMARY', 'OTHER'];
    var known = order.filter(function (key) { return groups[key]; });
    Object.keys(groups).forEach(function (key) { if (known.indexOf(key) === -1) known.push(key); });

    return '<section class="panel"><h2>Related</h2>' + known.map(function (key) {
      return '<div class="related-group">' +
        '<h3>' + esc(RELATION_LABELS[key] || key.replace(/_/g, ' ').toLowerCase()) + '</h3>' +
        '<div class="related-grid">' + groups[key].map(function (item) {
          return '<a class="related" href="#/anime/' + item.id + '">' +
            art(item, 'related-art') +
            '<span class="related-body"><span class="related-title">' + esc(item.title) + '</span>' +
            '<span class="related-meta">' + esc(dot([fmtFormat(item.format), item.year, score(item.score) ? score(item.score) : ''])) + '</span></span>' +
          '</a>';
        }).join('') + '</div>' +
      '</div>';
    }).join('') + '</section>';
  }

  function recommendationsSection(show) {
    var recs = (show.recommendations || []).slice(0, 10);
    if (!recs.length) return '';
    return '<section class="panel"><h2>More like this</h2>' + cardGrid(recs) + '</section>';
  }

  function watchSection(show) {
    var streaming = (show.links || []).filter(function (link) { return link.type === 'STREAMING'; });
    var official = (show.links || []).filter(function (link) { return link.type === 'OFFICIAL'; }).slice(0, 4);
    var links = streaming.concat(official);
    return '<section class="panel"><h2>Where to watch</h2>' +
      (links.length
        ? '<ul class="link-list">' + links.slice(0, 7).map(function (link) {
            return '<li><a href="' + esc(link.url) + '" target="_blank" rel="noopener noreferrer">' +
              '<span class="link-dot"></span>' + esc(link.site) + ' ' + ICON.arrow + '</a></li>';
          }).join('') + '</ul>'
        : '<p class="muted">AniList lists no official stream for this title.</p>') +
      '<a class="panel-link" href="https://anilist.co/anime/' + show.id + '" target="_blank" rel="noopener noreferrer">Open on AniList ' + ICON.arrow + '</a>' +
    '</section>';
  }

  /* ------------------------------------------------------------ list view */

  function viewList(params) {
    var filter = params.status || 'all';
    var counts = lib.counts();
    var entries = lib.entries(filter);

    var tabs = [{ id: 'all', label: 'All' }].concat(lib.statuses.map(function (status) {
      return { id: status.id, label: status.label };
    }));

    if (!counts.all) {
      view.innerHTML =
        '<header class="page-head"><h1>My list</h1><p>Your shelf.</p></header>' +
        emptyState(
          'Nothing saved yet',
          'Paste an Instagram reel, a YouTube clip or any anime link and Yūgen opens the title — then save it here.',
          'Paste a link',
          'open-import'
        );
      return;
    }

    view.innerHTML =
      '<header class="page-head page-head-row">' +
        '<div><h1>My list</h1><p>' + counts.all + ' title' + (counts.all === 1 ? '' : 's') + ' in your list</p></div>' +
        '<button class="btn btn-ghost" type="button" data-action="open-import">' + ICON.link + ' Paste a link</button>' +
      '</header>' +
      '<nav class="filter-row" aria-label="List status">' + tabs.map(function (tab) {
        var href = tab.id === 'all' ? '#/list' : '#/list?status=' + tab.id;
        return '<a class="chip' + (tab.id === filter ? ' is-active' : '') + '" href="' + href + '">' +
          esc(tab.label) + ' <b>' + (counts[tab.id] || 0) + '</b></a>';
      }).join('') + '</nav>' +
      (entries.length
        ? '<div class="grid">' + entries.map(function (entry) { return card(entry, { source: true }); }).join('') + '</div>'
        : emptyState('Nothing in ' + lib.label(filter), 'Titles you move into this status will show up here.', 'See the whole list', 'nav-list'));
  }

  /* ---------------------------------------------------------- movies view */

  async function viewMovies(token, params) {
    var sort = params.sort || 'POPULARITY_DESC';
    var page = Math.max(1, Number(params.page) || 1);

    view.innerHTML = '<header class="page-head"><h1>Movies</h1><p>Loading the film shelf…</p></header>' +
      '<section class="shelf">' + skeletonRow(7) + '</section>';

    var data;
    try {
      data = await api.movies(page, sort);
    } catch (err) {
      if (token !== renderToken) return;
      view.innerHTML = '<header class="page-head"><h1>Movies</h1></header>' + errorState(err.message, '#/movies');
      return;
    }
    if (token !== renderToken) return;

    data.items.forEach(function (item) { shows.set(item.id, item); });

    view.innerHTML =
      '<header class="page-head page-head-row">' +
        '<div><h1>Movies</h1><p>' + (data.total ? num(data.total) + ' anime films in the catalogue' : 'Anime films') + '</p></div>' +
        '<label class="sort-wrap"><span class="sr-only">Sort by</span>' +
          '<select class="select" data-role="movie-sort">' +
            api.sorts.map(function (option) {
              return '<option value="' + option.id + '"' + (option.id === sort ? ' selected' : '') + '>' + esc(option.label) + '</option>';
            }).join('') +
          '</select>' +
        '</label>' +
      '</header>' +
      (data.items.length
        ? cardGrid(data.items)
        : emptyState('No films found', 'The catalogue did not return any movies for that sort.', 'Popular films', 'nav-movies')) +
      moviePager(page, data.hasNext, sort);
  }

  function moviePager(page, hasNext, sort) {
    if (page <= 1 && !hasNext) return '';
    var extra = sort && sort !== 'POPULARITY_DESC' ? '&sort=' + encodeURIComponent(sort) : '';
    return '<nav class="pager" aria-label="Pages">' +
      (page > 1 ? '<a class="btn btn-quiet" href="#/movies?page=' + (page - 1) + extra + '">Previous</a>' : '<span></span>') +
      '<span class="pager-page">Page ' + page + '</span>' +
      (hasNext ? '<a class="btn btn-ghost" href="#/movies?page=' + (page + 1) + extra + '">Next</a>' : '<span></span>') +
    '</nav>';
  }

  /* ----------------------------------------------------------- agent view */

  var AGENT_GENRES = [
    [/(?:romance|romantic|love story|rom-com|shoujo|shojo)/, 'Romance'],
    [/(?:comedy|funny|hilarious|laugh|comedic|gag)/, 'Comedy'],
    [/(?:action|fight|battle|combat|shounen|shonen)/, 'Action'],
    [/(?:adventure|journey|quest|explore)/, 'Adventure'],
    [/(?:drama|emotional|sad|cry|tearjerker|moving)/, 'Drama'],
    [/(?:fantasy|magic|magical|isekai|other world)/, 'Fantasy'],
    [/(?:horror|scary|creepy|spooky|terrifying)/, 'Horror'],
    [/(?:sci-?fi|science fiction|space|cyberpunk|futuristic)/, 'Sci-Fi'],
    [/(?:mystery|detective|whodunit|crime|investigat)/, 'Mystery'],
    [/(?:psychological|mind game|mind-bending|twisty)/, 'Psychological'],
    [/(?:slice of life|slice-of-life|wholesome|cozy|cosy|chill|calm|relaxing)/, 'Slice of Life'],
    [/(?:sports|football|basketball|volleyball|boxing|racing|swimming)/, 'Sports'],
    [/(?:music|band|idol|singing|musical)/, 'Music'],
    [/(?:mecha|robot|gundam)/, 'Mecha'],
    [/(?:supernatural|ghost|yokai|demon|spirit|curse)/, 'Supernatural'],
    [/(?:thriller|suspense|tense|gripping)/, 'Thriller'],
    [/(?:magical girl|mahou shoujo)/, 'Mahou Shoujo']
  ];

  var AGENT_EXAMPLES = [
    'Something cozy and short',
    'A film that will make me cry',
    'Dark psychological thriller',
    'Funny romance under 26 episodes',
    'Classic 90s action',
    'A movie like A Silent Voice'
  ];

  function agentPlan(raw) {
    var source = String(raw || '');
    var text = (' ' + source.toLowerCase().replace(/[^a-z0-9\s-]+/g, ' ') + ' ').replace(/\s+/g, ' ');
    var negativeText = source.toLowerCase().split(/[,.;!?]|\band\b|\bbut\b/).filter(function (clause) {
      return /\b(no|not|without|except|avoid|nothing)\b/.test(clause);
    }).join(' | ');

    var genres = [];
    var dropped = [];
    AGENT_GENRES.forEach(function (rule) {
      if (rule[0].test(negativeText)) { dropped.push(rule[1]); return; }
      if (rule[0].test(text) && genres.indexOf(rule[1]) === -1) genres.push(rule[1]);
    });

    var format = '';
    if (/\b(movie|movies|film|films)\b/.test(text)) format = 'MOVIE';
    else if (/\b(short|shorts|short-form)\b/.test(text)) format = 'TV_SHORT';
    else if (/\b(tv|series|show|season)\b/.test(text)) format = 'TV';

    var maxEpisodes = 0;
    var limit = text.match(/\b(?:under|less than|fewer than|max|at most|no more than|up to)\s+(\d{1,3})\s*(?:ep|eps|episodes?)?\b/);
    if (limit) maxEpisodes = Number(limit[1]) || 0;
    else if (/\b(short|quick|one sitting|single sitting)\b/.test(text) && format !== 'MOVIE') maxEpisodes = 14;

    var fromYear = 0;
    var toYear = 0;
    var since = text.match(/\b(?:after|since|from)\s+((?:19|20)\d{2})\b/);
    if (since) fromYear = Number(since[1]);
    if (/\b(new|newer|recent|modern|brand new|this year)\b/.test(text)) {
      fromYear = Math.max(fromYear, new Date().getFullYear() - 3);
    }
    if (/\b(classic|classics|old|older|retro|nostalgic)\b/.test(text)) toYear = 2010;

    var like = '';
    var likeMatch = source.match(/\b(?:like|similar to|in the vein of|reminds me of|remind me of)\s+([^.,;!?]{2,60})/i);
    if (likeMatch) like = likeMatch[1].replace(/\s+/g, ' ').trim();

    return {
      genres: genres,
      dropped: dropped,
      format: format,
      maxEpisodes: maxEpisodes,
      fromYear: fromYear,
      toYear: toYear,
      like: like
    };
  }

  function agentReading(plan, q) {
    var parts = plan.genres.slice();
    if (plan.format) parts.push(fmtFormat(plan.format).toLowerCase());
    if (plan.maxEpisodes) parts.push('under ' + plan.maxEpisodes + ' episodes');
    if (plan.fromYear) parts.push('from ' + plan.fromYear);
    if (plan.toYear) parts.push('before ' + plan.toYear);
    if (plan.like) parts.push('like “' + plan.like + '”');
    if (plan.dropped.length) parts.push('without ' + plan.dropped.join(' or '));
    if (!parts.length) parts.push('a search for “' + q + '”');
    return parts.join(' · ');
  }

  function agentForm(q) {
    return '<form class="agent-form" data-role="agent">' +
      '<label class="field"><span class="field-label">What do you feel like watching?</span>' +
        '<textarea class="input agent-input" name="q" rows="2" placeholder="Something funny and short, like Kaguya-sama">' + esc(q || '') + '</textarea>' +
      '</label>' +
      '<div class="sheet-row">' +
        '<button class="btn btn-primary" type="submit">Ask the agent</button>' +
        '<button class="btn btn-quiet" type="button" data-action="agent-clear">Clear</button>' +
      '</div>' +
    '</form>';
  }

  function agentExamples() {
    return '<div class="agent-examples">' + AGENT_EXAMPLES.map(function (example) {
      return '<a class="chip" href="#/agent?q=' + encodeURIComponent(example) + '">' + esc(example) + '</a>';
    }).join('') + '</div>';
  }

  function rankForAgent(items, plan) {
    var limits = plan || {};
    var genres = limits.genres || [];
    return (items || []).filter(function (show) {
      if (!show) return false;
      if (limits.format && show.format !== limits.format) return false;
      if (limits.maxEpisodes && show.episodes && show.episodes > limits.maxEpisodes) return false;
      if (limits.fromYear && (show.year || 0) < limits.fromYear) return false;
      if (limits.toYear && (show.year || 9999) > limits.toYear) return false;
      if ((limits.dropped || []).some(function (genre) {
        return (show.genres || []).indexOf(genre) !== -1;
      })) return false;
      return true;
    }).map(function (show) {
      var overlap = (show.genres || []).filter(function (genre) {
        return genres.indexOf(genre) !== -1;
      }).length;
      var affinity = overlap * 4 + (show.score || 0) / 12 +
        Math.log10((show.popularity || 50) + 10) - (lib.has(show.id) ? 0.8 : 0);
      return { show: show, affinity: affinity };
    }).sort(function (a, b) {
      return b.affinity - a.affinity;
    }).slice(0, 9).map(function (row) {
      return row.show;
    });
  }

  async function viewAgent(token, params) {
    var q = String(params.q || '').trim();
    var plan = agentPlan(q);
    var head = '<header class="page-head"><h1>Agent</h1><p>Describe the mood, the length, the vibe. It searches the catalogue for you.</p></header>' +
      agentForm(q);

    if (!q) {
      view.innerHTML = head +
        '<section class="panel"><h2>Try one of these</h2>' + agentExamples() +
        '<p class="agent-note">The agent reads your words and queries AniList directly — nothing is sent anywhere else, and no account is needed.</p></section>';
      return;
    }

    view.innerHTML = head +
      '<p class="agent-read">Reading that as <b>' + esc(agentReading(plan, q)) + '</b></p>' +
      '<section class="shelf">' + skeletonRow(6) + '</section>';

    var found = new Map();
    try {
      var tasks = plan.genres.slice(0, 3).map(function (genre) {
        return api.byGenre(genre, 'POPULARITY_DESC', 1).then(function (data) {
          data.items.forEach(function (item) { found.set(item.id, item); });
        });
      });
      if (plan.like) {
        tasks.push(api.search(plan.like, 1).then(function (data) {
          data.items.slice(0, 4).forEach(function (item) { found.set(item.id, item); });
        }));
      }
      if (!tasks.length) {
        tasks.push(api.search(q, 1).then(function (data) {
          data.items.forEach(function (item) { found.set(item.id, item); });
        }));
      }
      await Promise.all(tasks);
    } catch (err) {
      if (token !== renderToken) return;
      view.innerHTML = head + errorState(err.message, '#/agent?q=' + encodeURIComponent(q));
      return;
    }
    if (token !== renderToken) return;

    var pool = Array.from(found.values());
    var picks = rankForAgent(pool, plan);
    var relaxed = false;
    if (!picks.length) {
      picks = rankForAgent(pool, { genres: plan.genres });
      relaxed = picks.length > 0;
    }
    picks.forEach(function (show) { shows.set(show.id, show); });

    view.innerHTML = head +
      '<p class="agent-read">Reading that as <b>' + esc(agentReading(plan, q)) + '</b></p>' +
      (picks.length
        ? cardGrid(picks) +
          '<p class="agent-note">' +
            (relaxed ? 'Nothing matched the length and year limits exactly, so these ignore them. ' : '') +
            'Ranked by genre fit, score and how many people watch it.</p>'
        : emptyState('No match for that', 'Try fewer words, or name a genre and a length — “cozy fantasy, under 26 episodes”.', 'Start over', 'nav-agent'));
  }

  /* --------------------------------------------------------- history view */

  function ago(at) {
    var minutes = Math.max(0, Math.round((Date.now() - Number(at || 0)) / 60000));
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + 'm ago';
    var hours = Math.round(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    return Math.round(hours / 24) + 'd ago';
  }

  function historyRow(entry) {
    var meta = dot([
      fmtFormat(entry.format),
      entry.year,
      entry.episodes ? entry.episodes + ' ep' : '',
      ago(entry.at)
    ]);
    return '<li class="history-row">' +
      '<a class="history-link" href="#/anime/' + entry.id + '">' +
        art(entry, 'history-art') +
        '<span class="history-body">' +
          '<span class="history-title">' + esc(entry.title) + '</span>' +
          '<span class="history-meta">' + esc(meta) + '</span>' +
        '</span>' +
      '</a>' +
      '<button class="btn btn-quiet btn-xs" type="button" data-action="history-remove" data-id="' + entry.id + '"' +
        ' aria-label="Remove ' + esc(entry.title) + ' from history">Remove</button>' +
    '</li>';
  }

  function viewHistory() {
    var entries = lib.historyEntries ? lib.historyEntries() : [];

    if (!entries.length) {
      view.innerHTML = '<header class="page-head"><h1>History</h1><p>Everything you have opened, newest first.</p></header>' +
        emptyState('Nothing watched yet', 'Open any title and it appears here, on this device or in your account.', 'Browse anime', 'nav-browse');
      return;
    }

    view.innerHTML =
      '<header class="page-head page-head-row">' +
        '<div><h1>History</h1><p>' + entries.length + ' title' + (entries.length === 1 ? '' : 's') + ' opened</p></div>' +
        '<button class="btn btn-quiet" type="button" data-action="history-clear">Clear history</button>' +
      '</header>' +
      '<ul class="history-list">' + entries.map(historyRow).join('') + '</ul>';
  }

  /* --------------------------------------------------------- profile view */

  function viewProfile() {
    var data = (profile && profile.get) ? profile.get() : { name: '', accent: '#2ea7e0' };
    var me = (profile && profile.identity) ? profile.identity() : null;
    var signedIn = Boolean(me);
    var shown = (me && me.name) || data.name || 'Guest';
    var glyph = (shown.charAt(0) || '?').toUpperCase();
    var counts = lib.counts();
    var watched = lib.historyCount ? lib.historyCount() : 0;
    var recent = (lib.historyEntries ? lib.historyEntries() : []).slice(0, 5);
    var accents = (profile && profile.accents) ? profile.accents : [{ label: 'Cyan', value: '#2ea7e0' }];

    view.innerHTML =
      '<header class="page-head"><h1>Profile</h1><p>How you appear, and what this browser remembers.</p></header>' +
      '<section class="profile-card">' +
        '<span class="profile-avatar" style="--accent:' + esc(data.accent) + '" aria-hidden="true">' + esc(glyph) + '</span>' +
        '<div class="profile-ident">' +
          '<h2>' + esc(shown) + (me && me.owner ? ' <span class="owner-tag">Owner</span>' : '') + '</h2>' +
          '<p>' + esc(signedIn ? (me.email || 'Signed in') : 'Not signed in') + '</p>' +
          '<p>' + (signedIn
            ? 'Your list and history follow this account on every device.'
            : 'Your list and history stay in this browser until you sign in.') + '</p>' +
        '</div>' +
        '<button class="btn btn-ghost" type="button" data-action="open-account">' + (signedIn ? 'Account' : 'Sign in') + '</button>' +
      '</section>' +
      '<form class="panel profile-form" data-role="profile">' +
        '<h2>Make it yours</h2>' +
        '<label class="field"><span class="field-label">Display name</span>' +
          '<input class="input" name="name" type="text" maxlength="24" autocomplete="nickname"' +
            ' placeholder="' + esc(me && me.owner ? 'Whael' : 'What friends see') + '" value="' + esc(data.name) + '" />' +
        '</label>' +
        '<div><p class="field-label">Avatar colour</p><div class="profile-swatches">' +
          accents.map(function (accent) {
            return '<label class="swatch" title="' + esc(accent.label) + '">' +
              '<input type="radio" name="accent" value="' + esc(accent.value) + '"' + (accent.value === data.accent ? ' checked' : '') + ' />' +
              '<span class="swatch-dot" style="--sw:' + esc(accent.value) + '"></span>' +
              '<span class="sr-only">' + esc(accent.label) + '</span>' +
            '</label>';
          }).join('') +
        '</div></div>' +
        '<div class="sheet-row">' +
          '<button class="btn btn-primary" type="submit">Save profile</button>' +
          (data.name ? '<button class="btn btn-quiet" type="button" data-action="profile-reset">Use account name</button>' : '') +
        '</div>' +
      '</form>' +
      '<section class="panel"><h2>Your shelf</h2>' +
        '<div class="stat-grid">' +
          '<div class="stat"><b>' + counts.all + '</b><span>Saved</span></div>' +
          '<div class="stat"><b>' + (counts.watching || 0) + '</b><span>Watching</span></div>' +
          '<div class="stat"><b>' + (counts.completed || 0) + '</b><span>Completed</span></div>' +
          '<div class="stat"><b>' + watched + '</b><span>Opened</span></div>' +
        '</div>' +
        '<a class="panel-link" href="#/list">Open My List ' + ICON.arrow + '</a>' +
      '</section>' +
      '<section class="panel"><h2>Recently viewed</h2>' +
        (recent.length
          ? '<ul class="history-list">' + recent.map(historyRow).join('') + '</ul>' +
            '<a class="panel-link" href="#/history">Open history ' + ICON.arrow + '</a>'
          : '<p class="muted">Nothing yet — open a title and it lands here.</p>') +
      '</section>';
  }

  /* --------------------------------------------------------------- router */

  function parseHash() {
    var raw = location.hash.replace(/^#/, '');
    if (!raw) raw = '/';
    var parts = raw.split('?');
    var segments = parts[0].split('/').filter(Boolean);
    var params = {};
    new URLSearchParams(parts[1] || '').forEach(function (value, key) { params[key] = value; });

    if (!segments.length) return { name: 'home', params: params };
    if (segments[0] === 'anime' && segments[1]) return { name: 'detail', id: Number(segments[1]), params: params };
    if (segments[0] === 'browse') return { name: 'browse', params: params };
    if (segments[0] === 'search') return { name: 'search', params: params };
    if (segments[0] === 'list') return { name: 'list', params: params };
    if (segments[0] === 'movies') return { name: 'movies', params: params };
    if (segments[0] === 'agent') return { name: 'agent', params: params };
    if (segments[0] === 'history') return { name: 'history', params: params };
    if (segments[0] === 'profile') return { name: 'profile', params: params };
    return { name: 'home', params: params };
  }

  function setActiveNav(name) {
    if (!nav) return;
    var target = name === 'detail' ? 'home' : name === 'search' ? 'browse' : name;
    Array.prototype.forEach.call(nav.querySelectorAll('a'), function (link) {
      link.classList.toggle('is-active', link.dataset.nav === target);
    });
  }

  function setListCount() {
    if (!listCount) return;
    var count = lib.counts().all;
    listCount.textContent = count ? String(count) : '';
    listCount.classList.toggle('has-count', count > 0);
  }

  async function render() {
    var token = ++renderToken;
    var route = parseHash();
    current = route;
    shows = new Map();
    setActiveNav(route.name);
    setListCount();

    if (!(route.name === 'detail' && !route.id)) {
      window.scrollTo(0, 0);
    }

    if (route.name === 'home') {
      document.title = 'Yūgen — anime, anywhere';
      await viewHome(token);
    } else if (route.name === 'browse') {
      document.title = 'Browse — Yūgen';
      await viewBrowse(token, route.params);
    } else if (route.name === 'search') {
      document.title = 'Search — Yūgen';
      await viewSearch(token, route.params);
    } else if (route.name === 'list') {
      document.title = 'My list — Yūgen';
      viewList(route.params);
    } else if (route.name === 'movies') {
      document.title = 'Movies — Yūgen';
      await viewMovies(token, route.params);
    } else if (route.name === 'agent') {
      document.title = 'Agent — Yūgen';
      await viewAgent(token, route.params);
    } else if (route.name === 'history') {
      document.title = 'History — Yūgen';
      viewHistory();
    } else if (route.name === 'profile') {
      document.title = 'Profile — Yūgen';
      viewProfile();
    } else if (route.name === 'detail') {
      document.title = 'Title — Yūgen';
      await viewDetail(token, route.id);
    } else {
      location.replace('#/');
    }
  }

  /* -------------------------------------------------------------- actions */

  function syncSaveButtons(id) {
    var entry = lib.get(id);
    var saved = Boolean(entry);
    Array.prototype.forEach.call(document.querySelectorAll('[data-action="save"][data-id="' + id + '"]'), function (button) {
      button.classList.toggle('is-saved', saved);
      button.setAttribute('aria-pressed', saved ? 'true' : 'false');
      var label = button.querySelector('[data-save-label]');
      if (label) label.textContent = saved ? 'In My List' : 'Save to My List';
      var title = button.dataset.title || '';
      if (title) {
        button.setAttribute('aria-label', (saved ? 'Remove ' : 'Save ') + title + (saved ? ' from My List' : ' to My List'));
      }
      var icon = button.querySelector('svg');
      if (icon) icon.outerHTML = saved ? ICON.bookmarkOn : ICON.bookmark;
    });
    var wrap = document.querySelector('[data-status-wrap]');
    if (wrap) {
      wrap.hidden = !saved;
      var select = wrap.querySelector('select');
      if (select && entry) select.value = entry.status;
    }
    setListCount();
  }

  function handleSave(id) {
    var key = Number(id);
    var fromCatalogue = shows.has(key);
    var show = shows.get(key) || lib.get(key);
    if (!show) return;
    var source = importedSource(key);
    var result = lib.toggle(show, source);
    if (result.saved) clearImportedSource();
    syncSaveButtons(key);
    toast(result.saved ? 'Saved “' + show.title + '” to My List' : 'Removed “' + show.title + '” from My List');

    /* My List is a shelf of saved things, and a card removed from it has to
       leave. A card that exists only in the library (the home shelf's
       "From your list" row) does too. */
    if (current.name === 'list') {
      viewList(current.params);
    } else if (!fromCatalogue) {
      render();
    }
  }

  document.addEventListener('click', function (event) {
    var trigger = event.target.closest('[data-action]');
    if (!trigger) return;
    var action = trigger.dataset.action;

    if (action === 'save') {
      event.preventDefault();
      handleSave(trigger.dataset.id);
      return;
    }

    if (action === 'open-import') {
      event.preventDefault();
      openImport('');
      return;
    }

    if (action === 'party') {
      event.preventDefault();
      if (window.Yugen && window.Yugen.social) {
        window.Yugen.social.openInvite(Number(trigger.dataset.id), trigger.dataset.title || '');
      }
      return;
    }

    if (action === 'skip') {
      event.preventDefault();
      view.setAttribute('tabindex', '-1');
      view.focus();
      window.scrollTo(0, 0);
      return;
    }

    if (action === 'retry') {
      event.preventDefault();
      location.hash = trigger.dataset.hash || '#/';
      render();
      return;
    }

    if (action === 'nav-home') {
      event.preventDefault();
      location.hash = '#/';
      return;
    }

    if (action === 'nav-list') {
      event.preventDefault();
      location.hash = '#/list';
      return;
    }

    if (action === 'open-account') {
      event.preventDefault();
      var accountBtn = document.getElementById('accountBtn');
      if (accountBtn) accountBtn.click();
      return;
    }

    if (action === 'nav-browse') {
      event.preventDefault();
      location.hash = '#/browse';
      return;
    }

    if (action === 'nav-movies') {
      event.preventDefault();
      location.hash = '#/movies';
      return;
    }

    if (action === 'nav-agent') {
      event.preventDefault();
      location.hash = '#/agent';
      return;
    }

    if (action === 'history-remove') {
      event.preventDefault();
      if (lib.historyRemove) lib.historyRemove(trigger.dataset.id);
      if (current.name === 'history') viewHistory();
      else if (current.name === 'profile') viewProfile();
      toast('Removed from history');
      return;
    }

    if (action === 'history-clear') {
      event.preventDefault();
      if (lib.historyClear) lib.historyClear();
      if (current.name === 'history') viewHistory();
      else if (current.name === 'profile') viewProfile();
      toast('History cleared');
      return;
    }

    if (action === 'agent-clear') {
      event.preventDefault();
      var agentField = document.querySelector('.agent-input');
      if (agentField) { agentField.value = ''; agentField.focus(); }
      return;
    }

    if (action === 'profile-reset') {
      event.preventDefault();
      if (profile && profile.set) profile.set({ name: '' });
      viewProfile();
      toast('Using your account name again');
      return;
    }

    if (action === 'open-candidate') {
      event.preventDefault();
      var candidate = importCandidates.get(Number(trigger.dataset.id));
      if (!candidate) return;
      goToShow(candidate, importSource);
      return;
    }

    if (action === 'import-find') {
      event.preventDefault();
      runImport();
      return;
    }

    if (action === 'import-clear') {
      event.preventDefault();
      importInput.value = '';
      importResults.innerHTML = '';
      setImportStatus('', false);
      importInput.focus();
      return;
    }

    if (action === 'close-import') {
      event.preventDefault();
      closeImport();
    }
  });

  document.addEventListener('change', function (event) {
    var select = event.target.closest('select[data-role]');
    if (!select) return;

    if (select.dataset.role === 'status') {
      var entry = lib.setStatus(Number(select.dataset.id), select.value);
      if (entry) toast('Moved to ' + lib.label(select.value));
      if (current.name === 'list') viewList(current.params);
      return;
    }

    if (select.dataset.role === 'movie-sort') {
      location.hash = '#/movies' + (select.value !== 'POPULARITY_DESC' ? '?sort=' + encodeURIComponent(select.value) : '');
      return;
    }

    if (select.dataset.role === 'sort') {
      var params = [];
      if (select.dataset.genre) params.push('genre=' + encodeURIComponent(select.dataset.genre));
      if (select.dataset.status) params.push('status=' + encodeURIComponent(select.dataset.status));
      if (select.value !== 'POPULARITY_DESC') params.push('sort=' + encodeURIComponent(select.value));
      location.hash = '#/browse' + (params.length ? '?' + params.join('&') : '');
    }
  });

  /* --------------------------------------------------------------- import */

  function setImportStatus(text, busy) {
    if (!importStatus) return;
    importStatus.hidden = !text;
    importStatus.innerHTML = (busy ? '<span class="spinner" aria-hidden="true"></span>' : '') + esc(text || '');
  }

  function openImport(prefill) {
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', 'open');
    }
    importResults.innerHTML = '';
    importCandidates = new Map();
    importSource = null;
    setImportStatus('', false);
    if (importHint) importHint.textContent = '';
    importInput.value = prefill || '';
    setTimeout(function () { importInput.focus(); }, 40);
  }

  function closeImport() {
    importSeq += 1;
    if (dialog && typeof dialog.close === 'function' && dialog.open) dialog.close();
    else if (dialog) dialog.removeAttribute('open');
  }

  function applySourceNote(source) {
    if (!importHint) return;
    if (!source) {
      importHint.textContent = '';
      return;
    }
    importHint.textContent = 'Detected: ' + source.label + (source.host ? ' · ' + source.host : '');
  }

  async function runImport() {
    if (!importInput) return;
    var raw = importInput.value.trim();
    if (!raw) {
      setImportStatus('Paste a link or the anime name first.', false);
      importInput.focus();
      return;
    }

    var seq = ++importSeq;
    importResults.innerHTML = '';
    importCandidates = new Map();
    setImportStatus('Reading the link…', true);

    var result;
    try {
      result = await media.inspect(raw);
    } catch (err) {
      if (seq !== importSeq) return;
      applySourceNote(err.source || null);
      setImportStatus(err.message, false);
      return;
    }
    if (seq !== importSeq) return;

    importSource = result.source || null;
    applySourceNote(importSource);

    if (result.direct) {
      setImportStatus('Opening the title from the ' + (importSource ? importSource.label : '') + ' link…', true);
      try {
        var direct = result.direct.kind === 'anilist'
          ? await api.get(result.direct.id)
          : await api.byMal(result.direct.id);
        if (seq !== importSeq) return;
        if (!direct) throw new Error('That link points at a title the catalogue does not have.');
        goToShow(direct, importSource);
      } catch (err) {
        if (seq !== importSeq) return;
        setImportStatus(err.message, false);
      }
      return;
    }

    setImportStatus('Looking for “' + result.title + '”…', true);

    var queries = (result.queries && result.queries.length) ? result.queries.slice(0, 3) : [result.query];
    var best = null;

    try {
      for (var i = 0; i < queries.length; i++) {
        var found = await api.search(queries[i], 1);
        if (seq !== importSeq) return;
        if (!found.items.length) continue;
        var ranked = media.rank(found.items, queries[i]);
        if (!best || ranked[0].match > best.ranked[0].match) {
          best = { ranked: ranked, query: queries[i], items: found.items };
        }
        if (best.ranked[0].match >= 0.72) break;
      }
    } catch (err) {
      if (seq !== importSeq) return;
      setImportStatus(err.message, false);
      return;
    }
    if (seq !== importSeq) return;

    if (!best) {
      setImportStatus('Nothing matched “' + result.title + '”. Try the title on its own, or the English name.', false);
      return;
    }

    /* A single generic word ("hunter") can equal an obscure title exactly.
       Auto-opening that is worse than showing the choices, so a one-word
       query has to land on something the catalogue actually knows. */
    var top = best.ranked[0];
    var queryWords = best.query.trim().split(/\s+/).filter(Boolean).length;
    var wellKnown = (top.show.popularity || 0) >= 4000;
    if (top.match >= 0.72 && queries.length && (queryWords > 1 || wellKnown)) {
      goToShow(top.show, importSource);
      return;
    }

    setImportStatus('Found ' + best.items.length + ' title' + (best.items.length === 1 ? '' : 's') + ' for “' + best.query + '”. Pick the one from your link.', false);
    renderCandidates(best.ranked, result);
  }

  function renderCandidates(ranked, result) {
    var list = ranked.slice(0, 8);
    list.forEach(function (row) { importCandidates.set(row.show.id, row.show); });

    importResults.innerHTML =
      (result.notes && result.notes.length ? '<p class="import-note">' + esc(result.notes.join(' ')) + '</p>' : '') +
      '<ul class="candidates">' + list.map(function (row) {
        var show = row.show;
        return '<li><button type="button" class="candidate" data-action="open-candidate" data-id="' + show.id + '">' +
          art(show, 'candidate-art') +
          '<span class="candidate-body">' +
            '<span class="candidate-title">' + esc(show.title) + '</span>' +
            '<span class="candidate-meta">' + esc(dot([fmtFormat(show.format), show.year, score(show.score) ? score(show.score) + ' score' : '', lib.has(show.id) ? 'In My List' : ''])) + '</span>' +
          '</span>' +
          '<span class="candidate-go">' + ICON.arrow + '</span>' +
        '</button></li>';
      }).join('') + '</ul>' +
      '<p class="import-tip">None of these? Close this and paste a more exact title — English or Japanese both work.</p>';
  }

  function goToShow(show, source) {
    if (!show) return;
    saveSource(show.id, source);
    closeImport();
    var hash = '#/anime/' + show.id;
    if (location.hash === hash) render();
    else location.hash = hash;
    toast('Opened “' + show.title + '”');
  }

  /* ------------------------------------------------------------- search UI */

  var suggestTimer = null;
  var suggestSeq = 0;

  function hideSuggest() {
    if (suggestBox) {
      suggestBox.innerHTML = '';
      suggestBox.classList.remove('is-open');
    }
  }

  function renderSuggest(query, items) {
    if (!suggestBox) return;
    var html = '<button type="button" class="suggest-search" data-suggest-search="' + esc(query) + '">Search for “' + esc(query) + '”</button>';
    html += items.slice(0, 6).map(function (show) {
      return '<a class="suggest-item" href="#/anime/' + show.id + '">' +
        art(show, 'suggest-art') +
        '<span class="suggest-body"><span class="suggest-title">' + esc(show.title) + '</span>' +
        '<span class="suggest-meta">' + esc(dot([fmtFormat(show.format), show.year])) + '</span></span>' +
      '</a>';
    }).join('');
    suggestBox.innerHTML = html;
    suggestBox.classList.add('is-open');
  }

  if (searchInput) {
    searchInput.addEventListener('input', function () {
      var query = searchInput.value.trim();
      clearTimeout(suggestTimer);
      if (query.length < 2) { hideSuggest(); return; }
      var seq = ++suggestSeq;
      suggestTimer = setTimeout(function () {
        api.search(query, 1).then(function (found) {
          if (seq !== suggestSeq) return;
          if (document.activeElement !== searchInput) return;
          renderSuggest(query, found.items);
        }).catch(function () { /* offline typing: submit still works */ });
      }, 260);
    });

    searchInput.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { hideSuggest(); searchInput.blur(); }
    });
  }

  document.addEventListener('click', function (event) {
    var searchAction = event.target.closest('[data-suggest-search]');
    if (searchAction) {
      var term = searchAction.dataset.suggestSearch;
      hideSuggest();
      searchInput.blur();
      location.hash = '#/search?q=' + encodeURIComponent(term);
      return;
    }
    if (suggestBox && !event.target.closest('.search-wrap')) hideSuggest();
    if (suggestBox && event.target.closest('.suggest-item')) hideSuggest();
  });

  if (searchForm) {
    searchForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var term = searchInput.value.trim();
      if (!term) return;
      hideSuggest();
      searchInput.blur();
      var hash = '#/search?q=' + encodeURIComponent(term);
      if (location.hash === hash) render();
      else location.hash = hash;
    });
  }

  document.addEventListener('submit', function (event) {
    var agentForm = event.target.closest('[data-role="agent"]');
    if (agentForm) {
      event.preventDefault();
      var field = agentForm.querySelector('.agent-input');
      var value = field ? field.value.trim() : '';
      if (!value) { if (field) field.focus(); return; }
      var hash = '#/agent?q=' + encodeURIComponent(value);
      if (location.hash === hash) render();
      else location.hash = hash;
      return;
    }

    var profileForm = event.target.closest('[data-role="profile"]');
    if (profileForm) {
      event.preventDefault();
      if (profile && profile.set) {
        profile.set({
          name: (profileForm.elements.name && profileForm.elements.name.value) || '',
          accent: (profileForm.elements.accent && profileForm.elements.accent.value) || ''
        });
        toast('Profile saved');
      }
      viewProfile();
    }
  });

  window.addEventListener('yugen:profile-changed', function () {
    if (current.name === 'profile') viewProfile();
  });

  window.addEventListener('yugen:profile-user', function () {
    if (current.name === 'profile') viewProfile();
  });

  document.addEventListener('keydown', function (event) {
    var tag = (event.target.tagName || '').toLowerCase();
    var typing = tag === 'input' || tag === 'textarea' || tag === 'select' || event.target.isContentEditable;
    if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  });

  /* ------------------------------------------------------------ import UI */

  if (dialog) {
    dialog.addEventListener('click', function (event) {
      if (event.target === dialog) closeImport();
    });
    dialog.addEventListener('close', function () { importSeq += 1; });
    var closeButton = dialog.querySelector('[data-close-import]');
    if (closeButton) closeButton.addEventListener('click', closeImport);
  }

  if (importInput) {
    importInput.addEventListener('keydown', function (event) {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        runImport();
      }
    });

    importInput.addEventListener('paste', function () {
      setTimeout(function () {
        var value = importInput.value.trim();
        if (!value) return;
        var urls = value.match(/https?:\/\/\S+/);
        if (urls) applySourceNote(media.describeSource(urls[0]));
      }, 0);
    });
  }

  window.addEventListener('yugen:library-changed', function () {
    setListCount();
  });

  /* An account merge (the first sign-in, or another device) changes the shelf
     under the current page, so redraw whatever is showing one. */
  window.addEventListener('yugen:library-remote', function () {
    setListCount();
    if (current.name === 'list') viewList(current.params);
    else if (current.name === 'home') render();
  });

  window.addEventListener('hashchange', render);

  /* Boot */
  render();
})(window.Yugen);
