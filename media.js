/* ==========================================================================
   Yūgen static edition — link import
   --------------------------------------------------------------------------
   Paste a link (Instagram, YouTube, TikTok, X, Pinterest, AniList,
   MyAnimeList, a blog, a bare URL) or paste the caption itself, and this turns
   it into the one thing the catalogue can be asked for: a title.

   What each source honestly gives a browser:
     YouTube, TikTok   an oEmbed endpoint: public, keyless, CORS-enabled, so
                       the real video title is available.
     AniList, MAL      the URL itself carries the exact id — no guessing.
     Instagram, X      nothing. Neither exposes a post's caption to another
                       site without a token, so the caption text (or a typed
                       title) is used, and the UI says so instead of pretending.

   Everything else falls back to reading the URL's slug, which is how links
   like /anime/naruto-shippuden-episode-12 still resolve.
   ========================================================================== */
(function (Y) {
  'use strict';
  if (Y.media) return;

  var URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

  var HOSTS = [
    [/(^|\.)instagram\.com$/, 'instagram', 'Instagram'],
    [/(^|\.)instagr\.am$/, 'instagram', 'Instagram'],
    [/(^|\.)youtube\.com$/, 'youtube', 'YouTube'],
    [/(^|\.)youtu\.be$/, 'youtube', 'YouTube'],
    [/(^|\.)tiktok\.com$/, 'tiktok', 'TikTok'],
    [/(^|\.)twitter\.com$/, 'x', 'X'],
    [/(^|\.)x\.com$/, 'x', 'X'],
    [/(^|\.)threads\.net$/, 'threads', 'Threads'],
    [/(^|\.)pinterest\.[a-z.]+$/, 'pinterest', 'Pinterest'],
    [/(^|\.)facebook\.com$/, 'facebook', 'Facebook'],
    [/(^|\.)reddit\.com$/, 'reddit', 'Reddit'],
    [/(^|\.)tumblr\.com$/, 'tumblr', 'Tumblr'],
    [/(^|\.)snapchat\.com$/, 'snapchat', 'Snapchat'],
    [/(^|\.)anilist\.co$/, 'anilist', 'AniList'],
    [/(^|\.)myanimelist\.net$/, 'mal', 'MyAnimeList'],
    [/(^|\.)imdb\.com$/, 'imdb', 'IMDb']
  ];

  /* Words that are never a title on their own. */
  var NOISE = [
    'anime', 'animes', 'manga', 'edit', 'edits', 'amv', 'mmv', 'fyp', 'foryou', 'foryoupage',
    'viral', 'trending', 'explore', 'reels', 'reel', 'shorts', 'short', 'video', 'watch',
    'full', 'episode', 'episodes', 'ep', 'season', 'part', 'clip', 'clips', 'scene', 'scenes',
    'sub', 'subs', 'dub', 'dubs', 'hd', '4k', '1080p', '720p', 'official', 'trailer', 'teaser',
    'ost', 'opening', 'ending', 'op', 'ed', 'mv', 'music', 'song', 'lyrics', 'cover',
    'follow', 'like', 'share', 'subscribe', 'comment', 'comments', 'link', 'bio', 'credit',
    'credits', 'source', 'via', 'ig', 'insta', 'instagram', 'tiktok', 'youtube', 'twitter',
    'recommend', 'recommendation', 'must', 'new', 'best', 'top', 'list', 'compilation',
    'react', 'reaction', 'review', 'recap', 'explained', 'summary', 'status', 'whatsapp',
    'this', 'these', 'watching', 'watched', 'rewatch', 'rewatching', 'finished', 'started',
    'rn', 'tbh', 'imo', 'bro', 'yall', 'literally', 'actually', 'currently', 'vibes', 'goat',
    'peak', 'insane', 'crazy', 'unreal', 'masterpiece', 'underrated', 'overrated', 'enjoying',
    'is', 'are', 'was', 'were', 'am', 'be', 'been', 'being', 'just', 'not', 'ok', 'okay',
    'very', 'too', 'again', 'still', 'also', 'even', 'well', 'gonna', 'wanna', 'cuz',
    'cause', 'because', 'announced', 'announces', 'announcement', 'confirmed', 'confirms',
    'leaked', 'rumor', 'rumour', 'rumored', 'news', 'update', 'updates', 'delayed', 'delay'
  ];

  /* A URL's own slug is only a title hint on sites where the slug is a title.
     Instagram, X, TikTok and friends put an opaque id there. */
  var NO_SLUG = {
    instagram: true, x: true, threads: true, youtube: true, tiktok: true,
    snapchat: true, facebook: true
  };

  var NOISE_SET = {};
  NOISE.forEach(function (word) { NOISE_SET[word] = true; });

  var JUNK_PHRASES = [
    'link in bio', 'follow me', 'follow us', 'like and subscribe', 'like subscribe',
    'full video', 'full episode', 'watch till end', 'watch till the end', 'subscribe',
    'no copyright', 'not mine', 'credits to', 'credit to', 'check bio', 'dm for',
    'available on', 'now streaming', 'out now', 'coming soon', 'new video', 'part 1',
    'part 2', 'part 3', 'must watch', 'you need to watch', 'anime recommendation',
    'anime recommendations', 'anime edit', 'anime scenes'
  ];

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
    } catch (err) {
      return '';
    }
  }

  function describeSource(url) {
    var host = hostOf(url);
    var match = null;
    for (var i = 0; i < HOSTS.length; i++) {
      if (HOSTS[i][0].test(host)) { match = HOSTS[i]; break; }
    }
    return {
      kind: match ? match[1] : 'web',
      label: match ? match[2] : 'Link',
      host: host,
      url: url
    };
  }

  /* AniList/MAL links name the title exactly — go straight there. */
  function directFromUrl(url, kind) {
    var match = url.match(/\/(?:anime|manga)\/(\d+)/i);
    if (!match) return null;
    if (kind === 'anilist') return { kind: 'anilist', id: Number(match[1]) };
    if (kind === 'mal') return { kind: 'mal', id: Number(match[1]) };
    return null;
  }

  function withTimeout(promise, ms) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) { settled = true; resolve(''); }
      }, ms);
      promise.then(function (value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value || '');
      }, function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve('');
      });
    });
  }

  function oembed(endpoint, url) {
    var target = endpoint + encodeURIComponent(url);
    return withTimeout(
      fetch(target, { headers: { Accept: 'application/json' } })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (data) {
          if (!data) return '';
          return typeof data.title === 'string' ? data.title
            : typeof data.description === 'string' ? data.description : '';
        }),
      6000
    );
  }

  /* "Cx1AbCdEf" or "123456789" is a post id, not a title. */
  function looksLikeId(segment) {
    var compact = segment.replace(/[-_]+/g, '');
    if (compact.length < 6 || compact.length > 24) return false;
    if (/^\d+$/.test(compact)) return true;
    var hasUpper = /[A-Z]/.test(compact);
    var hasLower = /[a-z]/.test(compact);
    var hasDigit = /\d/.test(compact);
    if (hasUpper && hasLower && hasDigit) return true;
    if (hasDigit && compact.length <= 12) return true;
    return false;
  }

  function slugFromUrl(url) {
    try {
      var parsed = new URL(url);
      var search = parsed.searchParams;
      var named = search.get('q') || search.get('title') || search.get('name') || search.get('anime');
      if (named) return named.replace(/[-_+]+/g, ' ').trim();

      /* The title can be any segment (/r/anime/comments/abc/vinland_saga_is_peak/),
         so every segment is a candidate and the most word-like one wins. */
      var candidates = [];
      parsed.pathname.split('/').filter(Boolean).forEach(function (part) {
        if (looksLikeId(part)) return;
        var text = decodeURIComponent(part)
          .replace(/\.(html?|php|aspx?|jsp)$/i, '')
          .replace(/^\d+[-_]?/, '')
          .replace(/[-_]+/g, ' ')
          .replace(/\b(episode|ep)\s*\d+\b.*$/i, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        var words = text.split(' ').filter(function (word) { return /[a-z]{2,}/i.test(word); });
        if (words.length < 1 || words.join('').length < 4) return;
        candidates.push({ text: words.join(' '), words: words.length });
      });

      if (!candidates.length) return '';
      candidates.sort(function (a, b) {
        return (b.words - a.words) || (b.text.length - a.text.length);
      });
      return candidates[0].text;
    } catch (err) {
      return '';
    }
  }

  /* ------------------------------------------------------------------------
     Caption cleaning
     ------------------------------------------------------------------------ */

  function stripEmoji(text) {
    var out = '';
    for (var i = 0; i < text.length; i++) {
      var code = text.codePointAt(i);
      if (code > 0xffff) i += 1;
      var isEmoji = (code >= 0x1f000 && code <= 0x1faff) ||
        (code >= 0x2600 && code <= 0x27bf) ||
        (code >= 0x2b00 && code <= 0x2bff) ||
        (code >= 0x2190 && code <= 0x21ff) ||
        code === 0xfe0f || code === 0x200d || code === 0x20e3;
      out += isEmoji ? ' ' : text[i] + (code > 0xffff ? text[i + 1] || '' : '');
    }
    return out;
  }

  function tidySegment(segment) {
    var text = ' ' + segment + ' ';

    JUNK_PHRASES.forEach(function (phrase) {
      var pattern = new RegExp('\\b' + phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'gi');
      text = text.replace(pattern, ' ');
    });

    text = text
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\{[^}]*\}/g, ' ')
      .replace(/[“”„"»«]/g, ' ')
      .replace(/\b(?:episode|ep|e)\s*\.?\s*\d+\b/gi, ' ')
      .replace(/\b(?:season|s)\s*\.?\s*\d+\b/gi, ' ')
      .replace(/([a-z\u00C0-\u024F])([A-Z\u00C0-\u024F])/g, '$1 $2')
      .replace(/@\S+/g, ' ')
      .replace(/[_~^*`|]+/g, ' ')
      .replace(/\s+[-–—]\s+.*$/, ' ')
      .replace(/^\s*[-–—:•·]+\s*/, ' ')
      .replace(/\s*[-–—:•·]+\s*$/, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    var words = text.split(' ').filter(function (word) {
      var bare = word.toLowerCase().replace(/[^a-z0-9']/g, '');
      if (!bare) return false;
      if (NOISE_SET[bare]) return false;
      if (/^\d+$/.test(bare)) return false;
      return true;
    });

    text = words.join(' ').replace(/^[\s:;,.!?-]+|[\s:;,.!?-]+$/g, '').trim();

    if (text.length > 90) text = text.slice(0, 90).replace(/\s+\S*$/, '').trim();
    return text;
  }

  function scoreSegment(text) {
    if (!text) return 0;
    var letters = (text.match(/[A-Za-z\u00C0-\u024F\u0400-\u04FF]/g) || []).length;
    var words = text.split(/\s+/).filter(Boolean).length;
    if (letters < 3) return 0;

    var score = letters + words * 3;
    if (words === 1 && letters < 5) score -= 4;          /* "naruto" is fine, "lol" is not */
    if (/^(anime|anime name|name|title|series|show)$/i.test(text)) score = 0;
    if (text.length > 70) score -= 14;
    if (/\b(ep|episode)\b/i.test(text)) score -= 6;
    return score;
  }

  function cleanCaption(raw) {
    if (!raw) return '';
    var text = stripEmoji(
      String(raw)
        .replace(URL_RE, ' ')
        .replace(/www\.\S+/gi, ' ')
        /* A hashtag is often the only place a caption names the show, so the
           text survives and only the # goes. Noise tags are dropped later by
           the word filter. */
        .replace(/#([\p{L}\p{N}_]+)/gu, ' $1 ')
        .replace(/\b(?:https?:\/\/)?(?:instagram\.com|youtu\.be|youtube\.com|tiktok\.com)\/\S*/gi, ' ')
    );

    text = text.replace(/\r/g, '\n').replace(/[ \t]+/g, ' ').trim();
    if (!text) return '';

    /* An explicit label is the strongest signal a caption can carry. */
    var labelled = text.match(/(?:anime|title|show|series|name)\s*[:\-–—]\s*([^\n|•·]{2,90})/i);
    if (labelled) {
      var cleanedLabel = tidySegment(labelled[1]);
      if (cleanedLabel) return cleanedLabel;
    }

    var parts = text
      .split(/\n+|\s*\|\s*|\s*[•·]\s*|\s+[–—]\s+|\s{2,}/)
      .map(function (part) { return part.trim(); })
      .filter(Boolean);

    var best = '';
    var bestScore = 0;
    parts.forEach(function (part) {
      var cleaned = tidySegment(part);
      var score = scoreSegment(cleaned);
      if (score > bestScore) {
        best = cleaned;
        bestScore = score;
      }
    });

    if (best) return best;

    /* Single long line with no separators: take the longest leading run of words. */
    var fallback = tidySegment(text);
    return fallback || '';
  }

  /* Capitalised runs inside a caption are usually the title: the name in
     "the animation in Frieren is unreal" is the run "Frieren". */
  function capitalisedRuns(text) {
    var words = String(text || '').split(/\s+/).filter(Boolean);
    var runs = [];
    var run = [];
    words.forEach(function (word) {
      var bare = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      var capital = /^[A-Z0-9\u00C0-\u024F\u0400-\u04FF]/.test(bare) && bare.length > 2;
      if (capital) {
        run.push(bare);
      } else {
        if (run.length) runs.push(run.join(' '));
        run = [];
      }
    });
    if (run.length) runs.push(run.join(' '));
    return runs.filter(function (value) { return value.length >= 4; });
  }

  function uniqueQueries(list) {
    var seen = {};
    var out = [];
    list.forEach(function (value) {
      var key = norm(value);
      if (!key || key.length < 2 || seen[key]) return;
      seen[key] = true;
      out.push(value);
    });
    return out;
  }

  /* A pasted caption is not a search term. These are the attempts the client
     makes, best guess first: the cleaned title, a quoted phrase, then the
     capitalised words inside a sentence. */
  function buildQueries(title, raw) {
    var base = searchQuery(title);
    var list = [];

    /* An explicit quote around a phrase beats every heuristic. */
    var quoted = String(raw || '').match(/[“"«]([^”"»\n]{2,70})[”"»]/);
    if (quoted) list.push(cleanCaption(quoted[1]));

    var runs = capitalisedRuns(title).sort(function (a, b) {
      return (b.split(' ').length - a.split(' ').length) || (b.length - a.length);
    }).slice(0, 3).map(searchQuery);

    /* A whole sentence is a poor search term, so its capitalised names are
       tried before it; a short cleaned title is already the best guess. */
    var words = base.split(' ').filter(Boolean);
    if (words.length <= 5) list.push(base);
    runs.forEach(function (run) { list.push(run); });
    list.push(base);
    list.push(title);

    /* Article slugs carry extra words ("…-season-3-announced"); the leading
       words are the title, so they get one attempt of their own. */
    if (words.length > 3) list.push(words.slice(0, 3).join(' '));
    if (words.length > 5) list.push(words.slice(0, 5).join(' '));

    return uniqueQueries(list).slice(0, 4);
  }

  /* "Jujutsu Kaisen Season 2 Episode 5" is a better search as "Jujutsu Kaisen 2". */
  function searchQuery(title) {
    var text = String(title || '')
      .replace(/\b(?:episode|ep)\s*\.?\s*\d+\b.*$/i, ' ')
      .replace(/\b(?:full|hd|4k|1080p|720p|sub|dub|eng sub|english sub)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .replace(/[\s:;,.!?\-–—|]+$/g, '')
      .trim();
    return text || String(title || '').trim();
  }

  /* ------------------------------------------------------------------------
     Ranking: is the catalogue's answer the thing that was pasted?
     ------------------------------------------------------------------------ */

  function norm(text) {
    return String(text || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9 ]+/g, ' ')
      .replace(/\b(the|a|an|of|and|to|in|no|wa|ga|wo|ni|de)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function similarity(query, candidate) {
    var q = norm(query);
    var c = norm(candidate);
    if (!q || !c) return 0;
    if (q === c) return 1;
    if (c.indexOf(q) !== -1 || q.indexOf(c) !== -1) {
      var shorter = Math.min(q.length, c.length);
      var longer = Math.max(q.length, c.length);
      return 0.8 + 0.19 * (shorter / longer);
    }
    var qWords = q.split(' ');
    var cWords = c.split(' ');
    var seen = {};
    var shared = 0;
    cWords.forEach(function (word) { seen[word] = true; });
    qWords.forEach(function (word) { if (seen[word]) shared += 1; });
    var union = qWords.length + cWords.length - shared;
    return union ? (shared / union) * 0.9 : 0;
  }

  function rank(shows, title) {
    return (shows || []).map(function (show) {
      var names = [show.title, show.english, show.native].filter(Boolean);
      var best = 0;
      names.forEach(function (name) {
        best = Math.max(best, similarity(title, name));
      });
      return { show: show, match: best };
    }).sort(function (a, b) {
      if (b.match !== a.match) return b.match - a.match;
      return (b.show.popularity || 0) - (a.show.popularity || 0);
    });
  }

  /* ------------------------------------------------------------------------
     Public entry point
     ------------------------------------------------------------------------ */

  async function inspect(raw) {
    var text = String(raw || '').trim();
    if (!text) throw new Error('Paste a link or an anime name first.');

    var urls = text.match(URL_RE) || [];
    var rest = text.replace(URL_RE, ' ').trim();
    var notes = [];
    var source = null;
    var hint = '';

    if (urls.length) {
      var url = urls[0].replace(/[.,;:!?]+$/, '');
      source = describeSource(url);

      var direct = directFromUrl(url, source.kind);
      if (direct) {
        return {
          direct: direct,
          title: '',
          query: '',
          queries: [],
          source: source,
          notes: ['Opened straight from the ' + source.label + ' link.'],
          urls: urls
        };
      }

      if (source.kind === 'youtube') {
        hint = await oembed('https://www.youtube.com/oembed?format=json&url=', url);
      } else if (source.kind === 'tiktok') {
        hint = await oembed('https://www.tiktok.com/oembed?url=', url);
      } else if (source.kind === 'instagram' || source.kind === 'x' || source.kind === 'threads') {
        notes.push(source.label + ' does not share a post\'s caption with other sites. '
          + 'Paste the caption as well, or add the anime name after the link.');
      }

      if (!hint && !NO_SLUG[source.kind]) hint = slugFromUrl(url);
    }

    var fromCaption = cleanCaption(rest);
    var fromHint = cleanCaption(hint);
    var title = fromCaption || fromHint;

    if (!title) {
      var message = urls.length
        ? 'That link has no title in it. Add the anime name too — paste the caption or type the title after the link.'
        : 'That does not look like an anime title. Try the name of the show.';
      var error = new Error(message);
      error.needsTitle = true;
      error.source = source;
      error.urls = urls;
      throw error;
    }

    return {
      direct: null,
      title: title,
      query: searchQuery(title),
      queries: buildQueries(title, text),
      source: source,
      notes: notes,
      urls: urls
    };
  }

  Y.media = {
    inspect: inspect,
    rank: rank,
    norm: norm,
    similarity: similarity,
    cleanCaption: cleanCaption,
    describeSource: describeSource
  };
})(window.Yugen = window.Yugen || {});
