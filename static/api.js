/* ==========================================================================
   Yūgen static edition — catalogue client
   --------------------------------------------------------------------------
   The static build has no server, so the catalogue is read straight from
   AniList's public GraphQL API. It allows cross-origin reads, needs no key and
   returns everything the pages use: art, scores, genres, relations, episode
   lists, trailers and the "where to watch" links.

   Three things keep it civil:
     * requests are coalesced (two views asking for trending share one call),
     * answers are cached in sessionStorage for ten minutes,
     * a 429/5xx is retried twice with a short backoff before failing.
   ========================================================================== */
(function (Y) {
  'use strict';
  if (Y.api) return;

  var ENDPOINT = 'https://graphql.anilist.co';
  var TTL = 10 * 60 * 1000;
  var inflight = new Map();

  var CORE =
    'id idMal type ' +
    'title { romaji english native } ' +
    'coverImage { extraLarge large color } ' +
    'bannerImage ' +
    'format seasonYear season status episodes duration ' +
    'averageScore popularity favourites ' +
    'genres description(asHtml: false) ' +
    'studios(isMain: true) { nodes { name } } ' +
    'nextAiringEpisode { episode timeUntilAiring airingAt } ' +
    'trailer { id site thumbnail } ' +
    'externalLinks { url site type }';

  var LIST_QUERY =
    'query ($page: Int, $perPage: Int, $sort: [MediaSort], $status: MediaStatus, $genre: String, $season: MediaSeason, $seasonYear: Int, $search: String, $format: MediaFormat) { ' +
    'Page(page: $page, perPage: $perPage) { ' +
    'pageInfo { total currentPage hasNextPage lastPage } ' +
    'media(type: ANIME, isAdult: false, sort: $sort, status: $status, genre: $genre, season: $season, seasonYear: $seasonYear, search: $search, format: $format) { ' + CORE + ' } ' +
    '} }';

  var DETAIL_QUERY =
    'query ($id: Int) { Media(id: $id, type: ANIME) { ' + CORE + ' ' +
    'source countryOfOrigin startDate { year month day } endDate { year month day } ' +
    'tags { name rank isMediaSpoiler } ' +
    'streamingEpisodes { title thumbnail url site } ' +
    'relations { edges { relationType node { id type title { romaji english } coverImage { large } format seasonYear averageScore } } } ' +
    'recommendations(perPage: 12, sort: RATING_DESC) { nodes { mediaRecommendation { id title { romaji english } coverImage { large } format seasonYear averageScore } } } ' +
    '} }';

  var BY_MAL_QUERY =
    'query ($malId: Int) { Media(idMal: $malId, type: ANIME) { ' + CORE + ' } }';

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function readCache(key) {
    try {
      var raw = sessionStorage.getItem(key);
      if (!raw) return null;
      var entry = JSON.parse(raw);
      if (!entry || !entry.at || Date.now() - entry.at > TTL) return null;
      return entry.data;
    } catch (err) {
      return null;
    }
  }

  function writeCache(key, data) {
    try {
      sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), data: data }));
    } catch (err) {
      /* private mode or a full quota: the page still works without the cache */
    }
  }

  function cacheKey(query, variables) {
    var source = query + JSON.stringify(variables);
    var hash = 5381;
    for (var i = 0; i < source.length; i++) hash = ((hash * 33) ^ source.charCodeAt(i)) >>> 0;
    return 'yugen.gql.' + hash;
  }

  function gql(query, variables) {
    var key = cacheKey(query, variables || {});
    var cached = readCache(key);
    if (cached) return Promise.resolve(cached);
    if (inflight.has(key)) return inflight.get(key);

    var run = (async function () {
      var lastError = null;
      for (var attempt = 0; attempt < 3; attempt++) {
        try {
          var res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ query: query, variables: variables || {} })
          });

          if (res.status === 429 || res.status >= 500) {
            lastError = new Error(res.status === 429
              ? 'The catalogue is rate-limiting us for a moment.'
              : 'The catalogue is not answering right now.');
            await wait(800 * (attempt + 1));
            continue;
          }

          var json = null;
          try { json = await res.json(); } catch (err) { json = null; }

          if (!res.ok) {
            var message = json && json.errors && json.errors[0] && json.errors[0].message;
            throw new Error(message || 'The catalogue answered with ' + res.status + '.');
          }
          if (!json || !json.data) throw new Error('The catalogue sent an empty answer.');
          if (json.errors && json.errors.length) {
            throw new Error(json.errors[0].message || 'The catalogue rejected the request.');
          }

          writeCache(key, json.data);
          return json.data;
        } catch (err) {
          lastError = err;
          if (attempt === 2) break;
          await wait(500 * (attempt + 1));
        }
      }
      throw lastError || new Error('The catalogue is unavailable.');
    })();

    inflight.set(key, run);
    run.then(function () { inflight.delete(key); }, function () { inflight.delete(key); });
    return run;
  }

  /* ------------------------------------------------------------------------
     Shape
     ------------------------------------------------------------------------ */

  function decodeEntities(value) {
    return String(value)
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#0?39;/gi, "'")
      .replace(/&#(\d+);/g, function (match, code) { return String.fromCharCode(Number(code)); });
  }

  /* AniList sends light HTML even with asHtml:false: <br>, <i>, &. */
  function plain(value) {
    if (!value) return '';
    return decodeEntities(String(value)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>\s*<p>/gi, '\n\n')
      .replace(/<[^>]+>/g, ''))
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function coverOf(media) {
    var art = media && media.coverImage;
    if (!art) return '';
    return art.extraLarge || art.large || '';
  }

  function show(media) {
    if (!media || !media.id) return null;
    var title = media.title || {};
    var studios = media.studios && media.studios.nodes ? media.studios.nodes : [];
    return {
      id: media.id,
      malId: media.idMal || null,
      title: title.romaji || title.english || title.native || 'Untitled',
      english: title.english || '',
      native: title.native || '',
      cover: coverOf(media),
      banner: media.bannerImage || '',
      color: (media.coverImage && media.coverImage.color) || '#2ea7e0',
      format: media.format || '',
      year: media.seasonYear || (media.startDate && media.startDate.year) || null,
      season: media.season || '',
      status: media.status || '',
      episodes: media.episodes || null,
      duration: media.duration || null,
      score: media.averageScore || null,
      popularity: media.popularity || 0,
      favourites: media.favourites || 0,
      genres: media.genres || [],
      synopsis: plain(media.description),
      studios: studios.map(function (studio) { return studio.name; }),
      nextEp: media.nextAiringEpisode || null,
      trailer: media.trailer && media.trailer.site === 'youtube' && media.trailer.id
        ? 'https://www.youtube.com/watch?v=' + media.trailer.id
        : '',
      links: (media.externalLinks || [])
        .filter(function (link) { return link && link.url; })
        .map(function (link) {
          return { url: link.url, site: link.site || 'Link', type: link.type || '' };
        })
    };
  }

  function detail(media) {
    var base = show(media);
    if (!base) return null;

    base.tags = (media.tags || [])
      .filter(function (tag) { return tag && !tag.isMediaSpoiler; })
      .slice(0, 14)
      .map(function (tag) { return tag.name; });

    base.startDate = media.startDate || null;
    base.endDate = media.endDate || null;
    base.source = media.source || '';
    base.country = media.countryOfOrigin || '';

    base.episodeList = (media.streamingEpisodes || [])
      .filter(function (ep) { return ep; })
      .map(function (ep, index) {
        return {
          n: index + 1,
          title: ep.title || '',
          url: ep.url || '',
          site: ep.site || '',
          thumb: ep.thumbnail || ''
        };
      });

    base.relations = ((media.relations && media.relations.edges) || [])
      .filter(function (edge) { return edge && edge.node && edge.node.type === 'ANIME'; })
      .map(function (edge) {
        var related = show(edge.node);
        if (!related) return null;
        related.rel = edge.relationType || 'RELATED';
        return related;
      })
      .filter(Boolean);

    base.recommendations = ((media.recommendations && media.recommendations.nodes) || [])
      .map(function (node) { return node && node.mediaRecommendation; })
      .filter(Boolean)
      .map(show)
      .filter(Boolean);

    return base;
  }

  /* ------------------------------------------------------------------------
     Requests
     ------------------------------------------------------------------------ */

  function pageOf(data) {
    var page = (data && data.Page) || {};
    var info = page.pageInfo || {};
    var items = (page.media || []).map(show).filter(Boolean);
    return {
      items: items,
      page: info.currentPage || 1,
      hasNext: Boolean(info.hasNextPage),
      total: info.total || 0
    };
  }

  function listPage(variables) {
    var vars = Object.assign({ page: 1, perPage: 24 }, variables || {});
    return gql(LIST_QUERY, vars).then(pageOf);
  }

  function trending(page) {
    return listPage({ page: page || 1, perPage: 20, sort: ['TRENDING_DESC'] });
  }

  function popular(page) {
    return listPage({ page: page || 1, perPage: 20, sort: ['POPULARITY_DESC'] });
  }

  function topRated(page) {
    return listPage({ page: page || 1, perPage: 20, sort: ['SCORE_DESC'] });
  }

  function airing(page) {
    return listPage({ page: page || 1, perPage: 20, sort: ['POPULARITY_DESC'], status: 'RELEASING' });
  }

  function upcoming(page) {
    return listPage({ page: page || 1, perPage: 20, sort: ['POPULARITY_DESC'], status: 'NOT_YET_RELEASED' });
  }

  function search(term, page) {
    var query = String(term || '').trim();
    if (!query) return Promise.resolve({ items: [], page: 1, hasNext: false, total: 0 });
    return listPage({ page: page || 1, perPage: 24, sort: ['SEARCH_MATCH'], search: query });
  }

  function byGenre(genre, sort, page) {
    return listPage({
      page: page || 1,
      perPage: 24,
      genre: genre || null,
      sort: [sort || 'POPULARITY_DESC']
    });
  }

  function byFormat(format, sort, page) {
    return listPage({
      page: page || 1,
      perPage: 24,
      format: format || 'MOVIE',
      sort: [sort || 'POPULARITY_DESC']
    });
  }

  function movies(page, sort) {
    return byFormat('MOVIE', sort, page);
  }

  function byMal(malId) {
    return gql(BY_MAL_QUERY, { malId: Number(malId) }).then(function (data) {
      return data && data.Media ? show(data.Media) : null;
    });
  }

  function get(id) {
    return gql(DETAIL_QUERY, { id: Number(id) }).then(function (data) {
      if (!data || !data.Media) throw new Error('That title is not in the catalogue.');
      return detail(data.Media);
    });
  }

  Y.api = {
    genres: [
      'Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Horror', 'Mahou Shoujo',
      'Mecha', 'Music', 'Mystery', 'Psychological', 'Romance', 'Sci-Fi',
      'Slice of Life', 'Sports', 'Supernatural', 'Thriller'
    ],
    sorts: [
      { id: 'POPULARITY_DESC', label: 'Most popular' },
      { id: 'TRENDING_DESC', label: 'Trending now' },
      { id: 'SCORE_DESC', label: 'Highest rated' },
      { id: 'START_DATE_DESC', label: 'Newest' },
      { id: 'TITLE_ROMAJI', label: 'Title A–Z' }
    ],
    trending: trending,
    popular: popular,
    topRated: topRated,
    airing: airing,
    upcoming: upcoming,
    search: search,
    byGenre: byGenre,
    byFormat: byFormat,
    movies: movies,
    byMal: byMal,
    get: get,
    show: show,
    plain: plain
  };
})(window.Yugen = window.Yugen || {});
